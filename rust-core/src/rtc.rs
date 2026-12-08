//! Element Call and MatrixRTC on the native session (#299): what the call
//! widget's driver needs from the parent client — room state, state and
//! message events, redactions, to-device messages (plain and Olm-encrypted,
//! the MatrixRTC media keys) and the OpenID token — plus the live call
//! traffic of each sync for the page's widget bridge.
//!
//! The widget and its own client stay separate; nothing here widens what the
//! widget may do (the page still checks its capabilities). Room keys, secrets
//! and verification internals that the SDK handles itself never reach the
//! page: [`to_device_deltas`] passes on decrypted and plain-text messages of
//! other types only, each with its verified sender and device.

use std::collections::BTreeMap;

use matrix_sdk::deserialized_responses::ProcessedToDeviceEvent;
use matrix_sdk::ruma::events::{AnyToDeviceEventContent, StateEventType};
use matrix_sdk::ruma::serde::Raw;
use matrix_sdk::ruma::{OwnedRoomId, OwnedUserId};
use serde_json::{json, Value};

use crate::backend::{client_of, room_of, BackendState};

/// To-device types the SDK consumes itself; never handed to the page.
const PRIVATE_TO_DEVICE: [&str; 9] = [
    "m.room_key",
    "m.room_key_request",
    "m.forwarded_room_key",
    "m.room_key.withheld",
    "m.secret.request",
    "m.secret.send",
    "m.room.encrypted",
    "m.dummy",
    "m.key.verification.request",
];

fn is_private_to_device(event_type: &str) -> bool {
    PRIVATE_TO_DEVICE.contains(&event_type) || event_type.starts_with("m.key.verification.")
}

/// Room event types of MatrixRTC and Element Call that the bridge forwards live.
pub fn is_rtc_type(event_type: &str) -> bool {
    [
        "org.matrix.msc3401.call",
        "org.matrix.msc4075.",
        "org.matrix.msc4143.",
        "io.element.call.",
        "m.rtc.",
        "m.call",
    ]
    .iter()
    .any(|prefix| event_type.starts_with(prefix))
}

/// The to-device messages of one sync for the page: `{type, sender,
/// senderDevice, encrypted, content}`. For an encrypted message the sender
/// and device come from Olm (the device that encrypted it), not from the
/// unauthenticated envelope.
pub fn to_device_deltas(events: &[ProcessedToDeviceEvent]) -> Vec<Value> {
    events
        .iter()
        .filter_map(|event| {
            let (raw, sender, device, encrypted) = match event {
                ProcessedToDeviceEvent::Decrypted { raw, encryption_info } => (
                    raw,
                    Some(encryption_info.sender.to_string()),
                    encryption_info.sender_device.as_ref().map(ToString::to_string),
                    true,
                ),
                ProcessedToDeviceEvent::PlainText(raw) => (raw, None, None, false),
                _ => return None,
            };
            let value = raw.deserialize_as::<Value>().ok()?;
            to_device_delta(&value, sender, device, encrypted)
        })
        .collect()
}

fn to_device_delta(event: &Value, sender: Option<String>, device: Option<String>, encrypted: bool) -> Option<Value> {
    let event_type = event.get("type")?.as_str()?;
    if is_private_to_device(event_type) {
        return None;
    }
    let sender = sender.or_else(|| event.get("sender")?.as_str().map(str::to_owned))?;
    Some(json!({
        "type": event_type,
        "sender": sender,
        "senderDevice": device,
        "encrypted": encrypted,
        "content": event.get("content").cloned().unwrap_or(Value::Null),
    }))
}

/// The MatrixRTC events in the timelines of one sync, `{roomId, event}`.
pub fn rtc_room_events(joined: &BTreeMap<OwnedRoomId, matrix_sdk::sync::JoinedRoomUpdate>) -> Vec<Value> {
    let mut out = Vec::new();
    for (room_id, update) in joined {
        for event in &update.timeline.events {
            let Ok(value) = event.kind.raw().deserialize_as::<Value>() else {
                continue;
            };
            if value.get("type").and_then(Value::as_str).is_some_and(is_rtc_type) {
                out.push(json!({ "roomId": room_id.as_str(), "event": value }));
            }
        }
    }
    out
}

