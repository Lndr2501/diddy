//! Matrix presence of the native session: the user's own presence (what the
//! sync loop announces and `PUT /presence/{user}/status`), other users'
//! presence (`GET /presence/{user}/status`) and the `presence` array of sync
//! deltas.
//!
//! The own presence follows the Diddy status the page announces
//! (`cinny/src/client/nativePresence.ts`): `online`, `unavailable` (idle) or
//! `offline` (invisible), plus an optional status message. The sync loop asks
//! the server for the same state (`set_presence` of `/sync`): a loop that kept
//! announcing `online` would turn an idle or invisible user back to online with
//! its next request.

use matrix_sdk::{
    ruma::{
        api::client::presence::{get_presence, set_presence},
        events::presence::PresenceEvent,
        presence::PresenceState,
        serde::Raw,
        OwnedUserId,
    },
    Client,
};
use serde::{Deserialize, Serialize};

use crate::backend::{client_of, set_sync_presence, BackendState};

/// The three presence states the page can choose.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Presence {
    #[default]
    Online,
    Unavailable,
    Offline,
}

impl Presence {
    pub(crate) fn state(self) -> PresenceState {
        match self {
            Self::Online => PresenceState::Online,
            Self::Unavailable => PresenceState::Unavailable,
            Self::Offline => PresenceState::Offline,
        }
    }

    /// Unknown (custom) states of other servers count as offline.
    fn of(state: &PresenceState) -> Self {
        match state {
            PresenceState::Online => Self::Online,
            PresenceState::Unavailable => Self::Unavailable,
            _ => Self::Offline,
        }
    }
}

/// The presence of one user, as `backend_get_presence` answers and the sync
/// delta's `presence` array carries it.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserPresence {
    #[serde(skip_serializing_if = "Option::is_none")]
    user_id: Option<OwnedUserId>,
    presence: Presence,
    status_msg: Option<String>,
    /// Milliseconds since the user was last active, when the server knows.
    last_active_ago: Option<u64>,
    currently_active: Option<bool>,
}

/// Sets the own presence: the sync loop announces it from its next request on,
/// and the server gets it with the status message right away. The sync side is
/// set first, so it holds even when the server has presence switched off and
/// the `PUT` fails (the page ignores that failure).
pub(crate) async fn backend_set_presence(
    state: &BackendState,
    presence: Presence,
    status_msg: Option<String>,
) -> Result<(), String> {
    let client = client_of(state)?;
    set_sync_presence(state, presence)?;
    put_presence(&client, presence, status_msg).await
}

async fn put_presence(client: &Client, presence: Presence, status_msg: Option<String>) -> Result<(), String> {
    let user_id = client
        .user_id()
        .ok_or_else(|| "backend not started".to_string())?
        .to_owned();
    let mut request = set_presence::v3::Request::new(user_id, presence.state());
    // An empty message clears the old one the same way no message does.
    request.status_msg = status_msg.filter(|msg| !msg.is_empty());
    client.send(request).await.map_err(|e| format!("set presence: {e}"))?;
    Ok(())
}

/// The presence of `user_id` (`GET /presence/{user}/status`).
pub(crate) async fn backend_get_presence(state: &BackendState, user_id: OwnedUserId) -> Result<UserPresence, String> {
    let client = client_of(state)?;
    let response = client
        .send(get_presence::v3::Request::new(user_id))
        .await
        .map_err(|e| format!("get presence: {e}"))?;
    Ok(UserPresence {
        user_id: None,
        presence: Presence::of(&response.presence),
        status_msg: response.status_msg,
        last_active_ago: response
            .last_active_ago
            .map(|ago| u64::try_from(ago.as_millis()).unwrap_or(u64::MAX)),
        currently_active: response.currently_active,
    })
}

/// The `presence` array of a sync delta: one entry per presence event of the
/// response, events that do not parse skipped.
pub(crate) fn presence_deltas(events: &[Raw<PresenceEvent>]) -> Vec<UserPresence> {
    events
        .iter()
        .filter_map(|raw| raw.deserialize().ok())
        .map(|event| UserPresence {
            user_id: Some(event.sender),
            presence: Presence::of(&event.content.presence),
            status_msg: event.content.status_msg,
            last_active_ago: event.content.last_active_ago.map(u64::from),
            currently_active: event.content.currently_active,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn raw(value: serde_json::Value) -> Raw<PresenceEvent> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn presence_events_become_delta_entries() {
        let events = vec![
            raw(json!({
                "type": "m.presence",
                "sender": "@alice:example.org",
                "content": {"presence": "online", "currently_active": true, "last_active_ago": 1500, "status_msg": "busy"},
            })),
            raw(json!({
                "type": "m.presence",
                "sender": "@bob:example.org",
                "content": {"presence": "unavailable"},
            })),
            // not a presence event at all: skipped, never an error
            raw(json!({"type": "m.presence", "content": {}})),
        ];
        let deltas = serde_json::to_value(presence_deltas(&events)).unwrap();
        assert_eq!(
            deltas,
            json!([
                {"userId": "@alice:example.org", "presence": "online", "statusMsg": "busy", "lastActiveAgo": 1500, "currentlyActive": true},
                {"userId": "@bob:example.org", "presence": "unavailable", "statusMsg": null, "lastActiveAgo": null, "currentlyActive": null},
            ])
        );
    }

    #[test]
    fn the_get_answer_has_no_user_id() {
        let answer = serde_json::to_value(UserPresence {
            user_id: None,
            presence: Presence::Offline,
            status_msg: None,
            last_active_ago: Some(10),
            currently_active: Some(false),
        })
        .unwrap();
        assert_eq!(
            answer,
            json!({"presence": "offline", "statusMsg": null, "lastActiveAgo": 10, "currentlyActive": false})
        );
    }

    #[test]
    fn only_the_three_states_parse() {
        assert_eq!(
            serde_json::from_value::<Presence>(json!("unavailable")).unwrap(),
            Presence::Unavailable
        );
        assert!(serde_json::from_value::<Presence>(json!("busy")).is_err());
        assert_eq!(Presence::of(&PresenceState::from("custom")), Presence::Offline);
    }
}
