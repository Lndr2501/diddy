//! Rooms, spaces and notifications on the active sidecar session: the space hierarchy, the
//! server's notification list, single events and jump-to-time, MSC4140 delayed events
//! ("send later" on the server) and the room settings that are plain endpoints (aliases,
//! directory visibility, room upgrade).
//!
//! All of them are homeserver requests; none waits for sync state, except that single events
//! and delayed events need the room (to decrypt, to know whether it is encrypted). Failures keep
//! the legacy string errors (`"<command>: [403 / M_FORBIDDEN] …"`, which the page classifies),
//! except the delayed-event commands: they answer a typed failure, because the page branches on
//! it (`unsupported`: the server has no MSC4140, `M_MAX_DELAY_EXCEEDED` with the server's limit).

use std::time::Duration;

use matrix_sdk::{
    ruma::{
        api::{
            client::{
                alias::{create_alias, delete_alias},
                delayed_events::{delayed_message_event, delayed_state_event, update_delayed_event, DelayParameters},
                directory::{get_room_visibility, set_room_visibility},
                error::ErrorBody,
                push::get_notifications,
                room::{aliases, get_event_by_timestamp, upgrade_room, Visibility},
                space::get_hierarchy,
            },
            Direction, FeatureFlag,
        },
        events::{
            room::encrypted::OriginalSyncRoomEncryptedEvent, AnyMessageLikeEventContent, AnyStateEventContent,
            AnySyncTimelineEvent, MessageLikeEventType, StateEventType,
        },
        serde::Raw,
        MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomAliasId, OwnedRoomId, OwnedTransactionId, OwnedUserId,
        RoomId, RoomVersionId, TransactionId, UInt,
    },
    Client, Error as SdkError,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::backend::{client_of, room_of, summarize_event, summarize_value, BackendState};
use crate::command_error::{ApiFailure, CommandError};

const DEFAULT_HIERARCHY_LIMIT: u32 = 50;
const MAX_HIERARCHY_LIMIT: u32 = 100;
const DEFAULT_NOTIFICATIONS_LIMIT: u32 = 30;
const MAX_NOTIFICATIONS_LIMIT: u32 = 100;
/// The unstable feature flag a homeserver advertises when it implements MSC4140.
const DELAYED_EVENTS_FEATURE: &str = "org.matrix.msc4140";
/// A delay beyond a year is a typo, not a plan (the server has its own, lower limit).
const MAX_DELAY_MS: u64 = 366 * 24 * 60 * 60 * 1000;

fn uint(value: u32) -> UInt {
    UInt::from(value)
}

fn clamp_limit(limit: Option<u32>, default: u32, max: u32) -> u32 {
    limit.unwrap_or(default).clamp(1, max)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpaceHierarchyArgs {
    room_id: OwnedRoomId,
    #[serde(default)]
    limit: Option<u32>,
    /// Absent: every depth.
    #[serde(default)]
    max_depth: Option<u32>,
    #[serde(default)]
    suggested_only: bool,
    #[serde(default)]
    from: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationsArgs {
    #[serde(default)]
    from: Option<String>,
    /// `"highlight"`: only notifications that carry the highlight tweak.
    #[serde(default)]
    only: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TimestampToEventArgs {
    room_id: OwnedRoomId,
    /// Milliseconds since the epoch.
    ts: u64,
    /// `"f"` / `"forward"`: the first event at or after `ts`; `"b"` / `"backward"`: the last before.
    dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomEventArgs {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SendDelayedEventArgs {
    room_id: OwnedRoomId,
    event_type: String,
    content: Value,
    delay_ms: u64,
    /// Present (even empty): a state event; absent: a message-like event.
    #[serde(default)]
    state_key: Option<String>,
    #[serde(default)]
    txn_id: Option<OwnedTransactionId>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateDelayedEventArgs {
    delay_id: String,
    /// `"send"` now, `"cancel"` for good or `"restart"` the timer.
    action: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomAliasArgs {
    /// Only for `backend_set_room_alias`: the room the alias points to.
    #[serde(default)]
    room_id: Option<OwnedRoomId>,
    alias: OwnedRoomAliasId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomIdArgs {
    room_id: OwnedRoomId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetRoomVisibilityArgs {
    room_id: OwnedRoomId,
    /// `"public"` (listed in the room directory) or `"private"`.
    visibility: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpgradeRoomArgs {
    room_id: OwnedRoomId,
    new_version: RoomVersionId,
    /// Room version 12 and later: more users with creator power in the new room.
    #[serde(default)]
    additional_creators: Vec<OwnedUserId>,
}

// --- space hierarchy ------------------------------------------------------------------

/// One `m.space.child` stripped state event of the hierarchy: the Matrix event fields the page
/// reads (`type`, `stateKey`, `content`, `originServerTs`) and the most used content fields
/// (`via`, `order`, `suggested`) at the top level.
fn child_state_of(event: &Value) -> Option<Value> {
    let state_key = event.get("state_key")?.as_str()?;
    let content = event.get("content").cloned().unwrap_or_else(|| json!({}));
    Some(json!({
        "type": "m.space.child",
        "stateKey": state_key,
        "content": content,
        "originServerTs": event.get("origin_server_ts").and_then(Value::as_u64).unwrap_or(0),
        "via": content.get("via").cloned().unwrap_or_else(|| json!([])),
        "order": content.get("order").filter(|order| order.is_string()),
        "suggested": content.get("suggested").and_then(Value::as_bool).unwrap_or(false),
    }))
}

/// One page of `GET /rooms/{roomId}/hierarchy`: the space itself first, then rooms and subspaces
/// breadth first. `nextBatch` is `null` on the last page.
pub(crate) async fn space_hierarchy(state: &BackendState, args: SpaceHierarchyArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let mut request = get_hierarchy::v1::Request::new(args.room_id);
    request.from = args.from.filter(|token| !token.is_empty());
    request.limit = Some(uint(clamp_limit(
        args.limit,
        DEFAULT_HIERARCHY_LIMIT,
        MAX_HIERARCHY_LIMIT,
    )));
    request.max_depth = args.max_depth.map(uint);
    request.suggested_only = args.suggested_only;
    let response = client
        .send(request)
        .await
        .map_err(|error| format!("space hierarchy: {error}"))?;
    let rooms: Vec<Value> = response
        .rooms
        .into_iter()
        .map(|chunk| {
            let summary = chunk.summary;
            let children: Vec<Value> = chunk
                .children_state
                .into_iter()
                .filter_map(|event| event.cast_unchecked::<Value>().deserialize().ok())
                .filter_map(|event| child_state_of(&event))
                .collect();
            json!({
                "roomId": summary.room_id,
                "name": summary.name,
                "topic": summary.topic,
                "canonicalAlias": summary.canonical_alias,
                "avatarUrl": summary.avatar_url,
                "numJoinedMembers": u64::from(summary.num_joined_members),
                "worldReadable": summary.world_readable,
                "guestCanJoin": summary.guest_can_join,
                "joinRule": summary.join_rule.as_str(),
                "roomType": summary.room_type.as_ref().map(|kind| kind.as_str()),
                "childrenState": children,
            })
        })
        .collect();
    Ok(json!({ "rooms": rooms, "nextBatch": response.next_batch }))
}

// --- notifications ------------------------------------------------------------------------

/// The event of one notification as a message summary (the shape of `BackendMessage`) plus the raw
/// content. An encrypted event is decrypted with the SDK when its room is known and the keys are
/// there; otherwise it stays an undecryptable event (`utd`).
async fn notification_event(client: &Client, room_id: &RoomId, raw: Raw<AnySyncTimelineEvent>) -> (Value, Value) {
    let value: Value = raw.deserialize_as_unchecked().unwrap_or(Value::Null);
    let timestamp = value.get("origin_server_ts").and_then(Value::as_u64);
    let encrypted = value.get("type").and_then(Value::as_str) == Some("m.room.encrypted");
    let mut summary = None;
    let mut content = value.get("content").cloned().unwrap_or(Value::Null);
    if encrypted {
        if let Some(room) = client.get_room(room_id) {
            let encrypted_event: Raw<OriginalSyncRoomEncryptedEvent> = raw.cast_unchecked();
            if let Ok(event) = room.decrypt_event(&encrypted_event, None).await {
                if let Ok(decrypted) = event.kind.raw().deserialize_as_unchecked::<Value>() {
                    content = decrypted.get("content").cloned().unwrap_or(Value::Null);
                }
                summary = Some(summarize_event(&event));
            }
        }
    }
    let summary = summary.unwrap_or_else(|| summarize_value(&value, timestamp, encrypted));
    (serde_json::to_value(summary).unwrap_or(Value::Null), content)
}

/// One page of the account's notifications (`GET /notifications`), newest first. Pass the answer's
/// `nextToken` back as `from` for the next page; it is `null` on the last one.
pub(crate) async fn notifications(state: &BackendState, args: NotificationsArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let only = match args.only.as_deref().map(str::trim) {
        None | Some("") => None,
        Some("highlight") => Some("highlight".to_owned()),
        Some(other) => return Err(format!("unknown notification filter: {other}")),
    };
    let mut request = get_notifications::v3::Request::new();
    request.from = args.from.filter(|token| !token.is_empty());
    request.limit = Some(uint(clamp_limit(
        args.limit,
        DEFAULT_NOTIFICATIONS_LIMIT,
        MAX_NOTIFICATIONS_LIMIT,
    )));
    request.only = only;
    let response = client
        .send(request)
        .await
        .map_err(|error| format!("notifications: {error}"))?;
    let mut notifications = Vec::with_capacity(response.notifications.len());
    for notification in response.notifications {
        let (event, content) = notification_event(&client, &notification.room_id, notification.event).await;
        notifications.push(json!({
            "roomId": notification.room_id,
            "read": notification.read,
            "ts": u64::from(notification.ts.get()),
            "actions": serde_json::to_value(&notification.actions).unwrap_or_else(|_| json!([])),
            "event": event,
            "content": content,
        }));
    }
    Ok(json!({ "notifications": notifications, "nextToken": response.next_token }))
}

// --- single events and jump to time ---------------------------------------------------

/// The server answered that it has no such endpoint (an old homeserver), not that the event is
/// missing: a 404 without a Matrix error code or `M_UNRECOGNIZED`.
fn is_unrecognized(error: &SdkError) -> bool {
    error.as_client_api_error().is_some_and(|api| {
        let code =
            api_error_json(error).and_then(|body| body.get("errcode").and_then(Value::as_str).map(str::to_owned));
        match code.as_deref() {
            Some("M_UNRECOGNIZED") => true,
            Some(_) => false,
            None => matches!(api.status_code.as_u16(), 404 | 405),
        }
    })
}

/// The JSON body of a Matrix error response (`errcode`, `error`, and what the server added).
fn api_error_json(error: &SdkError) -> Option<Value> {
    match &error.as_client_api_error()?.body {
        ErrorBody::Standard(body) => {
            let mut value = serde_json::to_value(&body.kind).ok()?;
            if let Some(object) = value.as_object_mut() {
                object.insert("error".into(), json!(body.message));
            }
            Some(value)
        }
        ErrorBody::Json(value) => Some(value.clone()),
        _ => None,
    }
}

/// Fetches and decrypts one event by id. `null` when the server does not have it (or the
/// account may not see it) — a saved or pinned message that is gone.
pub(crate) async fn room_event(state: &BackendState, args: RoomEventArgs) -> Result<Value, String> {
    let room = room_of(state, args.room_id.as_str())?;
    match room.load_or_fetch_event(&args.event_id, None).await {
        Ok(event) => Ok(serde_json::to_value(summarize_event(&event)).unwrap_or(Value::Null)),
        Err(error)
            if error
                .as_client_api_error()
                .is_some_and(|api| matches!(api.status_code.as_u16(), 403 | 404)) =>
        {
            Ok(Value::Null)
        }
        Err(error) => Err(format!("room event: {error}")),
    }
}

fn direction_of(dir: &str) -> Result<Direction, String> {
    match dir.trim().to_ascii_lowercase().as_str() {
        "f" | "forward" | "forwards" => Ok(Direction::Forward),
        "b" | "backward" | "backwards" => Ok(Direction::Backward),
        other => Err(format!("unknown direction: {other}")),
    }
}

/// The event closest to a time (`GET /rooms/{roomId}/timestamp_to_event`): the first at or after
/// `ts` going forward, the last before it going backward. An old server answers a typed
/// `unsupported` failure, a room without such an event `M_NOT_FOUND` (status 404).
pub(crate) async fn timestamp_to_event(
    state: &BackendState,
    args: TimestampToEventArgs,
) -> Result<Value, CommandError> {
    let client = client_of(state)?;
    let dir = direction_of(&args.dir)?;
    let ts = UInt::try_from(args.ts).map_err(|_| "ts is out of range".to_owned())?;
    let request = get_event_by_timestamp::v1::Request::new(args.room_id, MilliSecondsSinceUnixEpoch(ts), dir);
    let response = client.send(request).await.map_err(|error| {
        let error: SdkError = error.into();
        if is_unrecognized(&error) && error_code(&error).as_deref() != Some("M_NOT_FOUND") {
            CommandError::from(ApiFailure::sdk(
                "unsupported",
                "The homeserver cannot look up events by time",
                false,
                &error,
            ))
        } else {
            CommandError::from(format!("timestamp to event: {error}"))
        }
    })?;
    Ok(json!({ "eventId": response.event_id, "ts": u64::from(response.origin_server_ts.get()) }))
}

fn error_code(error: &SdkError) -> Option<String> {
    api_error_json(error).and_then(|body| body.get("errcode").and_then(Value::as_str).map(str::to_owned))
}

// --- delayed events (MSC4140) ---------------------------------------------------------

/// `GET /delayed_events`, the one request here ruma has no type for: sent with the SDK's HTTP client
/// and the session's access token, answered as plain JSON (Synapse and the MSC differ in its shape).
async fn fetch_delayed_events(client: &Client) -> Result<Value, CommandError> {
    let token = client
        .access_token()
        .ok_or_else(|| ApiFailure::new("auth_failed", "The session has no access token", false))?;
    let url = format!(
        "{}/_matrix/client/unstable/org.matrix.msc4140/delayed_events",
        client.homeserver().as_str().trim_end_matches('/')
    );
    let response = client
        .http_client()
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| ApiFailure::new("network", "Could not reach the homeserver", true))?;
    let status = response.status();
    let bytes = response.bytes().await.unwrap_or_default();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(body);
    }
    let errcode = body.get("errcode").and_then(Value::as_str);
    if errcode == Some("M_UNRECOGNIZED") || (errcode.is_none() && matches!(status.as_u16(), 404 | 405)) {
        return Err(unsupported_delayed().into());
    }
    let mut failure = match status.as_u16() {
        401 => ApiFailure::new("auth_failed", "The session is no longer valid", false),
        403 => ApiFailure::new("forbidden", "The homeserver denied reading the delayed events", false),
        _ => ApiFailure::new("unknown", "Could not read the delayed events", status.is_server_error()),
    };
    failure.status = Some(status.as_u16());
    failure.errcode = errcode.and_then(static_errcode);
    Err(failure.into())
}

/// The Matrix error codes a failure may name on the wire (the field is static text).
fn static_errcode(errcode: &str) -> Option<&'static str> {
    [
        "M_UNKNOWN_TOKEN",
        "M_MISSING_TOKEN",
        "M_FORBIDDEN",
        "M_NOT_FOUND",
        "M_LIMIT_EXCEEDED",
        "M_UNKNOWN",
    ]
    .into_iter()
    .find(|known| *known == errcode)
}

/// A homeserver without MSC4140 would send a "delayed" event right away (it ignores the delay
/// parameter), so every delayed-event command checks the advertised feature first.
async fn require_delayed_events(client: &Client) -> Result<(), CommandError> {
    let features = client
        .unstable_features()
        .await
        .map_err(|error| CommandError::from(format!("delayed events: {error}")))?;
    if features.contains(&FeatureFlag::from(DELAYED_EVENTS_FEATURE)) {
        Ok(())
    } else {
        Err(unsupported_delayed().into())
    }
}

fn unsupported_delayed() -> ApiFailure {
    ApiFailure::new("unsupported", "The homeserver does not support delayed events", false)
}

/// A failed delayed-event request as a typed failure; keeps the server's limit when the delay
/// was too long.
fn delayed_failure(message: &'static str, error: impl Into<SdkError>) -> CommandError {
    let error: SdkError = error.into();
    if is_unrecognized(&error) {
        return unsupported_delayed().into();
    }
    let mut failure = ApiFailure::sdk("unknown", message, false, &error);
    if let Some(body) = api_error_json(&error) {
        let errcode = body.get("errcode").and_then(Value::as_str);
        let unstable = body.get("org.matrix.msc4140.errcode").and_then(Value::as_str);
        if errcode == Some("M_MAX_DELAY_EXCEEDED") || unstable == Some("M_MAX_DELAY_EXCEEDED") {
            failure.errcode = Some("M_MAX_DELAY_EXCEEDED");
            failure.max_delay_ms = body
                .get("org.matrix.msc4140.max_delay")
                .or_else(|| body.get("max_delay"))
                .and_then(Value::as_u64)
                .filter(|delay| *delay > 0);
        }
    }
    failure.into()
}

/// One entry of the server's list as the page reads it.
fn delayed_event_of(entry: &Value) -> Option<Value> {
    let delay_id = entry.get("delay_id")?.as_str()?;
    let room_id = entry.get("room_id")?.as_str()?;
    let event_type = entry.get("type")?.as_str()?;
    let delay_ms = entry.get("delay").and_then(Value::as_u64)?;
    let running_since = entry.get("running_since").and_then(Value::as_u64).unwrap_or(0);
    Some(json!({
        "delayId": delay_id,
        "roomId": room_id,
        "eventType": event_type,
        "stateKey": entry.get("state_key").and_then(Value::as_str),
        "content": entry.get("content").cloned().unwrap_or_else(|| json!({})),
        "delayMs": delay_ms,
        "runningSince": running_since,
        "sendAt": running_since + delay_ms,
    }))
}

/// The pending entries of a `GET /delayed_events` answer: Synapse answers with `delayed_events`,
/// the current MSC with `scheduled` (next to `finalised`, which is history and left out).
fn delayed_events_of(body: &Value) -> Vec<Value> {
    let list = body
        .get("scheduled")
        .or_else(|| body.get("delayed_events"))
        .and_then(Value::as_array);
    let mut events: Vec<Value> = list.into_iter().flatten().filter_map(delayed_event_of).collect();
    events.sort_by_key(|event| event["sendAt"].as_u64().unwrap_or(0));
    events
}

/// The account's pending delayed events, soonest first: `{events: [{delayId, roomId, eventType,
/// stateKey, content, delayMs, runningSince, sendAt}]}`. Encrypted ones keep their encrypted content
/// and `m.room.encrypted` as the type.
pub(crate) async fn delayed_events_list(state: &BackendState) -> Result<Value, CommandError> {
    let client = client_of(state)?;
    require_delayed_events(&client).await?;
    let body = fetch_delayed_events(&client).await?;
    Ok(json!({ "events": delayed_events_of(&body) }))
}

/// Schedules an event on the server (`PUT …/send` or `…/state` with the MSC4140 delay) and answers
/// `{delayId}`. A message-like event is refused in an encrypted room: the SDK cannot encrypt an
/// event without sending it, and the server must not get the text in plain. State events (Element
/// Call's "leave the call") are never encrypted and go through.
pub(crate) async fn send_delayed_event(
    state: &BackendState,
    args: SendDelayedEventArgs,
) -> Result<Value, CommandError> {
    if !args.content.is_object() {
        return Err("content must be a JSON object".to_owned().into());
    }
    if args.delay_ms == 0 || args.delay_ms > MAX_DELAY_MS {
        return Err("delayMs is out of range".to_owned().into());
    }
    let client = client_of(state)?;
    // The room check comes before the network: a message for an encrypted room never leaves.
    let room = room_of(state, args.room_id.as_str())?;
    if args.state_key.is_none() && room.encryption_state().is_encrypted() {
        return Err(ApiFailure::new(
            "unsupported",
            "Delayed messages are not available in encrypted rooms",
            false,
        )
        .into());
    }
    require_delayed_events(&client).await?;
    let delay = DelayParameters::Timeout {
        timeout: Duration::from_millis(args.delay_ms),
    };
    let body: Raw<Value> =
        Raw::from_json(serde_json::value::to_raw_value(&args.content).map_err(|error| format!("content: {error}"))?);
    let delay_id = match args.state_key {
        Some(state_key) => {
            let request = delayed_state_event::unstable::Request::new_raw(
                args.room_id,
                state_key,
                StateEventType::from(args.event_type),
                delay,
                body.cast_unchecked::<AnyStateEventContent>(),
            );
            client
                .send(request)
                .await
                .map_err(|error| delayed_failure("Could not schedule the event", error))?
                .delay_id
        }
        None => {
            let request = delayed_message_event::unstable::Request::new_raw(
                args.room_id,
                args.txn_id.unwrap_or_else(TransactionId::new),
                MessageLikeEventType::from(args.event_type),
                delay,
                body.cast_unchecked::<AnyMessageLikeEventContent>(),
            );
            client
                .send(request)
                .await
                .map_err(|error| delayed_failure("Could not schedule the event", error))?
                .delay_id
        }
    };
    Ok(json!({ "delayId": delay_id }))
}

/// Sends a pending delayed event now, cancels it for good, or restarts its timer.
pub(crate) async fn update_delayed_event(
    state: &BackendState,
    args: UpdateDelayedEventArgs,
) -> Result<(), CommandError> {
    use update_delayed_event::unstable::{Request, UpdateAction};
    let action = match args.action.trim().to_ascii_lowercase().as_str() {
        "send" => UpdateAction::Send,
        "cancel" => UpdateAction::Cancel,
        "restart" => UpdateAction::Restart,
        other => return Err(format!("unknown delayed event action: {other}").into()),
    };
    if args.delay_id.trim().is_empty() {
        return Err("delayId must not be empty".to_owned().into());
    }
    let client = client_of(state)?;
    require_delayed_events(&client).await?;
    client
        .send(Request::new(args.delay_id, action))
        .await
        .map_err(|error| delayed_failure("Could not update the delayed event", error))?;
    Ok(())
}

// --- addresses, directory, upgrade ------------------------------------------------------

/// The local addresses (`#alias:server`) that point to a room, from the server
/// (`GET /rooms/{roomId}/aliases`). Which one is the main address is the room's
/// `m.room.canonical_alias` state, not this list.
pub(crate) async fn room_aliases(state: &BackendState, args: RoomIdArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let response = client
        .send(aliases::v3::Request::new(args.room_id))
        .await
        .map_err(|error| format!("room aliases: {error}"))?;
    Ok(json!({ "aliases": response.aliases }))
}

/// Points a new local address at a room (`PUT /directory/room/{alias}`). A taken address answers
/// `[409 / M_ROOM_IN_USE]`.
pub(crate) async fn set_room_alias(state: &BackendState, args: RoomAliasArgs) -> Result<(), String> {
    let client = client_of(state)?;
    let room_id = args.room_id.ok_or_else(|| "roomId is required".to_owned())?;
    client
        .send(create_alias::v3::Request::new(args.alias, room_id))
        .await
        .map_err(|error| format!("set room alias: {error}"))?;
    Ok(())
}

/// Removes a local address (`DELETE /directory/room/{alias}`).
pub(crate) async fn delete_room_alias(state: &BackendState, args: RoomAliasArgs) -> Result<(), String> {
    let client = client_of(state)?;
    client
        .send(delete_alias::v3::Request::new(args.alias))
        .await
        .map_err(|error| format!("delete room alias: {error}"))?;
    Ok(())
}

/// Whether the room is listed in the server's public room directory: `{visibility}`, `"public"` or
/// `"private"`.
pub(crate) async fn get_room_visibility(state: &BackendState, args: RoomIdArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let response = client
        .send(get_room_visibility::v3::Request::new(args.room_id))
        .await
        .map_err(|error| format!("get room visibility: {error}"))?;
    Ok(json!({ "visibility": visibility_name(&response.visibility) }))
}

fn visibility_name(visibility: &Visibility) -> &str {
    match visibility {
        Visibility::Public => "public",
        Visibility::Private => "private",
        other => other.as_str(),
    }
}

/// Lists a room in the server's public room directory or removes it from there.
pub(crate) async fn set_room_visibility(state: &BackendState, args: SetRoomVisibilityArgs) -> Result<(), String> {
    let client = client_of(state)?;
    let visibility = match args.visibility.trim() {
        "public" => Visibility::Public,
        "private" => Visibility::Private,
        other => return Err(format!("unknown visibility: {other}")),
    };
    client
        .send(set_room_visibility::v3::Request::new(args.room_id, visibility))
        .await
        .map_err(|error| format!("set room visibility: {error}"))?;
    Ok(())
}

/// Upgrades a room to a new version (`POST /rooms/{roomId}/upgrade`): the server creates the
/// replacement, links both and moves what it can. Answers `{replacementRoom}`.
pub(crate) async fn upgrade_room(state: &BackendState, args: UpgradeRoomArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let mut request = upgrade_room::v3::Request::new(args.room_id, args.new_version);
    request.additional_creators = args.additional_creators;
    let response = client
        .send(request)
        .await
        .map_err(|error| format!("upgrade room: {error}"))?;
    Ok(json!({ "replacementRoom": response.replacement_room }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_child_state_event_keeps_the_page_fields() {
        let event = json!({
            "type": "m.space.child", "state_key": "!c:hs", "sender": "@a:hs", "origin_server_ts": 5,
            "content": {"via": ["hs"], "order": "01", "suggested": true, "auto_join": true},
        });
        let child = child_state_of(&event).unwrap();
        assert_eq!(child["type"], "m.space.child");
        assert_eq!(child["stateKey"], "!c:hs");
        assert_eq!(child["originServerTs"], 5);
        assert_eq!(child["content"]["auto_join"], true);
        assert_eq!(
            (child["via"].clone(), child["order"].clone(), child["suggested"].clone()),
            (json!(["hs"]), json!("01"), json!(true))
        );
        // A child without content is still listed (the server dropped its `via`: no longer a child).
        let bare = child_state_of(&json!({"state_key": "!d:hs"})).unwrap();
        assert_eq!(
            (bare["via"].clone(), bare["order"].clone(), bare["suggested"].clone()),
            (json!([]), Value::Null, json!(false))
        );
        assert!(child_state_of(&json!({"content": {}})).is_none());
    }

    #[test]
    fn both_delayed_event_list_shapes_are_read() {
        let entry = json!({
            "delay_id": "d1", "room_id": "!r:hs", "type": "m.room.message", "delay": 60_000,
            "running_since": 1_000, "content": {"body": "later"},
        });
        let late = json!({
            "delay_id": "d0", "room_id": "!r:hs", "type": "m.call.member", "state_key": "@a:hs_X",
            "delay": 5_000, "running_since": 100, "content": {},
        });
        // Synapse: `delayed_events`; the MSC: `scheduled` (and `finalised`, which is history).
        for body in [
            json!({"delayed_events": [entry.clone(), late.clone()]}),
            json!({"scheduled": [entry.clone(), late.clone()], "finalised": [{"delay_id": "old"}]}),
        ] {
            let events = delayed_events_of(&body);
            assert_eq!(events.len(), 2);
            // Soonest first.
            assert_eq!(events[0]["delayId"], "d0");
            assert_eq!(events[0]["stateKey"], "@a:hs_X");
            assert_eq!(events[0]["sendAt"], 5_100);
            assert_eq!(events[1]["delayId"], "d1");
            assert_eq!(events[1]["stateKey"], Value::Null);
            assert_eq!(events[1]["eventType"], "m.room.message");
            assert_eq!(events[1]["delayMs"], 60_000);
            assert_eq!(events[1]["sendAt"], 61_000);
            assert_eq!(events[1]["content"]["body"], "later");
        }
        // Entries missing a field are skipped, nothing at all is an empty list.
        assert!(delayed_events_of(&json!({"scheduled": [{"delay_id": "x"}]})).is_empty());
        assert!(delayed_events_of(&Value::Null).is_empty());
    }

    #[test]
    fn directions_and_visibility_read_both_spellings() {
        assert!(matches!(direction_of("f"), Ok(Direction::Forward)));
        assert!(matches!(direction_of("Backward"), Ok(Direction::Backward)));
        assert!(direction_of("sideways").is_err());
        assert_eq!(visibility_name(&Visibility::Public), "public");
        assert_eq!(visibility_name(&Visibility::Private), "private");
    }
}
