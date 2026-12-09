//! Interactive self-verification (SAS, emoji) of the native session: another
//! own device asks to verify this one, or this device asks the others, and the
//! page walks the user through it.
//!
//! The SDK's flow objects live inside the session: [`watch`] runs next to the
//! sync loop (and ends with it), registers the handler for incoming
//! `m.key.verification.request` to-device events and follows every request, own
//! or incoming, with one tracker each. A tracker turns the SDK's states into
//! `verification` deltas of the sync feed:
//!
//! ```json
//! {"verification": [{"flowId", "userId", "deviceId"?, "isSelf", "initiatedByMe", "phase", "emojis"?, "cancelReason"?}]}
//! ```
//!
//! `phase` is `requested` (asked, not answered), `ready` (both sides agreed to
//! verify), `started` (SAS running; `emojis` as `[emoji, name]` pairs once the
//! short authentication string can be compared), `done` or `cancelled`. Only a
//! change is announced, and `done` / `cancelled` end the tracker.
//!
//! Commands (all `{flowId}` → null, except the request): `backend_verification_accept`
//! (answer an incoming request), `backend_verification_start_sas` (the side
//! that sees `ready` after asking starts the emoji flow), `backend_verification_confirm_sas`
//! (the emojis match), `backend_verification_cancel` (`mismatch: true` reports
//! that the emojis differ) and `backend_verification_request` (`{deviceId?}` →
//! `{flowId}`: ask all own devices, or one, to verify this one).
//!
//! An incoming SAS start of the other side is accepted by the tracker itself:
//! the user agreed when they accepted the request, and the SDK needs the
//! `m.key.verification.accept` before the keys can be exchanged.

use std::pin::Pin;
use std::sync::{Arc, Mutex};

use futures_util::{Stream, StreamExt};
use matrix_sdk::{
    encryption::verification::{
        SasState, SasVerification, Verification, VerificationRequest, VerificationRequestState,
    },
    ruma::events::key::verification::request::ToDeviceKeyVerificationRequestEvent,
    Client,
};
use serde::Serialize;
use serde_json::json;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinSet;

use crate::backend::{client_of, feed_of, BackendState, SyncFeed};
use crate::diag;

/// The phases of a flow, as the page sees them.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Phase {
    Requested,
    Ready,
    Started,
    Done,
    Cancelled,
}

/// One entry of the `verification` array of a sync delta.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FlowView {
    flow_id: String,
    user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    is_self: bool,
    /// This device asked (it shows "waiting"); otherwise the other side asked (it shows "accept").
    initiated_by_me: bool,
    phase: Phase,
    /// `[emoji, name]` pairs of the short authentication string, once it can be compared.
    #[serde(skip_serializing_if = "Option::is_none")]
    emojis: Option<Vec<[String; 2]>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cancel_reason: Option<String>,
}

impl FlowView {
    fn delta(&self) -> serde_json::Value {
        json!({ "verification": [self] })
    }
}

/// The hand-over of requests to the session's [`watch`] task: commands that
/// create a request and the handler of incoming ones queue them here, so every
/// tracker runs (and ends) with the session instead of on a task of its own
/// that would keep the client, and so its store, open.
pub(crate) struct Tracking {
    tx: UnboundedSender<VerificationRequest>,
    rx: Mutex<Option<UnboundedReceiver<VerificationRequest>>>,
}

impl Default for Tracking {
    fn default() -> Self {
        let (tx, rx) = unbounded_channel();
        Self {
            tx,
            rx: Mutex::new(Some(rx)),
        }
    }
}

impl Tracking {
    fn track(&self, request: VerificationRequest) {
        let _ = self.tx.send(request);
    }

