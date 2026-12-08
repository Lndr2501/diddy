//! Tauri wrappers over the shared Rust core (`diddy_core::backend`, rust-core/).
//!
//! The matrix-rust-sdk backend itself — login, restore, sync loop, stores,
//! secrets — lives only in `rust-core/`, which the Electron sidecar uses too
//! (docs/rust-backend.md). This module is just the `#[tauri::command]` surface:
//! the ten `backend_*` commands the page can `invoke`, with the names and
//! arguments listed in `capabilities/` and `cinny/tests/tauriAcl.test.cjs`.
//! The sidecar's additional commands (invites, history, media, recovery, …)
//! are deliberately not exposed here.

use diddy_core::backend::{self, MessageSummary, RoomSummary, SessionInfo};
use tauri::{AppHandle, Manager, State};

pub use diddy_core::backend::BackendState;

/// Hands the app's version to the core's user agent and routes its log lines
/// into the app log file. Called once at startup.
pub fn init(version: &str) {
    backend::set_app_version(version);
    diddy_core::set_log_sink(crate::diag::write_line);
}

#[tauri::command]
pub async fn backend_login(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
    password: String,
    device_name: String,
) -> Result<SessionInfo, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    backend::backend_login(&state, &base, &homeserver, &user, &password, &device_name).await
}

#[tauri::command]
pub async fn backend_restore(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
) -> Result<SessionInfo, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    backend::backend_restore(&state, &base, &homeserver, &user).await
}

#[tauri::command]
pub async fn backend_whoami(state: State<'_, BackendState>) -> Result<SessionInfo, String> {
    backend::backend_whoami(&state).await
}

#[tauri::command]
pub async fn backend_rooms(state: State<'_, BackendState>) -> Result<Vec<RoomSummary>, String> {
    backend::backend_rooms(&state).await
}

#[tauri::command]
pub async fn backend_room_messages(
    state: State<'_, BackendState>,
    room_id: String,
    limit: Option<u32>,
) -> Result<Vec<MessageSummary>, String> {
    backend::backend_room_messages(&state, &room_id, limit).await
}

#[tauri::command]
pub async fn backend_send_message(
    state: State<'_, BackendState>,
    room_id: String,
    body: String,
) -> Result<String, String> {
    backend::backend_send_message(&state, &room_id, &body, None).await
}

#[tauri::command]
pub async fn backend_join(state: State<'_, BackendState>, room: String) -> Result<String, String> {
    backend::backend_join(&state, &room).await
}

#[tauri::command]
pub async fn backend_leave(state: State<'_, BackendState>, room_id: String) -> Result<(), String> {
    backend::backend_leave(&state, &room_id).await
}

#[tauri::command]
pub async fn backend_logout(state: State<'_, BackendState>) -> Result<(), String> {
    backend::backend_logout(&state, false).await
}

#[tauri::command]
pub async fn backend_wait_sync(state: State<'_, BackendState>) -> Result<serde_json::Value, String> {
    backend::backend_wait_sync(&state).await
}
