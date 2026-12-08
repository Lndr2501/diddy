//! Room receipts, typing and members for the desktop sidecar.

use std::{collections::BTreeMap, time::Duration};

use matrix_sdk::{
    ruma::{
        api::client::{
            receipt::create_receipt::v3::ReceiptType as SendReceiptType,
            typing::create_typing_event::v3::{Request as TypingRequest, Typing},
        },
        events::{
            receipt::{ReceiptThread, ReceiptType},
            room::{member::MembershipState, power_levels::UserPowerLevel},
            AnySyncEphemeralRoomEvent,
        },
        EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedMxcUri, OwnedRoomId, OwnedUserId,
    },
    sync::JoinedRoomUpdate,
    RoomMemberships, RoomState,
};
use serde::{Deserialize, Serialize};

use crate::backend::{room_of, BackendState};

const TYPING_TIMEOUT_MS: u64 = 4_000;

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) enum ReadReceiptType {
    #[serde(rename = "m.read")]
    Read,
    #[serde(rename = "m.read.private")]
    Private,
}

pub(crate) async fn backend_send_receipt(
    state: &BackendState,
    room_id: &str,
    event_id: &str,
    receipt_type: ReadReceiptType,
) -> Result<(), String> {
    let event_id = EventId::parse(event_id).map_err(|e| format!("receipt event ID: {e}"))?;
    let room = room_of(state, room_id)?;
    let receipt_type = match receipt_type {
        ReadReceiptType::Read => SendReceiptType::Read,
        ReadReceiptType::Private => SendReceiptType::ReadPrivate,
    };
    room.send_single_receipt(receipt_type, ReceiptThread::Unthreaded, event_id)
        .await
        .map_err(|e| format!("send receipt: {e}"))
}

pub(crate) async fn backend_set_typing(
    state: &BackendState,
    room_id: &str,
    typing: bool,
    timeout_ms: Option<u64>,
) -> Result<(), String> {
    let room = room_of(state, room_id)?;
    if room.state() != RoomState::Joined {
        return Err("typing requires a joined room".to_owned());
    }

    // The SDK's typing_notice uses a fixed timeout and tracks its own notices.
    // Use the same endpoint for both start and stop so a custom start can be cleared.
    let typing = if typing {
        Typing::Yes(Duration::from_millis(timeout_ms.unwrap_or(TYPING_TIMEOUT_MS)))
    } else {
        Typing::No
    };
    room.client()
        .send(TypingRequest::new(
            room.own_user_id().to_owned(),
            room.room_id().to_owned(),
            typing,
        ))
        .await
        .map_err(|e| format!("set typing: {e}"))?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum PowerLevel {
    Infinite,
    #[serde(untagged)]
    Number(i64),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomMember {
    user_id: OwnedUserId,
    display_name: Option<String>,
    avatar_url: Option<OwnedMxcUri>,
    membership: MembershipState,
    power_level: PowerLevel,
}

pub(crate) async fn backend_room_members(state: &BackendState, room_id: &str) -> Result<Vec<RoomMember>, String> {
    let room = room_of(state, room_id)?;
    // An empty filter includes every membership. The SDK fetches /members once
    // if lazy loading left the cache incomplete, then updates it from sync.
    let members = room
        .members(RoomMemberships::empty())
        .await
        .map_err(|e| format!("room members: {e}"))?;
    Ok(members
        .into_iter()
        .map(|member| RoomMember {
            user_id: member.user_id().to_owned(),
            display_name: member.display_name().map(str::to_owned),
            avatar_url: member.avatar_url().map(ToOwned::to_owned),
            membership: member.membership().clone(),
            power_level: match member.power_level() {
                UserPowerLevel::Int(level) => PowerLevel::Number(level.into()),
                _ => PowerLevel::Infinite,
            },
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomEphemeral<'a> {
    room_id: &'a OwnedRoomId,
    #[serde(skip_serializing_if = "Option::is_none")]
    typing_user_ids: Option<Vec<OwnedUserId>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    receipts: Vec<ReceiptUpdate>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptUpdate {
    event_id: OwnedEventId,
    user_id: OwnedUserId,
    receipt_type: ReadReceiptType,
    #[serde(skip_serializing_if = "Option::is_none")]
    ts: Option<MilliSecondsSinceUnixEpoch>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
}

/// One entry per room with new ephemeral data. Typing is a replacement list
/// (including an empty list to clear it); receipts are incremental updates.
pub(crate) fn ephemeral_deltas(joined: &BTreeMap<OwnedRoomId, JoinedRoomUpdate>) -> Vec<RoomEphemeral<'_>> {
    let mut rooms = Vec::new();
    for (room_id, update) in joined {
        let mut room = RoomEphemeral {
            room_id,
            typing_user_ids: None,
            receipts: Vec::new(),
        };
        for event in &update.ephemeral {
            match event.deserialize() {
                Ok(AnySyncEphemeralRoomEvent::Typing(event)) => {
                    room.typing_user_ids = Some(event.content.user_ids);
                }
                Ok(AnySyncEphemeralRoomEvent::Receipt(event)) => {
                    for (event_id, receipts) in event.content {
                        for (receipt_type, users) in receipts {
                            let receipt_type = match receipt_type {
                                ReceiptType::Read => ReadReceiptType::Read,
                                ReceiptType::ReadPrivate => ReadReceiptType::Private,
                                _ => continue,
                            };
                            for (user_id, receipt) in users {
                                room.receipts.push(ReceiptUpdate {
                                    event_id: event_id.clone(),
                                    user_id,
                                    receipt_type,
                                    ts: receipt.ts,
                                    thread_id: receipt.thread.as_str().map(str::to_owned),
                                });
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        if room.typing_user_ids.is_some() || !room.receipts.is_empty() {
            rooms.push(room);
        }
    }
    rooms
}