/// The current state events of a room of one type (one state key, or all).
pub async fn backend_room_state(
    state: &BackendState,
    room_id: &str,
    event_type: &str,
    state_key: Option<&str>,
) -> Result<Vec<Value>, String> {
    let room = room_of(state, room_id)?;
    let event_type = StateEventType::from(event_type);
    let raws = match state_key {
        Some(key) => room
            .get_state_event(event_type, key)
            .await
            .map_err(|e| format!("room state: {e}"))?
            .into_iter()
            .collect(),
        None => room
            .get_state_events(event_type)
            .await
            .map_err(|e| format!("room state: {e}"))?,
    };
    Ok(raws
        .into_iter()
        .filter_map(|raw| match raw {
            matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState::Sync(raw) => {
                raw.deserialize_as::<Value>().ok()
            }
            matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState::Stripped(_) => None,
        })
        .map(|mut event| {
            event["room_id"] = Value::String(room_id.to_owned());
            event
        })
        .collect())
}

/// Sends a state event (the MatrixRTC membership, for one).
pub async fn backend_send_state(
    state: &BackendState,
    room_id: &str,
    event_type: &str,
    state_key: &str,
    content: Value,
) -> Result<String, String> {
    if !content.is_object() {
        return Err("content must be a JSON object".to_string());
    }
    let room = room_of(state, room_id)?;
    let response = room
        .send_state_event_raw(event_type, state_key, content)
        .await
        .map_err(|e| format!("send state: {e}"))?;
    Ok(response.event_id.to_string())
}

pub async fn backend_redact(
    state: &BackendState,
    room_id: &str,
    event_id: &str,
    reason: Option<&str>,
) -> Result<String, String> {
    let room = room_of(state, room_id)?;
    let event_id: matrix_sdk::ruma::OwnedEventId = event_id
        .parse()
        .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
    let response = room
        .redact(&event_id, reason, None)
        .await
        .map_err(|e| format!("redact: {e}"))?;
    Ok(response.event_id.to_string())
}

/// Element Call's per-participant media key event.
pub const MEDIA_KEYS_EVENT_TYPE: &str = "io.element.call.encryption_keys";

/// `messages`: user id → device id (or `*`) → content.
pub type ToDeviceMessages = BTreeMap<String, BTreeMap<String, Value>>;

/// Sends to-device messages. Encrypted ones go per content through Olm to the
/// devices the account knows and trusts to exist (`*` = all of that user's
/// devices); devices that could not be reached come back as failures, so the
/// page can report them instead of assuming the key arrived.
pub async fn backend_send_to_device(
    state: &BackendState,
    event_type: &str,
    encrypted: bool,
    messages: ToDeviceMessages,
) -> Result<Value, String> {
    // MatrixRTC media keys only ever travel Olm-encrypted, whatever the page asks for.
    if !encrypted && event_type == MEDIA_KEYS_EVENT_TYPE {
        return Err("send to-device: media keys must be sent encrypted".into());
    }
    let client = client_of(state)?;
    if !encrypted {
        use matrix_sdk::ruma::api::client::to_device::send_event_to_device::v3::Request;
        use matrix_sdk::ruma::to_device::DeviceIdOrAllDevices;
        let mut raw_messages: BTreeMap<OwnedUserId, BTreeMap<DeviceIdOrAllDevices, Raw<AnyToDeviceEventContent>>> =
            BTreeMap::new();
        for (user, devices) in messages {
            let user: OwnedUserId = user
                .parse()
                .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
            let entry = raw_messages.entry(user).or_default();
            for (device, content) in devices {
                let target = if device == "*" {
                    DeviceIdOrAllDevices::AllDevices
                } else {
                    DeviceIdOrAllDevices::DeviceId(device.into())
                };
                let raw = Raw::new(&content).map_err(|e| e.to_string())?.cast_unchecked();
                entry.insert(target, raw);
            }
        }
        let request = Request::new_raw(event_type.into(), matrix_sdk::ruma::TransactionId::new(), raw_messages);
        client.send(request).await.map_err(|e| format!("to-device: {e}"))?;
        return Ok(json!({ "failures": [] }));
    }

    // Group recipients by identical content: one Olm batch per content.
    let mut by_content: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    for (user, devices) in messages {
        for (device, content) in devices {
            by_content
                .entry(content.to_string())
                .or_default()
                .push((user.clone(), device));
        }
    }
    let encryption = client.encryption();
    let mut failures: Vec<(String, String)> = Vec::new();
    for (content, recipients) in by_content {
        let mut devices = Vec::new();
        for (user, device) in &recipients {
            let user_id: OwnedUserId = user
                .parse()
                .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
            let user_devices = encryption
                .get_user_devices(&user_id)
                .await
                .map_err(|e| format!("to-device devices: {e}"))?;
            if device == "*" {
                devices.extend(user_devices.devices());
            } else {
                match user_devices.get(device.as_str().into()) {
                    Some(found) => devices.push(found),
                    None => failures.push((user.clone(), device.clone())),
                }
            }
        }
        if devices.is_empty() {
            continue;
        }
        let raw: Raw<AnyToDeviceEventContent> = Raw::from_json_string(content).map_err(|e| e.to_string())?;
        let failed = encryption
            .encrypt_and_send_raw_to_device(devices.iter().collect(), event_type, raw, Default::default())
            .await
            .map_err(|e| format!("to-device: {e}"))?;
        failures.extend(
            failed
                .into_iter()
                .map(|(user, device)| (user.to_string(), device.to_string())),
        );
    }
    Ok(json!({ "failures": failures }))
}

