//! Search, the public room directory, the user directory and profiles on the active sidecar
//! session: `backend_search_messages`, `backend_public_rooms`, `backend_search_users`,
//! `backend_get_profile` and `backend_set_profile`.
//!
//! All of them are plain homeserver requests (no sync state involved), so a page can ask right
//! after login. Message search is the server's `/search`: it cannot see inside end-to-end
//! encrypted rooms, and the page says so.

use matrix_sdk::ruma::{
    api::client::{
        directory::get_public_rooms_filtered,
        search::search_events::v3::{
            Categories, Criteria, EventContext, OrderBy, Request as SearchRequest,
        },
    },
    assign,
    directory::Filter,
    events::AnyTimelineEvent,
    serde::Raw,
    MxcUri, OwnedRoomId, OwnedServerName, OwnedUserId, UInt,
};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};

use crate::backend::{client_of, BackendState};

const DEFAULT_SEARCH_LIMIT: u32 = 20;
const MAX_SEARCH_LIMIT: u32 = 50;
const MAX_SEARCH_TERM_CHARS: usize = 1000;
const MAX_SEARCH_ROOMS: usize = 1000;
const DEFAULT_ROOMS_LIMIT: u32 = 30;
const MAX_ROOMS_LIMIT: u32 = 100;
const DEFAULT_USERS_LIMIT: u32 = 10;
const MAX_USERS_LIMIT: u32 = 50;
/// The Matrix specification caps display names at 256 bytes.
const MAX_DISPLAY_NAME_BYTES: usize = 256;

