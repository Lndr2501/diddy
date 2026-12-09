//! The stdio protocol of the `diddy-backend` sidecar: newline-delimited JSON
//! (NDJSON, UTF-8), one object per line.
//!
//! - Request (stdin): `{"id": "<string or number>", "cmd": "backend_…", "args": {…}}`
//! - Response (stdout): `{"id": …, "ok": true, "value": …}` or
//!   `{"id": …, "ok": false, "error": "<message>"}` (typed failures use an error object).
//!
//! The command names and argument keys are exactly the ones the page passes
//! to `invoke` (`cinny/src/client/rustBackend.ts`): Tauri turned the Rust
//! `snake_case` parameters into `camelCase` keys (`deviceName`, `roomId`), so
//! the sidecar reads `camelCase` too. A request that cannot be attributed to an
//! id (malformed JSON, a line over the size limit) is answered with
//! `"id": null`. Stdout carries nothing but response lines; log lines and the
//! `READY` line go to stderr (`src/main.rs`).
//!
//! Every request runs in its own task, and the answers reach stdout through a
//! bounded channel and a single writer task: a `backend_wait_sync` long poll
//! (up to 60 s) never blocks a `backend_send_message` or a `backend_logout`
//! behind it, and answers come back in completion order — the caller matches
//! them by id. At most [`Limits::max_in_flight`] requests run at once; more are
//! rejected right away instead of piling up tasks. A line longer than
//! [`Limits::max_line_bytes`] is discarded as it streams in (it is never held
//! in memory as a whole) and rejected.
//!
//! Request arguments are never logged — `backend_login` carries the password.

use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, Semaphore};

use crate::backend::{self, BackendState};
use crate::command_error::{ApiFailure, CommandError};
use crate::presence::{self, ReadReceiptType};

/// Version of the command contract (`backend_info`). 1 is the ten stage-1
/// commands the Tauri shell also has; 2 adds `backend_info` and the `session`
/// argument. 3 adds typed secret-bearing errors and the cross-signing UIA
/// round trip. New commands alone are announced through the command list.
pub const PROTOCOL_VERSION: u32 = 3;

/// The commands the sidecar serves: the ten stage-1 `backend_*` commands of
/// the Tauri shell (same names) plus the sidecar-only ones after them.
pub const COMMANDS: [&str; 84] = [
    "backend_info",
    "backend_login_flows",
    "backend_login_token",
    "backend_encryption_state",
    "backend_recover",
    "backend_enable_recovery",
    "backend_bootstrap_cross_signing",
    "backend_room_history",
    "backend_invites",
    "backend_media_download",
    "backend_media_read",
    "backend_media_close",
    "backend_media_upload_begin",
    "backend_media_upload_append",
    "backend_media_upload_finish",
    "backend_send_event",
    "backend_room_state",
    "backend_send_state",
    "backend_redact",
    "backend_send_to_device",
    "backend_openid_token",
    "backend_login",
    "backend_restore",
    "backend_whoami",
    "backend_rooms",
    "backend_room_messages",
    "backend_send_message",
    "backend_join",
    "backend_leave",
    "backend_logout",
    "backend_wait_sync",
    "backend_get_account_data",
    "backend_set_account_data",
    "backend_push_rules",
    "backend_set_room_notification_mode",
    "backend_create_room",
    "backend_invite",
    "backend_send_receipt",
    "backend_set_typing",
    "backend_room_members",
    "backend_devices",
    "backend_rename_device",
    "backend_delete_devices",
    "backend_room_thread",
    "backend_reauthenticate",
    "backend_search_messages",
    "backend_public_rooms",
    "backend_search_users",
    "backend_get_profile",
    "backend_set_profile",
    "backend_kick",
    "backend_ban",
    "backend_unban",
    "backend_set_push_rule_actions",
    "backend_put_push_rule",
    "backend_delete_push_rule",
    "backend_threepids",
    "backend_pushers",
    "backend_set_pusher",
    "backend_account_data_types",
    "backend_set_presence",
    "backend_get_presence",
    "backend_verification_request",
    "backend_verification_accept",
    "backend_verification_start_sas",
    "backend_verification_confirm_sas",
    "backend_verification_cancel",
    "backend_export_room_keys",
    "backend_import_room_keys",
    "backend_clear_cache",
    "backend_access_token",
    "backend_space_hierarchy",
    "backend_notifications",
    "backend_timestamp_to_event",
    "backend_room_event",
    "backend_delayed_events_list",
    "backend_send_delayed_event",
    "backend_update_delayed_event",
    "backend_room_aliases",
    "backend_set_room_alias",
    "backend_delete_room_alias",
    "backend_get_room_visibility",
    "backend_set_room_visibility",
    "backend_upgrade_room",
];

/// Size and concurrency bounds of one [`serve_with`] loop.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Longest request line accepted, in bytes (without the newline).
    pub max_line_bytes: usize,
    /// Requests running at the same time; more are rejected.
    pub max_in_flight: usize,
    /// How long a shutdown waits for running requests to answer.
    pub shutdown_grace: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_line_bytes: 16 * 1024 * 1024,
            max_in_flight: 64,
            // Kept below Electron's `killGraceMs` (4.5 s) including the 1 s writer flush so the
            // sidecar exits cleanly before SIGTERM / Windows TerminateProcess.
            shutdown_grace: Duration::from_secs(3),
        }
    }
}

/// Answers waiting for the stdout writer. Requests block on a full queue, so a
/// slow reader on the other end slows the backend down instead of growing memory.
const RESPONSE_QUEUE: usize = 128;

