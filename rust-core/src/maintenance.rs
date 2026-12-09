//! Small session tools of the settings: `backend_clear_cache` (Settings →
//! About → clear cache) and `backend_access_token` (Developer tools).

use crate::backend::{client_of, BackendState};

/// Drops what the SDK caches on disk and can load again: the stored room
/// timelines (event cache) and the media cache. The session, the crypto store
/// (device keys, room keys) and the room list stay, so the next start needs no
/// login and loses no keys.
pub(crate) async fn backend_clear_cache(state: &BackendState) -> Result<(), String> {
    let client = client_of(state)?;
    client
        .event_cache()
        .clear_all_rooms()
        .await
        .map_err(|e| format!("clear event cache: {e}"))?;
    // Applies the media retention policy: expired and over-sized files go.
    client
        .media()
        .clean()
        .await
        .map_err(|e| format!("clear media cache: {e}"))?;
    Ok(())
}

/// The access token of the running session, for the page's developer tools.
pub(crate) fn backend_access_token(state: &BackendState) -> Result<String, String> {
    client_of(state)?
        .access_token()
        .ok_or_else(|| "this session has no access token".to_string())
}
