//! Member moderation on the active sidecar session: kick, ban and unban.
//!
//! These go straight to the Matrix endpoints (like `invite`), so they work for rooms the
//! client has not synced yet. A refusal keeps the server's `[403 / M_FORBIDDEN]` text in the
//! error, which the page classifies as a typed `forbidden` error.

use matrix_sdk::ruma::{
    api::client::membership::{
        ban_user::v3::Request as BanRequest, kick_user::v3::Request as KickRequest,
        unban_user::v3::Request as UnbanRequest,
    },
    OwnedRoomId, OwnedUserId,
};

use crate::backend::{client_of, BackendState};

/// An empty reason is no reason.
fn clean(reason: Option<String>) -> Option<String> {
    reason.map(|r| r.trim().to_owned()).filter(|r| !r.is_empty())
}

/// Removes a joined (or invited) user from the room; they can join again.
pub(crate) async fn backend_kick(
    state: &BackendState,
    room_id: OwnedRoomId,
    user_id: OwnedUserId,
    reason: Option<String>,
) -> Result<(), String> {
    let client = client_of(state)?;
    let mut request = KickRequest::new(room_id, user_id);
    request.reason = clean(reason);
    client.send(request).await.map_err(|e| format!("kick: {e}"))?;
    Ok(())
}

/// Removes the user and keeps them out until an unban.
pub(crate) async fn backend_ban(
    state: &BackendState,
    room_id: OwnedRoomId,
    user_id: OwnedUserId,
    reason: Option<String>,
) -> Result<(), String> {
    let client = client_of(state)?;
    let mut request = BanRequest::new(room_id, user_id);
    request.reason = clean(reason);
    client.send(request).await.map_err(|e| format!("ban: {e}"))?;
    Ok(())
}

/// Lifts a ban; the user can be invited or join again.
pub(crate) async fn backend_unban(
    state: &BackendState,
    room_id: OwnedRoomId,
    user_id: OwnedUserId,
    reason: Option<String>,
) -> Result<(), String> {
    let client = client_of(state)?;
    let mut request = UnbanRequest::new(room_id, user_id);
    request.reason = clean(reason);
    client.send(request).await.map_err(|e| format!("unban: {e}"))?;
    Ok(())
}