/// One backend: the session state plus the data directory its stores live in
/// (`<data dir>/backend/…`, the equivalent of Tauri's `app_data_dir`).
pub struct Backend {
    state: BackendState,
    data_dir: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginArgs {
    homeserver: String,
    user: String,
    password: String,
    device_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginTokenArgs {
    homeserver: String,
    token: String,
    device_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginFlowsArgs {
    homeserver: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameDeviceArgs {
    device_id: String,
    display_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteDevicesArgs {
    device_ids: Vec<String>,
    #[serde(default)]
    auth: Option<crate::devices::DeviceAuth>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogoutArgs {
    #[serde(default)]
    local_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoverArgs {
    key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnableRecoveryArgs {
    #[serde(default)]
    passphrase: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapArgs {
    auth: Option<crate::devices::DeviceAuth>,
}

#[derive(Deserialize)]
struct ReauthenticateArgs {
    homeserver: String,
    user: String,
    password: Option<String>,
    token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreArgs {
    homeserver: String,
    user: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomMessagesArgs {
    room_id: String,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendMessageArgs {
    room_id: String,
    body: String,
    #[serde(default)]
    txn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaDownloadArgs {
    source: matrix_sdk::ruma::events::room::MediaSource,
    #[serde(default)]
    thumbnail: Option<crate::media::ThumbnailRequest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaReadArgs {
    handle: u64,
    offset: u64,
    length: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandleArgs {
    handle: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadBeginArgs {
    mimetype: String,
    size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadAppendArgs {
    handle: u64,
    offset: u64,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadFinishArgs {
    handle: u64,
    #[serde(default)]
    encrypt: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendEventArgs {
    room_id: String,
    event_type: String,
    content: Value,
    #[serde(default)]
    txn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomStateArgs {
    room_id: String,
    event_type: String,
    #[serde(default)]
    state_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendStateArgs {
    room_id: String,
    event_type: String,
    state_key: String,
    content: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedactArgs {
    room_id: String,
    event_id: String,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendReceiptArgs {
    room_id: String,
    event_id: String,
    receipt_type: ReadReceiptType,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetTypingArgs {
    room_id: String,
    typing: bool,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToDeviceArgs {
    event_type: String,
    #[serde(default)]
    encrypted: bool,
    messages: crate::rtc::ToDeviceMessages,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomHistoryArgs {
    room_id: String,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomThreadArgs {
    room_id: String,
    root_id: String,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinArgs {
    room: String,
    /// Servers to ask first, e.g. the one whose directory listed the room.
    #[serde(default)]
    via: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomIdArgs {
    room_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetAccountDataArgs {
    event_type: String,
    room_id: Option<matrix_sdk::ruma::OwnedRoomId>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAccountDataArgs {
    #[serde(flatten)]
    target: GetAccountDataArgs,
    content: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomNotificationArgs {
    room_id: matrix_sdk::ruma::OwnedRoomId,
    mode: crate::account::RoomNotificationMode,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetPushRuleActionsArgs {
    kind: String,
    rule_id: String,
    actions: Vec<matrix_sdk::ruma::push::Action>,
}

#[derive(Deserialize)]
struct PutPushRuleArgs {
    kind: String,
    rule: crate::account_settings::PushRuleArg,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeletePushRuleArgs {
    kind: String,
    rule_id: String,
}

#[derive(Deserialize)]
struct SetPusherArgs {
    pusher: crate::account_settings::PusherArg,
}

#[derive(Deserialize)]
struct CreateRoomArgs {
    options: crate::account::CreateRoomOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemberActionArgs {
    room_id: matrix_sdk::ruma::OwnedRoomId,
    user_id: matrix_sdk::ruma::OwnedUserId,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InviteArgs {
    room_id: matrix_sdk::ruma::OwnedRoomId,
    user_id: matrix_sdk::ruma::OwnedUserId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetPresenceArgs {
    presence: crate::user_presence::Presence,
    #[serde(default)]
    status_msg: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserIdArgs {
    user_id: matrix_sdk::ruma::OwnedUserId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlowArgs {
    flow_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelVerificationArgs {
    flow_id: String,
    /// The emojis did not match.
    #[serde(default)]
    mismatch: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestVerificationArgs {
    #[serde(default)]
    device_id: Option<String>,
}

#[derive(Deserialize)]
struct ImportRoomKeysArgs {
    keys: String,
}

/// Parses the arguments of `cmd`. `null` (no arguments) counts as `{}`.
/// With `redact`, a type error does not repeat serde's message: it quotes the
/// offending value (`invalid type: integer 1234`), and for `backend_login`
/// that value may be the password.
fn parse_args<T: DeserializeOwned>(cmd: &str, args: Value, redact: bool) -> Result<T, String> {
    let args = if args.is_null() { json!({}) } else { args };
    serde_json::from_value(args).map_err(|error| {
        let message = error.to_string();
        if redact && !message.starts_with("missing field") {
            format!("invalid args for command {cmd}")
        } else {
            format!("invalid args for command {cmd}: {message}")
        }
    })
}

fn private_args<T: DeserializeOwned>(cmd: &str, args: Value) -> Result<T, CommandError> {
    parse_args(cmd, args, true).map_err(|_| {
        ApiFailure::new("unknown", "Invalid backend arguments", false).into()
    })
}

fn to_value<T: Serialize>(value: T) -> Result<Value, CommandError> {
    serde_json::to_value(value).map_err(|e| format!("backend: encode answer: {e}").into())
}

impl Backend {
    /// A backend whose stores live under `data_dir/backend/`.
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            state: BackendState::default(),
            data_dir,
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    #[cfg(test)]
    pub(crate) fn state(&self) -> &BackendState {
        &self.state
    }

    /// Runs one command with the page's arguments and returns its JSON answer
    /// (`null` for commands without one) or the error message. A `session`
    /// argument (the generation from `SessionInfo`) binds the command to that
    /// session: it fails with `stale session` once another one replaced it.
    /// Login and restore start a new session and ignore it.
    pub async fn invoke(&self, cmd: &str, args: Value) -> Result<Value, CommandError> {
        let expected = match args.get("session") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_u64()
                    .ok_or_else(|| format!("invalid args for command {cmd}: session must be a session number"))?,
            ),
        };
        let expected = if matches!(
            cmd,
            "backend_login" | "backend_login_token" | "backend_login_flows" | "backend_restore" | "backend_info" | "backend_reauthenticate"
        ) {
            None
        } else {
            expected
        };
        backend::with_expected_session(expected, self.dispatch(cmd, args)).await
    }

    async fn dispatch(&self, cmd: &str, args: Value) -> Result<Value, CommandError> {
        let state = &self.state;
        match cmd {
            "backend_login" => {
                let a: LoginArgs = private_args(cmd, args)?;
                to_value(
                    backend::backend_login(
                        state,
                        &self.data_dir,
                        &a.homeserver,
                        &a.user,
                        &a.password,
                        &a.device_name,
                    )
                    .await?,
                )
            }
            "backend_restore" => {
                let a: RestoreArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_restore(state, &self.data_dir, &a.homeserver, &a.user).await?)
            }
            "backend_info" => {
                let (session, active) = backend::session_state(state)?;
                Ok(json!({
                    "kind": "rust",
                    "protocol": PROTOCOL_VERSION,
                    "commands": COMMANDS.as_slice(),
                    "session": session,
                    "active": active,
                }))
            }
            "backend_whoami" => to_value(backend::backend_whoami(state).await?),
            "backend_rooms" => to_value(backend::backend_rooms(state).await?),
            "backend_room_messages" => {
                let a: RoomMessagesArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_room_messages(state, &a.room_id, a.limit).await?)
            }
            "backend_send_message" => {
                // The message body is private: no serde detail that could quote it.
                let a: SendMessageArgs = parse_args(cmd, args, true)?;
                to_value(backend::backend_send_message(state, &a.room_id, &a.body, a.txn_id.as_deref()).await?)
            }
            "backend_join" => {
                let a: JoinArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_join_via(state, &a.room, &a.via).await?)
            }
            "backend_leave" => {
                let a: RoomIdArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_leave(state, &a.room_id).await?)
            }
            "backend_logout" => {
                let a: LogoutArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_logout(state, a.local_only).await?)
            }
            "backend_login_token" => {
                // The token logs the account in: never quoted in an error.
                let a: LoginTokenArgs = private_args(cmd, args)?;
                to_value(
                    backend::backend_login_token(state, &self.data_dir, &a.homeserver, &a.token, &a.device_name).await?,
                )
            }
            "backend_login_flows" => {
                let a: LoginFlowsArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_login_flows(&a.homeserver).await?)
            }
            "backend_room_history" => {
                let a: RoomHistoryArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_room_history(state, &a.room_id, a.from.as_deref(), a.limit).await?)
            }
            "backend_invites" => to_value(backend::backend_invites(state).await?),
            "backend_media_download" => {
                // The source carries the file's decryption key.
                let a: MediaDownloadArgs = parse_args(cmd, args, true)?;
                to_value(backend::backend_media_download(state, a.source, a.thumbnail.as_ref()).await?)
            }
            "backend_media_read" => {
                let a: MediaReadArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_media_read(state, a.handle, a.offset, a.length)?)
            }
            "backend_media_close" => {
                let a: HandleArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_media_close(state, a.handle)?)
            }
            "backend_media_upload_begin" => {
                let a: UploadBeginArgs = parse_args(cmd, args, false)?;
                to_value(backend::backend_media_upload_begin(state, &a.mimetype, a.size)?)
            }
            "backend_media_upload_append" => {
                // File bytes are private: no serde detail that could quote them.
                let a: UploadAppendArgs = parse_args(cmd, args, true)?;
                to_value(backend::backend_media_upload_append(state, a.handle, a.offset, &a.data)?)
            }
            "backend_media_upload_finish" => {
                let a: UploadFinishArgs = parse_args(cmd, args, false)?;
                backend::backend_media_upload_finish(state, a.handle, a.encrypt).await.map_err(Into::into)
            }
            "backend_room_state" => {
                let a: RoomStateArgs = parse_args(cmd, args, false)?;
                to_value(crate::rtc::backend_room_state(state, &a.room_id, &a.event_type, a.state_key.as_deref()).await?)
            }
            "backend_send_state" => {
                let a: SendStateArgs = parse_args(cmd, args, true)?;
                to_value(crate::rtc::backend_send_state(state, &a.room_id, &a.event_type, &a.state_key, a.content).await?)
            }
            "backend_redact" => {
                let a: RedactArgs = parse_args(cmd, args, false)?;
                to_value(crate::rtc::backend_redact(state, &a.room_id, &a.event_id, a.reason.as_deref()).await?)
            }
            "backend_send_to_device" => {
                // The contents carry media keys: never quoted in an error.
                let a: ToDeviceArgs = parse_args(cmd, args, true)?;
                crate::rtc::backend_send_to_device(state, &a.event_type, a.encrypted, a.messages).await.map_err(Into::into)
            }
            "backend_openid_token" => crate::rtc::backend_openid_token(state).await.map_err(Into::into),
            "backend_send_event" => {
                let a: SendEventArgs = parse_args(cmd, args, true)?;
                to_value(
                    backend::backend_send_event(state, &a.room_id, &a.event_type, a.content, a.txn_id.as_deref()).await?,
                )
            }
            "backend_encryption_state" => to_value(backend::backend_encryption_state(state).await?),
            "backend_recover" => {
                let a: RecoverArgs = private_args(cmd, args)?;
                to_value(backend::backend_recover(state, &a.key).await?)
            }
            "backend_enable_recovery" => {
                let a: EnableRecoveryArgs = private_args(cmd, args)?;
                let key = backend::backend_enable_recovery(state, a.passphrase.as_deref()).await?;
                Ok(json!({ "recoveryKey": key }))
            }
            "backend_bootstrap_cross_signing" => {
                let a: BootstrapArgs = private_args(cmd, args)?;
                backend::backend_bootstrap_cross_signing(state, a.auth).await
            }
            "backend_wait_sync" => backend::backend_wait_sync(state).await.map_err(Into::into),
            "backend_get_account_data" => {
                let a: GetAccountDataArgs = parse_args(cmd, args, false)?;
                to_value(crate::account::get_account_data(state, &a.event_type, a.room_id).await?)
            }
            "backend_set_account_data" => {
                let a: SetAccountDataArgs = parse_args(cmd, args, true)?;
                to_value(crate::account::set_account_data(state, &a.target.event_type, a.content, a.target.room_id).await?)
            }
            "backend_push_rules" => crate::account::push_rules(state).await.map_err(Into::into),
            "backend_set_room_notification_mode" => {
                let a: RoomNotificationArgs = parse_args(cmd, args, false)?;
                to_value(crate::account::set_room_notification_mode(state, a.room_id, a.mode).await?)
            }
            "backend_set_push_rule_actions" => {
                let a: SetPushRuleActionsArgs = parse_args(cmd, args, false)?;
                to_value(crate::account_settings::set_push_rule_actions(state, &a.kind, a.rule_id, a.actions).await?)
            }
            "backend_put_push_rule" => {
                let a: PutPushRuleArgs = parse_args(cmd, args, false)?;
                to_value(crate::account_settings::put_push_rule(state, &a.kind, a.rule).await?)
            }
            "backend_delete_push_rule" => {
                let a: DeletePushRuleArgs = parse_args(cmd, args, false)?;
                to_value(crate::account_settings::delete_push_rule(state, &a.kind, a.rule_id).await?)
            }
            "backend_threepids" => crate::account_settings::threepids(state).await.map_err(Into::into),
            "backend_pushers" => crate::account_settings::pushers(state).await.map_err(Into::into),
            "backend_set_pusher" => {
                // The push key of an email pusher is the address: no serde detail that could quote it.
                let a: SetPusherArgs = parse_args(cmd, args, true)?;
                to_value(crate::account_settings::set_pusher(state, a.pusher).await?)
            }
            "backend_account_data_types" => crate::account_settings::account_data_types(state).await.map_err(Into::into),
            "backend_create_room" => {
                let a: CreateRoomArgs = parse_args(cmd, args, true)?;
                to_value(crate::account::create_room(state, a.options).await?)
            }
            "backend_invite" => {
                let a: InviteArgs = parse_args(cmd, args, false)?;
                to_value(crate::account::invite(state, a.room_id, a.user_id).await?)
            }
            "backend_send_receipt" => {
                let a: SendReceiptArgs = parse_args(cmd, args, false)?;
                to_value(presence::backend_send_receipt(state, &a.room_id, &a.event_id, a.receipt_type).await?)
            }
            "backend_set_typing" => {
                let a: SetTypingArgs = parse_args(cmd, args, false)?;
                to_value(presence::backend_set_typing(state, &a.room_id, a.typing, a.timeout_ms).await?)
            }
            "backend_room_members" => {
                let a: RoomIdArgs = parse_args(cmd, args, false)?;
                to_value(presence::backend_room_members(state, &a.room_id).await?)
            }
            "backend_devices" => to_value(crate::devices::backend_devices(state).await?),
            "backend_rename_device" => {
                let a: RenameDeviceArgs = parse_args(cmd, args, false)?;
                to_value(crate::devices::backend_rename_device(state, &a.device_id, &a.display_name).await?)
            }
            "backend_delete_devices" => {
                // The password is in `auth`: no serde detail that could quote it.
                let a: DeleteDevicesArgs = private_args(cmd, args)?;
                crate::devices::backend_delete_devices(state, &a.device_ids, a.auth).await
            }
            "backend_search_messages" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::directory::search_messages(state, a).await?)
            }
            "backend_public_rooms" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::directory::public_rooms(state, a).await?)
            }
            "backend_search_users" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::directory::search_users(state, a).await?)
            }
            "backend_get_profile" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::directory::get_profile(state, a).await?)
            }
            "backend_set_profile" => {
                let a = parse_args(cmd, args, false)?;
                to_value(crate::directory::set_profile(state, a).await?)
            }
            "backend_room_thread" => {
                let a: RoomThreadArgs = parse_args(cmd, args, false)?;
                to_value(crate::threads::backend_room_thread(state, &a.room_id, &a.root_id, a.from.as_deref(), a.limit).await?)
            }
            "backend_reauthenticate" => {
                let a: ReauthenticateArgs = private_args(cmd, args)?;
                to_value(backend::backend_reauthenticate(
                    state, &self.data_dir, &a.homeserver, &a.user, a.password.as_deref(), a.token.as_deref(),
                ).await?)
            }
            "backend_kick" => {
                let a: MemberActionArgs = parse_args(cmd, args, false)?;
                to_value(crate::moderation::backend_kick(state, a.room_id, a.user_id, a.reason).await?)
            }
            "backend_ban" => {
                let a: MemberActionArgs = parse_args(cmd, args, false)?;
                to_value(crate::moderation::backend_ban(state, a.room_id, a.user_id, a.reason).await?)
            }
            "backend_unban" => {
                let a: MemberActionArgs = parse_args(cmd, args, false)?;
                to_value(crate::moderation::backend_unban(state, a.room_id, a.user_id, a.reason).await?)
            }
            "backend_set_presence" => {
                let a: SetPresenceArgs = parse_args(cmd, args, false)?;
                to_value(crate::user_presence::backend_set_presence(state, a.presence, a.status_msg).await?)
            }
            "backend_get_presence" => {
                let a: UserIdArgs = parse_args(cmd, args, false)?;
                to_value(crate::user_presence::backend_get_presence(state, a.user_id).await?)
            }
            "backend_verification_request" => {
                let a: RequestVerificationArgs = parse_args(cmd, args, false)?;
                let flow_id = crate::verification::backend_verification_request(state, a.device_id.as_deref()).await?;
                Ok(json!({ "flowId": flow_id }))
            }
            "backend_verification_accept" => {
                let a: FlowArgs = parse_args(cmd, args, false)?;
                to_value(crate::verification::backend_verification_accept(state, &a.flow_id).await?)
            }
            "backend_verification_start_sas" => {
                let a: FlowArgs = parse_args(cmd, args, false)?;
                to_value(crate::verification::backend_verification_start_sas(state, &a.flow_id).await?)
            }
            "backend_verification_confirm_sas" => {
                let a: FlowArgs = parse_args(cmd, args, false)?;
                to_value(crate::verification::backend_verification_confirm_sas(state, &a.flow_id).await?)
            }
            "backend_verification_cancel" => {
                let a: CancelVerificationArgs = parse_args(cmd, args, false)?;
                to_value(crate::verification::backend_verification_cancel(state, &a.flow_id, a.mismatch).await?)
            }
            "backend_export_room_keys" => {
                // The answer is the key material: never logged, and it only travels back to the page.
                let keys = crate::room_keys::backend_export_room_keys(state, &self.data_dir).await?;
                Ok(json!({ "keys": keys }))
            }
            "backend_import_room_keys" => {
                // The keys are secret: no serde detail that could quote them.
                let a: ImportRoomKeysArgs = parse_args(cmd, args, true)?;
                to_value(crate::room_keys::backend_import_room_keys(state, &self.data_dir, &a.keys).await?)
            }
            "backend_clear_cache" => to_value(crate::maintenance::backend_clear_cache(state).await?),
            "backend_access_token" => {
                Ok(json!({ "accessToken": crate::maintenance::backend_access_token(state)? }))
            }
            "backend_space_hierarchy" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::room_tools::space_hierarchy(state, a).await?)
            }
            "backend_notifications" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::room_tools::notifications(state, a).await?)
            }
            "backend_timestamp_to_event" => {
                let a = parse_args(cmd, args, false)?;
                crate::room_tools::timestamp_to_event(state, a).await
            }
            "backend_room_event" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::room_tools::room_event(state, a).await?)
            }
            "backend_delayed_events_list" => crate::room_tools::delayed_events_list(state).await,
            "backend_send_delayed_event" => {
                // The content is the message text.
                let a = parse_args(cmd, args, true)?;
                crate::room_tools::send_delayed_event(state, a).await
            }
            "backend_update_delayed_event" => {
                let a = parse_args(cmd, args, false)?;
                to_value(crate::room_tools::update_delayed_event(state, a).await?)
            }
            "backend_room_aliases" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::room_tools::room_aliases(state, a).await?)
            }
            "backend_set_room_alias" => {
                let a = parse_args(cmd, args, false)?;
                to_value(crate::room_tools::set_room_alias(state, a).await?)
            }
            "backend_delete_room_alias" => {
                let a = parse_args(cmd, args, false)?;
                to_value(crate::room_tools::delete_room_alias(state, a).await?)
            }
            "backend_get_room_visibility" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::room_tools::get_room_visibility(state, a).await?)
            }
            "backend_set_room_visibility" => {
                let a = parse_args(cmd, args, false)?;
                to_value(crate::room_tools::set_room_visibility(state, a).await?)
            }
            "backend_upgrade_room" => {
                let a = parse_args(cmd, args, false)?;
                Ok(crate::room_tools::upgrade_room(state, a).await?)
            }
            _ => Err(format!("unknown command: {cmd}").into()),
        }
    }

    /// Stops the running session for a process exit; the session itself is
    /// kept for the next start ([`backend::shutdown`]).
    pub async fn shutdown(&self, grace: Duration) {
        backend::shutdown(&self.state, grace).await;
    }
}

/// One parsed request line.
enum Incoming {
    Request { id: Value, cmd: String, args: Value },
    Invalid { id: Value, error: String },
}

/// Parses one request line. Error messages never quote the line itself (it
/// may hold a password); serde_json's syntax errors only name a position.
fn parse_request(line: &[u8]) -> Incoming {
    let invalid = |id: Value, error: &str| Incoming::Invalid {
        id,
        error: format!("malformed request: {error}"),
    };
    let value: Value = match serde_json::from_slice(line) {
        Ok(value) => value,
        Err(error) => return invalid(Value::Null, &error.to_string()),
    };
    let Value::Object(mut object) = value else {
        return invalid(Value::Null, "expected a JSON object");
    };
    let id = match object.remove("id") {
        Some(id @ (Value::String(_) | Value::Number(_))) => id,
        _ => return invalid(Value::Null, "id must be a string or a number"),
    };
    let cmd = match object.remove("cmd") {
        Some(Value::String(cmd)) => cmd,
        _ => return invalid(id, "cmd must be a string"),
    };
    let args = object.remove("args").unwrap_or(Value::Null);
    Incoming::Request { id, cmd, args }
}

/// The response line (without the newline) for one answer.
/// Always emits `"id"` first so clients can extract the request id from the leading bytes of an
/// oversized reply (including error responses) before dropping the rest of the line.
fn response_line(id: Value, result: Result<Value, CommandError>) -> String {
    let id_json = serde_json::to_string(&id).unwrap_or_else(|_| "null".to_string());
    match result {
        Ok(value) => {
            let value_json = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_string());
            format!("{{\"id\":{id_json},\"ok\":true,\"value\":{value_json}}}")
        }
        Err(error) => {
            let error_json = serde_json::to_string(&error).unwrap_or_else(|_| "\"error\"".to_string());
            format!("{{\"id\":{id_json},\"ok\":false,\"error\":{error_json}}}")
        }
    }
}

/// One line read by [`read_bounded_line`].
enum Line {
    Complete(Vec<u8>),
    /// Longer than the limit: its bytes were discarded while they streamed in.
    TooLong,
    Eof,
}

/// Reads one `\n`-terminated line of at most `max` bytes. A longer line is
/// consumed up to its newline without being buffered, so a runaway writer
/// cannot make the sidecar allocate without bound. A last line without a
/// newline before EOF still counts as a line.
async fn read_bounded_line<R: AsyncBufRead + Unpin>(reader: &mut R, max: usize) -> io::Result<Line> {
    let mut line = Vec::new();
    let mut too_long = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(if too_long {
                Line::TooLong
            } else if line.is_empty() {
                Line::Eof
            } else {
                Line::Complete(line)
            });
        }
        let (chunk, consumed, done) = match available.iter().position(|byte| *byte == b'\n') {
            Some(pos) => (&available[..pos], pos + 1, true),
            None => (available, available.len(), false),
        };
        if !too_long {
            if line.len() + chunk.len() > max {
                too_long = true;
                line = Vec::new();
            } else {
                line.extend_from_slice(chunk);
            }
        }
        reader.consume(consumed);
        if done {
            return Ok(if too_long { Line::TooLong } else { Line::Complete(line) });
        }
    }
}

/// [`serve_with`] with the default [`Limits`].
pub async fn serve<R, W, S>(backend: Arc<Backend>, reader: R, writer: W, shutdown: S) -> io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
    S: Future<Output = ()>,
{
    serve_with(backend, reader, writer, shutdown, Limits::default()).await
}

/// Serves requests from `reader` and writes the answers to `writer` until the
/// reader ends (EOF) or `shutdown` resolves. Then the running session is
/// stopped ([`Backend::shutdown`]: pending `backend_wait_sync` calls answer
/// `{"stopped": true}`), running requests get up to
/// [`Limits::shutdown_grace`] to answer, and the queued answers are flushed.
pub async fn serve_with<R, W, S>(
    backend: Arc<Backend>,
    mut reader: R,
    writer: W,
    shutdown: S,
    limits: Limits,
) -> io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
    S: Future<Output = ()>,
{
    let (tx, mut rx) = mpsc::channel::<String>(RESPONSE_QUEUE);
    let writer_task = tokio::spawn(async move {
        let mut writer = writer;
        while let Some(line) = rx.recv().await {
            writer.write_all(line.as_bytes()).await?;
            writer.write_all(b"\n").await?;
            writer.flush().await?;
        }
        writer.flush().await
    });

    let max_in_flight = limits.max_in_flight.max(1);
    let permits = Arc::new(Semaphore::new(max_in_flight));
    tokio::pin!(shutdown);
    let read_result = loop {
        let line = tokio::select! {
            biased;
            () = &mut shutdown => break Ok(()),
            line = read_bounded_line(&mut reader, limits.max_line_bytes) => line,
        };
        let bytes = match line {
            Err(error) => break Err(error),
            Ok(Line::Eof) => break Ok(()),
            Ok(Line::TooLong) => {
                let error = format!("request line longer than {} bytes", limits.max_line_bytes);
                let _ = tx.send(response_line(Value::Null, Err(error.into()))).await;
                continue;
            }
            Ok(Line::Complete(bytes)) => bytes,
        };
        if bytes.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let (id, cmd, args) = match parse_request(&bytes) {
            Incoming::Invalid { id, error } => {
                let _ = tx.send(response_line(id, Err(error.into()))).await;
                continue;
            }
            Incoming::Request { id, cmd, args } => (id, cmd, args),
        };
        let Ok(permit) = permits.clone().try_acquire_owned() else {
            let error = format!("too many requests in flight (limit {max_in_flight})");
            let _ = tx.send(response_line(id, Err(error.into()))).await;
            continue;
        };
        let backend = backend.clone();
        let tx = tx.clone();
        tokio::spawn(async move {
            let _permit = permit;
            // The command runs in a task of its own, so a panic inside it
            // becomes an error answer instead of a request that never answers.
            let worker = tokio::spawn(async move { backend.invoke(&cmd, args).await });
            let result = match worker.await {
                Ok(result) => result,
                Err(error) if error.is_panic() => Err("backend command panicked".to_string().into()),
                Err(_) => Err("backend command cancelled".to_string().into()),
            };
            let _ = tx.send(response_line(id, result)).await;
        });
    };

    // Shutdown: stop the session (wakes pending waits), give the running
    // requests a moment to answer, then flush what is queued.
    let deadline = tokio::time::Instant::now() + limits.shutdown_grace;
    let _ = tokio::time::timeout_at(deadline, backend.shutdown(limits.shutdown_grace)).await;
    let _ = tokio::time::timeout_at(deadline, permits.acquire_many(max_in_flight as u32)).await;
    drop(tx);
    let write_result = match tokio::time::timeout_at(deadline + Duration::from_secs(1), writer_task).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => Err(io::Error::other(error)),
        // A request that is still running holds a sender; its answer is lost.
        Err(_) => Ok(()),
    };
    read_result.and(write_result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};

    struct Harness {
        to_server: WriteHalf<DuplexStream>,
        from_server: BufReader<ReadHalf<DuplexStream>>,
        server: tokio::task::JoinHandle<io::Result<()>>,
        backend: Arc<Backend>,
        stop: Option<tokio::sync::oneshot::Sender<()>>,
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("diddy-protocol-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn start(tag: &str, limits: Limits) -> Harness {
        let backend = Arc::new(Backend::new(temp_dir(tag)));
        let (client, server) = tokio::io::duplex(64 * 1024);
        let (server_read, server_write) = tokio::io::split(server);
        let (client_read, client_write) = tokio::io::split(client);
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(serve_with(
            backend.clone(),
            BufReader::new(server_read),
            server_write,
            async move {
                let _ = stop_rx.await;
            },
            limits,
        ));
        Harness {
            to_server: client_write,
            from_server: BufReader::new(client_read),
            server: task,
            backend,
            stop: Some(stop_tx),
        }
    }

    impl Harness {
        async fn send(&mut self, raw: &str) {
            self.to_server.write_all(raw.as_bytes()).await.unwrap();
            self.to_server.flush().await.unwrap();
        }

        async fn recv(&mut self) -> Value {
            let mut line = String::new();
            let read = tokio::time::timeout(Duration::from_secs(10), self.from_server.read_line(&mut line))
                .await
                .expect("an answer within 10 s")
                .unwrap();
            assert!(read > 0, "the server closed stdout");
            assert!(line.ends_with('\n'), "every answer is one full line");
            serde_json::from_str(line.trim_end()).expect("answers are JSON")
        }
    }

    #[tokio::test]
    async fn framing_handles_several_lines_per_chunk_and_split_lines() {
        let mut h = start("framing", Limits::default());
        // Two requests in one write, a third split across two writes.
        h.send("{\"id\":1,\"cmd\":\"nope_a\"}\n{\"id\":\"two\",\"cmd\":\"nope_b\"}\n{\"id\":3,")
            .await;
        h.send("\"cmd\":\"nope_c\",\"args\":{}}\r\n\n   \n").await;
        let mut answers = [h.recv().await, h.recv().await, h.recv().await];
        answers.sort_by_key(|a| a["error"].as_str().unwrap().to_owned());
        assert_eq!(
            answers[0],
            json!({"id": 1, "ok": false, "error": "unknown command: nope_a"})
        );
        assert_eq!(
            answers[1],
            json!({"id": "two", "ok": false, "error": "unknown command: nope_b"})
        );
        assert_eq!(
            answers[2],
            json!({"id": 3, "ok": false, "error": "unknown command: nope_c"})
        );
    }

    #[tokio::test]
    async fn malformed_requests_are_answered_without_echoing_the_line() {
        let mut h = start("malformed", Limits::default());
        h.send("{not json hunter2\n").await;
        let answer = h.recv().await;
        assert_eq!(answer["id"], Value::Null);
        assert_eq!(answer["ok"], false);
        let error = answer["error"].as_str().unwrap();
        assert!(error.starts_with("malformed request"), "{error}");
        assert!(!error.contains("hunter2"));

        h.send("[1,2]\n").await;
        assert_eq!(h.recv().await["error"], "malformed request: expected a JSON object");
        h.send("{\"cmd\":\"backend_whoami\"}\n").await;
        assert_eq!(
            h.recv().await["error"],
            "malformed request: id must be a string or a number"
        );
        h.send("{\"id\":{},\"cmd\":\"backend_whoami\"}\n").await;
        assert_eq!(h.recv().await["id"], Value::Null);
        h.send("{\"id\":7}\n").await;
        assert_eq!(
            h.recv().await,
            json!({"id": 7, "ok": false, "error": "malformed request: cmd must be a string"})
        );
        // Still serving afterwards.
        h.send("{\"id\":8,\"cmd\":\"backend_whoami\"}\n").await;
        assert_eq!(
            h.recv().await,
            json!({"id": 8, "ok": false, "error": "backend not started"})
        );
    }

    #[test]
    fn response_lines_always_start_with_the_id() {
        let ok = response_line(json!(7), Ok(json!({ "zeta": 1, "alpha": 2 })));
        assert!(ok.starts_with("{\"id\":7,\"ok\":true,"), "{ok}");
        let err = response_line(json!("a-1"), Err("boom \"quoted\"".to_string().into()));
        assert!(err.starts_with("{\"id\":\"a-1\",\"ok\":false,"), "{err}");
        let parsed: Value = serde_json::from_str(&err).unwrap();
        assert_eq!(parsed["error"], "boom \"quoted\"");
        let null_id = response_line(Value::Null, Err("x".to_string().into()));
        assert!(null_id.starts_with("{\"id\":null,"), "{null_id}");
    }

    #[tokio::test]
    async fn oversized_lines_are_rejected_and_the_next_line_is_served() {
        let limits = Limits {
            max_line_bytes: 1024,
            ..Limits::default()
        };
        let mut h = start("oversized", limits);
        let huge = format!(
            "{{\"id\":1,\"cmd\":\"backend_whoami\",\"args\":{{\"pad\":\"{}\"}}}}\n",
            "x".repeat(10_000)
        );
        // Streamed in pieces, the way a pipe delivers it.
        for piece in huge.as_bytes().chunks(700) {
            h.send(std::str::from_utf8(piece).unwrap()).await;
        }
        h.send("{\"id\":2,\"cmd\":\"backend_whoami\"}\n").await;
        assert_eq!(
            h.recv().await,
            json!({"id": null, "ok": false, "error": "request line longer than 1024 bytes"})
        );
        assert_eq!(
            h.recv().await,
            json!({"id": 2, "ok": false, "error": "backend not started"})
        );
    }

    #[tokio::test]
    async fn the_default_limit_rejects_a_line_over_16_mib() {
        let mut h = start("oversized-default", Limits::default());
        let Harness {
            to_server, from_server, ..
        } = &mut h;
        let chunk = "x".repeat(1024 * 1024);
        let writer = async {
            for _ in 0..17 {
                to_server.write_all(chunk.as_bytes()).await.unwrap();
            }
            to_server
                .write_all(b"\n{\"id\":2,\"cmd\":\"backend_rooms\"}\n")
                .await
                .unwrap();
        };
        let mut first = String::new();
        let mut second = String::new();
        let reader = async {
            from_server.read_line(&mut first).await.unwrap();
            from_server.read_line(&mut second).await.unwrap();
        };
        tokio::time::timeout(Duration::from_secs(30), async { tokio::join!(writer, reader) })
            .await
            .unwrap();
        let first: Value = serde_json::from_str(&first).unwrap();
        assert_eq!(first["id"], Value::Null);
        assert_eq!(first["error"], "request line longer than 16777216 bytes");
        let second: Value = serde_json::from_str(&second).unwrap();
        assert_eq!(second, json!({"id": 2, "ok": false, "error": "backend not started"}));
    }

    #[tokio::test]
    async fn a_pending_wait_sync_does_not_block_other_commands() {
        let mut h = start("concurrent", Limits::default());
        let feed = backend::install_test_feed(h.backend.state());
        h.send("{\"id\":1,\"cmd\":\"backend_wait_sync\"}\n").await;
        h.send("{\"id\":2,\"cmd\":\"backend_whoami\"}\n").await;
        h.send("{\"id\":3,\"cmd\":\"backend_rooms\"}\n").await;
        // The fast commands answer while the long poll is still pending.
        let mut fast = [h.recv().await, h.recv().await];
        fast.sort_by_key(|a| a["id"].as_i64());
        assert_eq!(fast[0], json!({"id": 2, "ok": false, "error": "backend not started"}));
        assert_eq!(fast[1]["id"], 3);
        // Then a delta arrives and the long poll answers with it.
        feed.push(json!({"nextBatch": "s1", "invites": 0, "rooms": []}));
        assert_eq!(
            h.recv().await,
            json!({"id": 1, "ok": true, "value": {"nextBatch": "s1", "invites": 0, "rooms": []}})
        );
    }

    #[tokio::test]
    async fn requests_beyond_the_in_flight_limit_are_rejected() {
        let limits = Limits {
            max_in_flight: 1,
            ..Limits::default()
        };
        let mut h = start("in-flight", limits);
        let feed = backend::install_test_feed(h.backend.state());
        h.send("{\"id\":1,\"cmd\":\"backend_wait_sync\"}\n").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        h.send("{\"id\":2,\"cmd\":\"backend_whoami\"}\n").await;
        assert_eq!(
            h.recv().await,
            json!({"id": 2, "ok": false, "error": "too many requests in flight (limit 1)"})
        );
        feed.push(json!({"nextBatch": "s1"}));
        assert_eq!(h.recv().await["id"], 1);
        // The slot is free again.
        h.send("{\"id\":3,\"cmd\":\"backend_whoami\"}\n").await;
        assert_eq!(h.recv().await["id"], 3);
    }

    #[tokio::test]
    async fn eof_stops_the_session_answers_pending_waits_and_ends_cleanly() {
        let mut h = start("eof", Limits::default());
        let _feed = backend::install_test_feed(h.backend.state());
        h.send("{\"id\":\"w\",\"cmd\":\"backend_wait_sync\"}\n").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        h.to_server.shutdown().await.unwrap();
        assert_eq!(
            h.recv().await,
            json!({"id": "w", "ok": true, "value": {"stopped": true}})
        );
        let result = tokio::time::timeout(Duration::from_secs(10), &mut h.server)
            .await
            .unwrap()
            .unwrap();
        assert!(result.is_ok());
        // Nothing more on stdout: it is closed.
        let mut rest = String::new();
        assert_eq!(h.from_server.read_line(&mut rest).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn a_shutdown_signal_ends_the_loop_like_eof() {
        let mut h = start("signal", Limits::default());
        let _feed = backend::install_test_feed(h.backend.state());
        h.send("{\"id\":1,\"cmd\":\"backend_wait_sync\"}\n").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = h.stop.take().unwrap().send(());
        assert_eq!(h.recv().await, json!({"id": 1, "ok": true, "value": {"stopped": true}}));
        let result = tokio::time::timeout(Duration::from_secs(10), &mut h.server)
            .await
            .unwrap()
            .unwrap();
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn args_use_the_camel_case_keys_of_the_page() {
        let backend = Backend::new(temp_dir("args"));
        // `deviceName`, not `device_name` — what Tauri's invoke mapping sent.
        let error = backend
            .invoke(
                "backend_login",
                json!({"homeserver": "http://127.0.0.1:1", "user": "a", "password": "p", "device_name": "d"}),
            )
            .await
            .unwrap_err().to_string();
        assert!(error.contains("Invalid backend arguments"), "{error}");
        let error = backend
            .invoke("backend_room_messages", json!({"room_id": "!a:b"}))
            .await
            .unwrap_err().to_string();
        assert!(error.contains("missing field `roomId`"), "{error}");
        // No arguments at all (`null`) is the same as `{}`.
        let error = backend.invoke("backend_join", Value::Null).await.unwrap_err().to_string();
        assert!(error.contains("missing field `room`"), "{error}");
        // The restore checks run before anything else: a bare localpart is refused.
        let error = backend
            .invoke(
                "backend_restore",
                json!({"homeserver": "https://hs.example", "user": "alice"}),
            )
            .await
            .unwrap_err().to_string();
        assert!(error.contains("full user id"), "{error}");
        // `limit` is optional.
        let error = backend
            .invoke("backend_room_messages", json!({"roomId": "!a:b"}))
            .await
            .unwrap_err().to_string();
        assert_eq!(error, "backend not started");
    }

    #[tokio::test]
    async fn login_arg_errors_never_quote_the_password() {
        let backend = Backend::new(temp_dir("redact"));
        let error = backend
            .invoke(
                "backend_login",
                json!({"homeserver": "h", "user": "u", "password": 987654321, "deviceName": "d"}),
            )
            .await
            .unwrap_err().to_string();
        assert!(error.contains("Invalid backend arguments"), "{error}");
        assert!(!error.contains("987654321"));
    }

    #[tokio::test]
    async fn a_wrong_password_answers_an_error_and_creates_no_store() {
        // Nothing listens on port 1: the login request fails before any store exists.
        let dir = temp_dir("login-fail");
        let backend = Backend::new(dir.clone());
        let error = backend
            .invoke(
                "backend_login",
                json!({"homeserver": "http://127.0.0.1:1", "user": "@a:b", "password": "secret-pw", "deviceName": "d"}),
            )
            .await
            .unwrap_err().to_string();
        assert!(!error.contains("secret-pw"), "{error}");
        assert!(!dir.join("backend").exists());
    }

    #[tokio::test]
    async fn info_announces_the_contract_without_a_session() {
        let backend = Backend::new(temp_dir("info"));
        let info = backend.invoke("backend_info", Value::Null).await.unwrap();
        assert_eq!(info["kind"], "rust");
        assert_eq!(info["protocol"], PROTOCOL_VERSION);
        assert_eq!(info["active"], false);
        assert_eq!(info["session"], 0);
        let commands: Vec<&str> = info["commands"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
        assert_eq!(commands, COMMANDS.to_vec());
    }

    #[tokio::test]
    async fn a_request_for_a_replaced_session_is_refused() {
        let backend = Backend::new(temp_dir("stale"));
        // A logout (even without a client) ends session 0; 1 is now running.
        backend.invoke("backend_logout", json!({"session": 0})).await.unwrap();
        let info = backend.invoke("backend_info", json!({})).await.unwrap();
        assert_eq!(info["session"], 1);
        let feed = crate::backend::install_test_feed(backend.state());
        feed.push(json!({"rooms": []}));
        // Late calls made for session 0 never reach session 1.
        for cmd in ["backend_wait_sync", "backend_whoami", "backend_rooms", "backend_logout"] {
            let error = backend.invoke(cmd, json!({"session": 0, "roomId": "!r:x"})).await.unwrap_err().to_string();
            assert!(error.starts_with("stale session"), "{cmd}: {error}");
        }
        // The current session still gets its delta, which the stale wait did not take.
        let delta = backend.invoke("backend_wait_sync", json!({"session": 1})).await.unwrap();
        assert_eq!(delta, json!({"rooms": []}));
        let error = backend.invoke("backend_rooms", json!({"session": "1"})).await.unwrap_err().to_string();
        assert!(error.contains("session must be a session number"), "{error}");
    }

    #[test]
    fn the_command_list_matches_the_dispatch() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let backend = Backend::new(temp_dir("commands"));
        for cmd in COMMANDS {
            if cmd == "backend_wait_sync" || cmd == "backend_logout" || cmd == "backend_info" {
                continue;
            }
            let error = runtime.block_on(backend.invoke(cmd, json!({}))).unwrap_err().to_string();
            assert!(!error.starts_with("unknown command"), "{cmd} is not dispatched");
        }
        assert_eq!(
            runtime
                .block_on(backend.invoke("backend_wait_sync", json!({})))
                .unwrap_err().to_string(),
            "backend not started"
        );
        // Logout without a session is a no-op, like on Tauri.
        assert_eq!(
            runtime.block_on(backend.invoke("backend_logout", json!({}))).unwrap(),
            Value::Null
        );
    }
}