/// `"key": null` and an absent key differ for `backend_set_profile`: null clears, absent keeps.
fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchMessagesArgs {
    term: String,
    /// Only these rooms; all joined rooms when absent.
    #[serde(default)]
    room_ids: Option<Vec<OwnedRoomId>>,
    #[serde(default)]
    senders: Option<Vec<OwnedUserId>>,
    /// `"recent"` (default) or `"rank"`.
    #[serde(default)]
    order_by: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    /// The `nextBatch` of the page before.
    #[serde(default)]
    next_batch: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicRoomsArgs {
    /// Ask this server's directory instead of the own one.
    #[serde(default)]
    server: Option<String>,
    #[serde(default)]
    filter: Option<String>,
    #[serde(default)]
    since: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchUsersArgs {
    term: String,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GetProfileArgs {
    user_id: OwnedUserId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetProfileArgs {
    /// Absent: unchanged. `null` or empty: removed.
    #[serde(default, deserialize_with = "present")]
    display_name: Option<Option<String>>,
    /// An `mxc://` URI. Absent: unchanged. `null` or empty: removed.
    #[serde(default, deserialize_with = "present")]
    avatar_url: Option<Option<String>>,
}

fn clamp_limit(limit: Option<u32>, default: u32, max: u32) -> u32 {
    limit.unwrap_or(default).clamp(1, max)
}

fn uint(value: u32) -> UInt {
    UInt::from(value)
}

/// The fields of one hit the page needs, taken from the raw event; `event` is the raw event
/// itself for everything else (relations, media, formatting).
fn hit_of(rank: Option<f64>, event: Value) -> Value {
    let content = event.get("content").cloned().unwrap_or(Value::Null);
    let relation = content.get("m.relates_to");
    let edit_of = relation
        .filter(|r| r.get("rel_type").and_then(Value::as_str) == Some("m.replace"))
        .and_then(|r| r.get("event_id"))
        .and_then(Value::as_str);
    // An edit shows its new content; the page opens and groups by the original event.
    let shown = if edit_of.is_some() {
        content.get("m.new_content").unwrap_or(&content)
    } else {
        &content
    };
    let text = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    json!({
        "rank": rank,
        "roomId": text(&event, "room_id"),
        "eventId": text(&event, "event_id"),
        "originalEventId": edit_of.map(str::to_owned).or_else(|| text(&event, "event_id")),
        "edited": edit_of.is_some(),
        "sender": text(&event, "sender"),
        "eventType": text(&event, "type"),
        "timestampMs": event.get("origin_server_ts").and_then(Value::as_u64),
        "msgtype": text(shown, "msgtype"),
        "body": text(shown, "body"),
        "formattedBody": if shown.get("format").and_then(Value::as_str) == Some("org.matrix.custom.html") {
            text(shown, "formatted_body")
        } else {
            None
        },
        "event": event,
    })
}

/// Server-side message search (`POST /search`), one page. Pass the answer's `nextBatch` back to
/// get the next page; it is `null` on the last one.
pub(crate) async fn search_messages(state: &BackendState, args: SearchMessagesArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let term = args.term.trim();
    if term.is_empty() {
        return Err("search term must not be empty".into());
    }
    if term.chars().count() > MAX_SEARCH_TERM_CHARS {
        return Err("search term is too long".into());
    }
    if args.room_ids.as_ref().is_some_and(|rooms| rooms.len() > MAX_SEARCH_ROOMS) {
        return Err("too many rooms to search".into());
    }
    let order_by = match args.order_by.as_deref() {
        None | Some("recent") => OrderBy::Recent,
        Some("rank") => OrderBy::Rank,
        Some(other) => return Err(format!("unknown search order: {other}")),
    };
    let mut filter = matrix_sdk::ruma::api::client::filter::RoomEventFilter::default();
    filter.limit = Some(uint(clamp_limit(args.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)));
    filter.rooms = args.room_ids;
    filter.senders = args.senders;
    let criteria = assign!(Criteria::new(term.to_owned()), {
        filter,
        order_by: Some(order_by),
        // Only the hit itself: the page shows messages one by one.
        event_context: assign!(EventContext::new(), {
            before_limit: uint(0),
            after_limit: uint(0),
            include_profile: false,
        }),
        include_state: Some(false),
    });
    let categories = assign!(Categories::new(), { room_events: Some(criteria) });
    let request = assign!(SearchRequest::new(categories), {
        next_batch: args.next_batch.filter(|token| !token.is_empty()),
    });
    let response = client
        .send(request)
        .await
        .map_err(|error| format!("search messages: {error}"))?;
    let room_events = response.search_categories.room_events;
    let results: Vec<Value> = room_events
        .results
        .into_iter()
        .filter_map(|hit| {
            let event: Raw<AnyTimelineEvent> = hit.result?;
            let event = event.cast_unchecked::<Value>().deserialize().ok()?;
            Some(hit_of(hit.rank, event))
        })
        .collect();
    Ok(json!({
        "results": results,
        "nextBatch": room_events.next_batch,
        "count": room_events.count.map(u64::from),
        "highlights": room_events.highlights,
    }))
}

/// One page of a server's public room directory (`POST /publicRooms`).
pub(crate) async fn public_rooms(state: &BackendState, args: PublicRoomsArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let server = args
        .server
        .as_deref()
        .map(str::trim)
        .filter(|server| !server.is_empty())
        .map(|server| OwnedServerName::try_from(server).map_err(|_| format!("invalid server name: {server}")))
        .transpose()?;
    let filter = args
        .filter
        .as_deref()
        .map(str::trim)
        .filter(|term| !term.is_empty())
        .map(|term| assign!(Filter::new(), { generic_search_term: Some(term.to_owned()) }))
        .unwrap_or_default();
    let request = assign!(get_public_rooms_filtered::v3::Request::new(), {
        server,
        limit: Some(uint(clamp_limit(args.limit, DEFAULT_ROOMS_LIMIT, MAX_ROOMS_LIMIT))),
        since: args.since.filter(|token| !token.is_empty()),
        filter,
    });
    let response = client
        .send(request)
        .await
        .map_err(|error| format!("public rooms: {error}"))?;
    let chunk: Vec<Value> = response
        .chunk
        .into_iter()
        .map(|room| {
            json!({
                "roomId": room.room_id,
                "name": room.name,
                "topic": room.topic,
                "canonicalAlias": room.canonical_alias,
                "avatarUrl": room.avatar_url,
                "numJoinedMembers": u64::from(room.num_joined_members),
                "worldReadable": room.world_readable,
                "guestCanJoin": room.guest_can_join,
                "joinRule": room.join_rule.as_str(),
                "roomType": room.room_type.as_ref().map(|kind| kind.as_str()),
            })
        })
        .collect();
    Ok(json!({
        "chunk": chunk,
        "nextBatch": response.next_batch,
        "prevBatch": response.prev_batch,
        "totalRoomCountEstimate": response.total_room_count_estimate.map(u64::from),
    }))
}

/// The user directory (`POST /user_directory/search`): users who share a room with the account
/// or are in a public room, whichever the server's policy allows.
pub(crate) async fn search_users(state: &BackendState, args: SearchUsersArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let term = args.term.trim();
    if term.is_empty() {
        return Err("search term must not be empty".into());
    }
    if term.chars().count() > MAX_SEARCH_TERM_CHARS {
        return Err("search term is too long".into());
    }
    let limit = clamp_limit(args.limit, DEFAULT_USERS_LIMIT, MAX_USERS_LIMIT);
    let response = client
        .search_users(term, u64::from(limit))
        .await
        .map_err(|error| format!("search users: {error}"))?;
    let results: Vec<Value> = response
        .results
        .into_iter()
        .map(|user| {
            json!({
                "userId": user.user_id,
                "displayName": user.display_name,
                "avatarUrl": user.avatar_url,
            })
        })
        .collect();
    Ok(json!({ "results": results, "limited": response.limited }))
}

/// A user's profile: display name and avatar (`mxc://`), `null` where unset.
pub(crate) async fn get_profile(state: &BackendState, args: GetProfileArgs) -> Result<Value, String> {
    let client = client_of(state)?;
    let profile = client
        .account()
        .fetch_user_profile_of(&args.user_id)
        .await
        .map_err(|error| format!("get profile: {error}"))?;
    let field = |names: &[&str]| {
        names
            .iter()
            .find_map(|name| profile.get(name))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    Ok(json!({
        "userId": args.user_id,
        "displayName": field(&["displayname", "m.displayname"]),
        "avatarUrl": field(&["avatar_url", "m.avatar_url"]),
    }))
}

/// Changes the account's own display name and/or avatar. A field that is absent stays as it
/// is; `null` or an empty string removes it. The avatar must be an `mxc://` URI (upload it with
/// `backend_media_upload_*` first).
pub(crate) async fn set_profile(state: &BackendState, args: SetProfileArgs) -> Result<(), String> {
    let client = client_of(state)?;
    // Validate everything before the first write, so a bad avatar does not leave half a change.
    let name = match &args.display_name {
        None => None,
        Some(name) => {
            let name = name.as_deref().map(str::trim).filter(|name| !name.is_empty());
            if name.is_some_and(|name| name.len() > MAX_DISPLAY_NAME_BYTES) {
                return Err("display name is too long".into());
            }
            Some(name)
        }
    };
    let avatar = match &args.avatar_url {
        None => None,
        Some(url) => {
            let url = url.as_deref().filter(|url| !url.is_empty());
            if let Some(url) = url {
                if !<&MxcUri>::from(url).is_valid() {
                    return Err("avatar must be an mxc:// URI".into());
                }
            }
            Some(url)
        }
    };
    let account = client.account();
    if let Some(name) = name {
        account
            .set_display_name(name)
            .await
            .map_err(|error| format!("set display name: {error}"))?;
    }
    if let Some(url) = avatar {
        account
            .set_avatar_url(url.map(<&MxcUri>::from))
            .await
            .map_err(|error| format!("set avatar: {error}"))?;
    }
    Ok(())
}