    fn take_receiver(&self) -> Option<UnboundedReceiver<VerificationRequest>> {
        self.rx.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
}

/// Runs for the whole session: follows incoming and own verification requests.
/// Never ends on its own.
pub(crate) async fn watch(client: Client, feed: Arc<SyncFeed>) {
    let Some(mut requests) = feed.verification.take_receiver() else {
        return std::future::pending().await;
    };
    let incoming = feed.clone();
    client.add_event_handler(move |event: ToDeviceKeyVerificationRequestEvent, client: Client| {
        let feed = incoming.clone();
        async move {
            let Some(request) = client
                .encryption()
                .get_verification_request(&event.sender, &event.content.transaction_id)
                .await
            else {
                return;
            };
            // Verification of other people runs in rooms, not in to-device messages.
            if request.is_self_verification() {
                feed.verification.track(request);
            }
        }
    });
    let mut trackers = JoinSet::new();
    loop {
        tokio::select! {
            request = requests.recv() => match request {
                Some(request) => {
                    trackers.spawn(track(request, feed.clone()));
                }
                None => return std::future::pending().await,
            },
            // Reaps finished trackers (a panicked one is only logged).
            Some(done) = trackers.join_next(), if !trackers.is_empty() => {
                if let Err(error) = done {
                    if error.is_panic() {
                        diag::diag_log("backend: a verification tracker panicked".to_string());
                    }
                }
            }
        }
    }
}

type SasStream = Pin<Box<dyn Stream<Item = SasState> + Send>>;

/// Announces the state changes of one request until it is done or cancelled.
async fn track(request: VerificationRequest, feed: Arc<SyncFeed>) {
    let mut view = FlowView {
        flow_id: request.flow_id().to_owned(),
        user_id: request.other_user_id().to_string(),
        device_id: None,
        is_self: request.is_self_verification(),
        initiated_by_me: request.we_started(),
        phase: Phase::Requested,
        emojis: None,
        cancel_reason: None,
    };
    let mut stream: Pin<Box<dyn Stream<Item = VerificationRequestState> + Send>> = Box::pin(request.changes());
    let mut sas_stream: Option<SasStream> = None;
    let mut announced: Option<FlowView> = None;

    // The state the request has right now, then every change.
    let mut update = Some(Update::Request(request.state()));
    loop {
        if let Some(update) = update.take() {
            match update {
                Update::Request(state) => {
                    if let VerificationRequestState::Transitioned {
                        verification: Verification::SasV1(sas),
                    } = &state
                    {
                        if sas_stream.is_none() {
                            sas_stream = Some(Box::pin(sas.changes()));
                            view.device_id = Some(sas.other_device().device_id().to_string());
                            // The other side started the SAS: answer its start so the keys are exchanged.
                            if !sas.we_started() {
                                if let Err(error) = sas.accept().await {
                                    diag::diag_log(format!("backend: could not accept the SAS start: {error}"));
                                }
                            }
                            // The emojis may already be there (the stream only reports later changes).
                            apply_sas(&mut view, &sas.state());
                        }
                    }
                    apply_request(&mut view, &state);
                }
                Update::Sas(state) => apply_sas(&mut view, &state),
            }
            if announced.as_ref() != Some(&view) {
                feed.push(view.delta());
                announced = Some(view.clone());
            }
            if matches!(view.phase, Phase::Done | Phase::Cancelled) {
                return;
            }
        }
        update = tokio::select! {
            state = stream.next() => match state {
                Some(state) => Some(Update::Request(state)),
                None => return,
            },
            state = next_sas(&mut sas_stream) => state.map(Update::Sas),
        };
    }
}

enum Update {
    Request(VerificationRequestState),
    Sas(SasState),
}

/// The next SAS change; waits forever while no SAS runs (or its stream ended).
async fn next_sas(stream: &mut Option<SasStream>) -> Option<SasState> {
    match stream {
        Some(stream) => match stream.next().await {
            Some(state) => Some(state),
            None => {
                *stream = Box::pin(futures_util::stream::pending());
                std::future::pending().await
            }
        },
        None => std::future::pending().await,
    }
}

fn apply_request(view: &mut FlowView, state: &VerificationRequestState) {
    match state {
        VerificationRequestState::Created { .. } => view.phase = Phase::Requested,
        VerificationRequestState::Requested { other_device_data, .. } => {
            view.phase = Phase::Requested;
            view.device_id = Some(other_device_data.device_id().to_string());
        }
        VerificationRequestState::Ready { other_device_data, .. } => {
            view.phase = Phase::Ready;
            view.device_id = Some(other_device_data.device_id().to_string());
        }
        // The SAS states say how far the emoji flow is; the request only says that it started.
        VerificationRequestState::Transitioned { .. } => {
            if !matches!(view.phase, Phase::Done | Phase::Cancelled) {
                view.phase = Phase::Started;
            }
        }
        VerificationRequestState::Done => {
            view.phase = Phase::Done;
            view.emojis = None;
        }
        VerificationRequestState::Cancelled(info) => {
            view.phase = Phase::Cancelled;
            view.emojis = None;
            view.cancel_reason = Some(info.reason().to_owned());
        }
    }
}

fn apply_sas(view: &mut FlowView, state: &SasState) {
    match state {
        SasState::KeysExchanged { emojis, .. } => {
            view.phase = Phase::Started;
            view.emojis = emojis.as_ref().map(|short| {
                short
                    .emojis
                    .iter()
                    .map(|e| [e.symbol.to_owned(), e.description.to_owned()])
                    .collect()
            });
        }
        // The other side answered or we confirmed: the emojis were compared, no longer shown.
        SasState::Confirmed => {
            view.phase = Phase::Started;
            view.emojis = None;
        }
        SasState::Done { .. } => {
            view.phase = Phase::Done;
            view.emojis = None;
        }
        SasState::Cancelled(info) => {
            view.phase = Phase::Cancelled;
            view.emojis = None;
            view.cancel_reason = Some(info.reason().to_owned());
        }
        SasState::Created { .. } | SasState::Started { .. } | SasState::Accepted { .. } => {
            view.phase = Phase::Started;
        }
    }
}

async fn request_of(client: &Client, flow_id: &str) -> Result<VerificationRequest, String> {
    let user_id = client.user_id().ok_or_else(|| "backend not started".to_string())?;
    client
        .encryption()
        .get_verification_request(user_id, flow_id)
        .await
        .ok_or_else(|| "unknown verification".to_string())
}

async fn sas_of(client: &Client, flow_id: &str) -> Result<SasVerification, String> {
    let user_id = client.user_id().ok_or_else(|| "backend not started".to_string())?;
    client
        .encryption()
        .get_verification(user_id, flow_id)
        .await
        .and_then(Verification::sas)
        .ok_or_else(|| "no emoji verification is running".to_string())
}

/// Answers an incoming request: this device agrees to verify.
pub(crate) async fn backend_verification_accept(state: &BackendState, flow_id: &str) -> Result<(), String> {
    let client = client_of(state)?;
    request_of(&client, flow_id)
        .await?
        .accept()
        .await
        .map_err(|e| format!("accept verification: {e}"))
}

/// Starts the emoji flow of a request the other side answered (`ready`).
pub(crate) async fn backend_verification_start_sas(state: &BackendState, flow_id: &str) -> Result<(), String> {
    let client = client_of(state)?;
    request_of(&client, flow_id)
        .await?
        .start_sas()
        .await
        .map_err(|e| format!("start verification: {e}"))?
        .map(|_| ())
        .ok_or_else(|| "the other device does not support emoji verification".to_string())
}

/// The user says the emojis match.
pub(crate) async fn backend_verification_confirm_sas(state: &BackendState, flow_id: &str) -> Result<(), String> {
    let client = client_of(state)?;
    sas_of(&client, flow_id)
        .await?
        .confirm()
        .await
        .map_err(|e| format!("confirm verification: {e}"))
}

/// Ends the flow. `mismatch` reports that the emojis differ (the other side is
/// told so), otherwise the user just cancels.
pub(crate) async fn backend_verification_cancel(
    state: &BackendState,
    flow_id: &str,
    mismatch: bool,
) -> Result<(), String> {
    let client = client_of(state)?;
    if mismatch {
        if let Ok(sas) = sas_of(&client, flow_id).await {
            return sas.mismatch().await.map_err(|e| format!("cancel verification: {e}"));
        }
    }
    request_of(&client, flow_id)
        .await?
        .cancel()
        .await
        .map_err(|e| format!("cancel verification: {e}"))
}

/// Asks the own devices to verify this one: all of them, or just `device_id`.
/// Returns the flow ID the `verification` deltas carry.
pub(crate) async fn backend_verification_request(
    state: &BackendState,
    device_id: Option<&str>,
) -> Result<String, String> {
    let client = client_of(state)?;
    let feed = feed_of(state)?;
    let user_id = client
        .user_id()
        .ok_or_else(|| "backend not started".to_string())?
        .to_owned();
    let encryption = client.encryption();
    let request = match device_id {
        Some(device_id) => {
            let device = encryption
                .get_device(&user_id, device_id.into())
                .await
                .map_err(|e| format!("verification request: {e}"))?
                .ok_or_else(|| "unknown device".to_string())?;
            device
                .request_verification()
                .await
                .map_err(|e| format!("verification request: {e}"))?
        }
        None => {
            let identity = encryption
                .request_user_identity(&user_id)
                .await
                .map_err(|e| format!("verification request: {e}"))?
                .ok_or_else(|| "this account has no cross-signing identity to verify with".to_string())?;
            identity
                .request_verification()
                .await
                .map_err(|e| format!("verification request: {e}"))?
        }
    };
    let flow_id = request.flow_id().to_owned();
    feed.verification.track(request);
    Ok(flow_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view() -> FlowView {
        FlowView {
            flow_id: "flow".into(),
            user_id: "@me:example.org".into(),
            device_id: Some("OTHER".into()),
            is_self: true,
            initiated_by_me: false,
            phase: Phase::Started,
            emojis: Some(vec![["🐶".into(), "Dog".into()]]),
            cancel_reason: None,
        }
    }

    #[test]
    fn a_flow_serialises_as_the_page_reads_it() {
        assert_eq!(
            view().delta(),
            json!({"verification": [{
                "flowId": "flow", "userId": "@me:example.org", "deviceId": "OTHER", "isSelf": true,
                "initiatedByMe": false, "phase": "started", "emojis": [["🐶", "Dog"]],
            }]})
        );
        let cancelled = FlowView {
            device_id: None,
            phase: Phase::Cancelled,
            emojis: None,
            cancel_reason: Some("The user cancelled the verification".into()),
            ..view()
        };
        assert_eq!(
            cancelled.delta()["verification"][0],
            json!({
                "flowId": "flow", "userId": "@me:example.org", "isSelf": true, "initiatedByMe": false,
                "phase": "cancelled", "cancelReason": "The user cancelled the verification",
            })
        );
    }

    #[test]
    fn done_and_confirmed_hide_the_emojis() {
        let mut flow = view();
        apply_sas(&mut flow, &SasState::Confirmed);
        assert_eq!((flow.phase, flow.emojis.is_none()), (Phase::Started, true));
        let mut flow = view();
        apply_request(&mut flow, &VerificationRequestState::Done);
        assert_eq!((flow.phase, flow.emojis.is_none()), (Phase::Done, true));
    }
}