/// An OpenID token for the call's focus (LiveKit JWT service).
pub async fn backend_openid_token(state: &BackendState) -> Result<Value, String> {
    use matrix_sdk::ruma::api::client::account::request_openid_token::v3::Request;
    let client = client_of(state)?;
    let user = client
        .user_id()
        .ok_or_else(|| "backend not logged in".to_string())?
        .to_owned();
    let response = client
        .send(Request::new(user))
        .await
        .map_err(|e| format!("openid: {e}"))?;
    Ok(json!({
        "access_token": response.access_token,
        "token_type": response.token_type.to_string(),
        "matrix_server_name": response.matrix_server_name.to_string(),
        "expires_in": response.expires_in.as_secs(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rtc_types_are_the_call_namespaces() {
        for kind in [
            "org.matrix.msc3401.call.member",
            "org.matrix.msc4075.rtc.notification",
            "io.element.call.encryption_keys",
            "m.rtc.member",
            "m.call.invite",
        ] {
            assert!(is_rtc_type(kind), "{kind}");
        }
        for kind in ["m.room.message", "m.room.member", "m.reaction"] {
            assert!(!is_rtc_type(kind), "{kind}");
        }
    }

    #[test]
    fn to_device_keeps_call_messages_and_drops_key_material() {
        let keys = json!({ "type": "io.element.call.encryption_keys", "sender": "@forged:hs",
            "content": { "keys": [{ "index": 0, "key": "abc" }] } });
        // Encrypted: the Olm sender wins over the envelope.
        let delta = to_device_delta(&keys, Some("@a:hs".into()), Some("DEV".into()), true).unwrap();
        assert_eq!(delta["sender"], "@a:hs");
        assert_eq!(delta["senderDevice"], "DEV");
        assert_eq!(delta["encrypted"], true);
        assert_eq!(delta["content"]["keys"][0]["key"], "abc");
        // Plain text: only the envelope's sender, flagged unencrypted.
        let plain = to_device_delta(&keys, None, None, false).unwrap();
        assert_eq!(
            (plain["sender"].as_str(), plain["encrypted"].as_bool()),
            (Some("@forged:hs"), Some(false))
        );
        for private in [
            "m.room_key",
            "m.secret.send",
            "m.key.verification.start",
            "m.forwarded_room_key",
        ] {
            let event = json!({ "type": private, "sender": "@a:hs", "content": {} });
            assert!(
                to_device_delta(&event, Some("@a:hs".into()), None, true).is_none(),
                "{private}"
            );
        }
    }

    #[tokio::test]
    async fn media_keys_are_refused_unencrypted_before_anything_else() {
        let state = BackendState::default();
        let err = backend_send_to_device(&state, MEDIA_KEYS_EVENT_TYPE, false, ToDeviceMessages::new())
            .await
            .unwrap_err();
        assert!(err.contains("must be sent encrypted"), "{err}");
    }

    #[tokio::test]
    async fn rtc_commands_need_a_session() {
        let state = BackendState::default();
        assert_eq!(backend_openid_token(&state).await.unwrap_err(), "backend not started");
        assert_eq!(
            backend_send_to_device(&state, "x", true, ToDeviceMessages::new())
                .await
                .unwrap_err(),
            "backend not started"
        );
        assert_eq!(
            backend_room_state(&state, "!r:hs", "m.room.member", None)
                .await
                .unwrap_err(),
            "backend not started"
        );
    }
}
