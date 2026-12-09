//! Rust backend on top of matrix-rust-sdk: the replacement for the network,
//! state and crypto layer of matrix-js-sdk (stage 1 of the backend migration,
//! see docs/rust-backend.md). The UI keeps its own client facade; this module
//! is the transport underneath it: login and session restore, a sync loop that
//! queues room deltas for the frontend (`backend_wait_sync`), and commands for
//! the room list, message history, sending, joining and leaving.
//!
//! This crate has no shell dependency: the `diddy-backend` sidecar binary
//! (`src/main.rs`, protocol in `src/protocol.rs`) serves these commands over
//! stdin/stdout to the Electron shell (`electron/lib/rustBackend.cjs`), which
//! answers the page's `invoke` calls with them. Deltas travel through a queue
//! instead of events, so the frontend contract is a plain `invoke` call on
//! every shell. Until the frontend facade lands, these commands are the
//! integration test bed: `backend_login` + `backend_rooms` +
//! `backend_send_message` + `backend_room_messages` exercise the same paths
//! the UI will use.
//!
//! A `backend_wait_sync` call answers with exactly one of:
//! - a sync delta (`nextBatch`, `invites`, `rooms`, or `error` for a failed
//!   sync the loop recovers from),
//! - `{ "idle": true }` when nothing arrived within the 60 s ceiling (the
//!   frontend simply calls again),
//! - `{ "stopped": true }` (plus `error` on an unrecoverable auth failure)
//!   when the backend logged out, the session was replaced or the token died
//!   server-side — the frontend wait loop then ends.
//!
//! Sessions live in one store directory per homeserver **and** user
//! (`<data dir>/backend/<slug>-<hash>`, the sidecar's `--data-dir`), keyed by a collision-free hash of
//! the *normalised* homeserver URL and the *canonical* full user id
//! (`@local:server`) the *server* returned — never by the name typed at
//! login, and never by a lossy slug alone (`@alice-bob:hs` and
//! `@alice_bob:hs` are different accounts and used to collide;
//! [`store_dir_name`]). A successful login replaces that user's whole
//! directory — but only once its `session.json` says it is that user's: the
//! new device gets a new encrypted crypto store, so the old one cannot be
//! reused (see [`backend_login`]). Login, restore and logout are serialised
//! by one lifecycle lock ([`BackendState::lifecycle`]), so no two of them
//! ever touch the stores at the same time. The access token, the refresh
//! token and the sqlite store passphrase never sit in a plaintext file next
//! to the store: on macOS they go into the Keychain (the `keyring` crate,
//! `apple-native` feature); on every other target they fall back to a
//! `secrets.json` file with mode 0600 (docs/rust-backend.md).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use matrix_sdk::{
    authentication::matrix::MatrixSession,
    config::{RequestConfig, SyncSettings},
    deserialized_responses::TimelineEvent,
    room::MessagesOptions,
    ruma::{
        api::client::{
            error::ErrorKind,
            filter::FilterDefinition,
            session::login::v3::{LoginInfo, Password, Token},
            sync::sync_events::v3::Filter as SyncFilter,
            uiaa::UserIdentifier,
        },
        assign,
        events::room::{message::RoomMessageEventContent, name::RoomNameEventContent, topic::RoomTopicEventContent},
        RoomOrAliasId,
    },
    Client, ClientBuildError, EncryptionState, SessionMeta, SessionTokens,
};
use rand::{rngs::OsRng, TryRngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::command_error::{is_auth_error, ApiFailure, CommandError};
use crate::diag;

/// One per backend process: the client, the running sync task and its delta feed.
#[derive(Default)]
pub struct BackendState {
    inner: Mutex<BackendInner>,
    /// The lifecycle lock: login, restore and logout hold it for their whole
    /// operation, so no two of them interleave store deletion/creation and
    /// client build (see [`run_login`], [`run_restore`], [`run_logout`]).
    /// Data commands (rooms, messages, send, …) do *not* take it — they only
    /// read the cheap `inner` snapshot.
    lifecycle: tokio::sync::Mutex<()>,
    /// Open media transfers (#298); emptied whenever the session changes.
    media: crate::media::MediaTransfers,
    /// A room notification mode can change two server-side rules.
    pub(crate) room_notification_rules: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct BackendInner {
    /// Counts session changes: every [`stop_running`] (login, restore, logout,
    /// shutdown) moves it on, so an answer or a request made for an earlier
    /// session can be told apart from the running one (`session` argument,
    /// [`with_expected_session`]).
    generation: u64,
    client: Option<Client>,
    sync_task: Option<tokio::task::JoinHandle<()>>,
    sync_feed: Option<Arc<SyncFeed>>,
    /// The store directory of the running session; logout deletes it.
    store_dir: Option<PathBuf>,
    cross_signing_session: Option<String>,
}

/// Carries sync deltas from the sync loop to the frontend. Deltas queue up
/// (at most 32). Overflow signals that the frontend needs a new snapshot.
#[derive(Default)]
pub(crate) struct SyncFeed {
    queue: Mutex<SyncQueue>,
    notify: tokio::sync::Notify,
    /// Set when the feed will never produce another delta: the sync loop ended
    /// (logout, replaced session or a dead token) or `stop_running` replaced
    /// it. Waiters return `{"stopped": true}` instead of hanging on a feed
    /// that is done.
    stopped: AtomicBool,
    /// The presence the sync loop announces with every request
    /// (`backend_set_presence`, user_presence.rs); online until the page says otherwise.
    presence: Mutex<crate::user_presence::Presence>,
    /// Hand-over of verification requests to the session's tracker task (verification.rs).
    pub(crate) verification: crate::verification::Tracking,
}

#[derive(Default)]
struct SyncQueue {
    deltas: VecDeque<serde_json::Value>,
    gap: bool,
}

impl SyncFeed {
    pub(crate) fn push(&self, delta: serde_json::Value) {
        {
            let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            if queue.deltas.len() >= 32 {
                queue.deltas.pop_front();
                queue.gap = true;
            }
            queue.deltas.push_back(delta);
        }
        self.notify.notify_one();
    }

    /// Marks the feed as done and wakes every waiter. `notify_waiters` wakes
    /// the calls registered right now; `notify_one` stores a permit for a call
    /// that is between the queue check and `notified()` in `wait_sync`, so no
    /// stop is ever missed.
    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
        self.notify.notify_one();
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    fn presence(&self) -> crate::user_presence::Presence {
        *self.presence.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The sync feed of the running session (also where verification trackers queue their deltas).
pub(crate) fn feed_of(state: &BackendState) -> Result<Arc<SyncFeed>, String> {
    let inner = inner_of(state)?;
    check_expected_session(&inner)?;
    inner.sync_feed.clone().ok_or_else(|| "backend not started".to_string())
}

/// Makes the running sync loop announce `presence` from its next request on.
pub(crate) fn set_sync_presence(state: &BackendState, presence: crate::user_presence::Presence) -> Result<(), String> {
    let inner = inner_of(state)?;
    check_expected_session(&inner)?;
    let feed = inner.sync_feed.as_ref().ok_or_else(|| "backend not started".to_string())?;
    *feed.presence.lock().unwrap_or_else(|e| e.into_inner()) = presence;
    Ok(())
}

/// What the frontend needs to know about the current session. `session` is
/// the session generation: pass it back as the `session` argument of later
/// commands so they cannot act on a session that replaced this one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    user_id: String,
    device_id: String,
    homeserver: String,
    session: u64,
}

tokio::task_local! {
    /// The session generation the running request was made for, when it named
    /// one (see [`with_expected_session`]).
    static EXPECTED_SESSION: u64;
}

/// Runs one request bound to the session generation `expected`: every read of
/// the running client or feed inside it ([`client_of`], [`backend_wait_sync`],
/// a logout) fails with `stale session` once another login, restore or logout
/// has replaced that session. Without `expected` the request uses whichever
/// session is running (the stage-1 behaviour).
pub async fn with_expected_session<F: std::future::Future>(expected: Option<u64>, request: F) -> F::Output {
    match expected {
        Some(generation) => EXPECTED_SESSION.scope(generation, request).await,
        None => request.await,
    }
}

fn check_expected_session(inner: &BackendInner) -> Result<(), String> {
    match EXPECTED_SESSION.try_with(|expected| *expected) {
        Ok(expected) if expected != inner.generation => Err(format!(
            "stale session: request for session {expected}, running session {}",
            inner.generation
        )),
        _ => Ok(()),
    }
}

/// The generation of the running session and whether a client is running.
pub fn session_state(state: &BackendState) -> Result<(u64, bool), String> {
    let inner = inner_of(state)?;
    Ok((inner.generation, inner.client.is_some()))
}

/// Joined-room summary for the frontend room list. The fields after
/// `encrypted` came with the native room list (#297).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSummary {
    room_id: String,
    name: Option<String>,
    topic: Option<String>,
    encrypted: bool,
    display_name: Option<String>,
    avatar_url: Option<String>,
    canonical_alias: Option<String>,
    is_direct: bool,
    is_space: bool,
    joined_members: u64,
    notifications: u64,
    highlights: u64,
}

/// A pending invite for the room list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteSummary {
    room_id: String,
    display_name: Option<String>,
    avatar_url: Option<String>,
    is_direct: bool,
    inviter: Option<String>,
}

/// What a message points at (`m.relates_to`): an edit (`m.replace`), a
/// reaction (`m.annotation`, with `key`), a thread (`m.thread`) or a reply
/// (`inReplyTo`). Kept as plain strings so no SDK type leaks into the contract.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RelationSummary {
    rel_type: Option<String>,
    event_id: Option<String>,
    key: Option<String>,
    in_reply_to: Option<String>,
    /// `m.relates_to.is_falling_back`: a thread message's `m.in_reply_to` only
    /// keeps old clients working, it is no real reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    is_falling_back: Option<bool>,
}

/// The server's bundled aggregation of a thread root (`unsigned.m.relations.m.thread`):
/// how many replies the thread has, who answered last and when, and whether we took part.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    count: u64,
    participated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    latest_sender: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    latest_ts: Option<u64>,
}

/// One page of history: messages oldest first, and the token for the page
/// before them (`None` at the start of the room).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    messages: Vec<MessageSummary>,
    prev_batch: Option<String>,
}

/// One timeline event, reduced to what the UI can display directly.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSummary {
    event_id: String,
    sender: String,
    event_type: String,
    msgtype: Option<String>,
    body: Option<String>,
    timestamp_ms: Option<u64>,
    utd: bool,
    // Since #297: rich text, relations, redaction, state key and the sender's transaction id
    // (`unsigned.transaction_id`, only on our own events: the local echo's key).
    #[serde(skip_serializing_if = "Option::is_none")]
    formatted_body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relation: Option<RelationSummary>,
    redacted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    state_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    txn_id: Option<String>,
    /// For an attachment (image, file, video, audio): its `url` or encrypted
    /// `file`, `info` and `filename` as sent, the source for `backend_media_download` (#298).
    #[serde(skip_serializing_if = "Option::is_none")]
    media: Option<serde_json::Value>,
    /// Present on a thread root: the server's reply count and last reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    thread: Option<ThreadSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    new_content: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    redacts: Option<String>,
}

/// The persisted session metadata. The access token, the refresh token and
/// the store passphrase are *not* here — see [`SessionSecrets`].
#[derive(Deserialize, Serialize)]
struct StoredSession {
    homeserver: String,
    user_id: String,
    device_id: String,
}

/// The secrets of a session. On macOS they live in the Keychain (the
/// `keyring` crate, `apple-native`); on every other target they fall back to
/// a `secrets.json` file with mode 0600 next to the store (docs/rust-backend.md).
/// Either way they never end up in `session.json` or in the plaintext parts
/// of the store.
#[derive(Deserialize, Serialize, PartialEq, Debug)]
struct SessionSecrets {
    access_token: String,
    refresh_token: Option<String>,
    /// Encrypts the sqlite store; generated fresh per session.
    store_passphrase: String,
}

/// Keychain service holding the backend secrets (macOS only).
#[cfg(target_os = "macos")]
const KEYRING_SERVICE: &str = "diddy-backend";

/// Reads and writes the session secrets: Keychain on macOS, a mode-0600 file
/// everywhere else. If the Keychain is unavailable (locked, headless), macOS
/// falls back to the file as well and logs it, so a broken Keychain degrades
/// storage but never blocks a session.
struct SecretStore {
    dir: PathBuf,
}

impl SecretStore {
    fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    #[cfg(any(test, target_os = "macos"))]
    fn save(&self, secrets: &SessionSecrets) -> Result<(), String> {
        self.save_with_file_dir(&self.dir, secrets)
    }

    /// Saves secrets using `self.dir`'s final name for macOS Keychain, writing any fallback
    /// `secrets.json` inside `file_dir` (which may be a staging directory before rename).
    fn save_with_file_dir(&self, file_dir: &Path, secrets: &SessionSecrets) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let name = self.dir_name();
            let json = serde_json::to_string(secrets).map_err(|e| e.to_string())?;
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &name) {
                match entry.set_password(&json) {
                    Ok(()) => return Ok(()),
                    Err(e) => diag::diag_log(format!("backend: keychain write failed, using file: {e}")),
                }
            }
        }
        Self::save_to_file_in(file_dir, secrets)
    }

    fn replace_secrets(&self, secrets: &SessionSecrets) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &self.dir_name()) {
            if entry.get_password().is_ok() {
                // A fallback would be shadowed by the old Keychain entry on restore.
                let json = serde_json::to_string(secrets).map_err(|e| e.to_string())?;
                return entry.set_password(&json).map_err(|e| e.to_string());
            }
        }
        self.save_with_file_dir(&self.dir, secrets)
    }

    fn load(&self) -> Option<SessionSecrets> {
        #[cfg(target_os = "macos")]
        {
            let name = self.dir_name();
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &name) {
                if let Ok(json) = entry.get_password() {
                    if let Some(secrets) = parse_secrets(&json) {
                        return Some(secrets);
                    }
                }
            }
        }
        self.load_from_file()
    }

    fn delete(&self) {
        #[cfg(target_os = "macos")]
        {
            let name = self.dir_name();
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &name) {
                let _ = entry.delete_credential();
            }
        }
        let _ = std::fs::remove_file(self.dir.join(SECRETS_FILE));
    }

    #[cfg(target_os = "macos")]
    fn dir_name(&self) -> String {
        self.dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    fn save_to_file_in(dir: &Path, secrets: &SessionSecrets) -> Result<(), String> {
        use std::io::Write;
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT_TMP: AtomicU64 = AtomicU64::new(0);

        let json = serde_json::to_string_pretty(secrets).map_err(|e| e.to_string())?;
        let path = dir.join(SECRETS_FILE);
        let tmp_name = format!(
            ".{SECRETS_FILE}.tmp-{}-{}",
            std::process::id(),
            NEXT_TMP.fetch_add(1, Ordering::Relaxed)
        );
        let tmp_path = dir.join(tmp_name);
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        // Create directly with mode 0600 so secrets are never transiently readable via umask.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let write_result = (|| -> std::io::Result<()> {
            let mut file = opts.open(&tmp_path)?;
            file.write_all(json.as_bytes())?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&tmp_path, &path)?;
            Ok(())
        })();
        if let Err(e) = write_result {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("write secrets: {e}"));
        }
        Ok(())
    }

    fn load_from_file(&self) -> Option<SessionSecrets> {
        parse_secrets(&std::fs::read_to_string(self.dir.join(SECRETS_FILE)).ok()?)
    }
}

/// The file the secrets fall back to (non-macOS, or a broken Keychain).
const SECRETS_FILE: &str = "secrets.json";

fn parse_secrets(json: &str) -> Option<SessionSecrets> {
    serde_json::from_str(json).ok()
}

/// Sanitises a string for use as one component of a directory name. Only used
/// for the human-readable *prefix* of a store directory name — uniqueness is
/// guaranteed by [`store_key_hash`], not by the slug.
fn slug(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

/// The canonical form of a homeserver URL: lowercased scheme and host, an
/// explicit port only when it is not the scheme default, and no path, query,
/// fragment or trailing slash. `matrix.org`, `https://matrix.org` and
/// `https://Matrix.ORG:443/` all normalise to `https://matrix.org`; a bare
/// hostname means `https`, the Matrix default. Store directories and Keychain
/// entries are keyed by it, so the same server typed differently never splits
/// one account into two stores.
fn normalize_homeserver(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).map_err(|e| format!("invalid homeserver URL {raw:?}: {e}"))?;
    let scheme = parsed.scheme().to_lowercase();
    let host = parsed
        .host_str()
        .filter(|host| !host.is_empty())
        .map(|host| host.to_lowercase())
        .ok_or_else(|| format!("invalid homeserver URL {raw:?}: no host"))?;
    // `Url::port` is the *explicit* port and already drops the scheme default
    // (parsing `https://host:443` gives None), so this keeps exactly the
    // explicit non-default ports and drops everything else.
    match parsed.port() {
        Some(port) => Ok(format!("{scheme}://{host}:{port}")),
        None => Ok(format!("{scheme}://{host}")),
    }
}

/// The canonical full user id: `@localpart:server` with the localpart kept
/// verbatim (Matrix localparts are case-sensitive — `@Alice:hs` and
/// `@alice:hs` are *different* accounts) and the server name lowercased
/// (server names are case-insensitive). A bare localpart (`alice`) is *not*
/// canonical — it does not say which server the account lives on — so
/// [`canonical_user_id`] rejects it and [`run_restore`] demands a full id.
fn canonical_user_id(user: &str) -> Result<String, String> {
    let user = user.trim();
    let user = user.strip_prefix('@').unwrap_or(user);
    let (localpart, server) = user
        .split_once(':')
        .ok_or_else(|| format!("expected a full user id (@local:server), got {user:?}"))?;
    if localpart.is_empty() || server.is_empty() {
        return Err(format!("expected a full user id (@local:server), got {user:?}"));
    }
    Ok(format!("@{localpart}:{}", server.to_lowercase()))
}

/// The collision-free half of a store directory name: lowercase hex SHA-256
/// (first 16 bytes) over `"<normalised homeserver>\n<canonical user id>"`.
/// The slug prefix of a directory name is lossy — `@alice-bob:hs` and
/// `@alice_bob:hs` both slugged to `alice_bob`, and `@Alice:hs` and
/// `@alice:hs` too — so two accounts shared one directory *and* one Keychain
/// entry, and a login of one deleted the other's store and E2EE keys. The
/// hash input differs for every distinct (homeserver, user id) pair.
fn store_key_hash(homeserver: &str, user: &str) -> String {
    let digest = Sha256::digest(format!("{homeserver}\n{user}").as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).take(16).collect()
}

/// The store directory name of one session: a short human-readable slug of
/// the homeserver and the canonical user id (debugging only — slugs may
/// collide) plus the [`store_key_hash`] that guarantees uniqueness. Callers
/// pass the *normalised* homeserver and the *canonical* user id
/// ([`store_dir_at`] does that); the Keychain entry is keyed by this name too
/// ([`SecretStore::dir_name`]), so it is collision-free as well.
fn store_dir_name(homeserver: &str, user: &str) -> String {
    format!(
        "{}-{}-{}",
        slug(homeserver),
        slug(user.trim_start_matches('@')),
        store_key_hash(homeserver, user)
    )
}

/// The store directory of a session under `base` — the app data dir in the
/// real app, a temp dir in tests. Keyed by the normalised homeserver URL and
/// the canonical full user id (see [`store_dir_name`]). It is *not* created
/// here: a login only learns the canonical user id after the server answered,
/// and creating the directory before that is what left encrypted stores
/// behind whose passphrase was never saved (see [`run_login`]).
fn store_dir_at(base: &Path, homeserver: &str, user: &str) -> Result<PathBuf, String> {
    let homeserver = normalize_homeserver(homeserver)?;
    let user = canonical_user_id(user)?;
    Ok(base.join("backend").join(store_dir_name(&homeserver, &user)))
}

fn session_path(dir: &Path) -> PathBuf {
    dir.join("session.json")
}

fn write_session(dir: &Path, session: &StoredSession) -> Result<(), String> {
    let json = serde_json::to_string_pretty(session).map_err(|e| e.to_string())?;
    std::fs::write(session_path(dir), json).map_err(|e| format!("write session: {e}"))
}

fn read_session(dir: &Path) -> Option<StoredSession> {
    serde_json::from_str(&std::fs::read_to_string(session_path(dir)).ok()?).ok()
}

/// A fresh random store passphrase (hex) for one session, so the sqlite store
/// is encrypted at rest and the passphrase is not derived from anything
/// readable on disk.
fn new_store_passphrase() -> String {
    let mut bytes = [0u8; 32];
    // rand 0.9: OsRng only implements TryRngCore (fallible); getrandom fails
    // only when the OS has no randomness source at all.
    OsRng.try_fill_bytes(&mut bytes).expect("OS randomness unavailable");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The app version the user agent names; the sidecar sets it from
/// `--app-version` (the shell's version), so this crate carries no version of
/// its own that would have to be bumped with every release.
static APP_VERSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Sets the app version for the user agent. Only the first call counts.
pub fn set_app_version(version: &str) {
    let _ = APP_VERSION.set(version.to_owned());
}

/// The user agent every backend client sends: `Diddy/<version> (rust-backend)`.
fn user_agent() -> String {
    format!(
        "Diddy/{} (rust-backend)",
        APP_VERSION.get().map_or("dev", String::as_str)
    )
}

fn client_builder(homeserver: &str) -> matrix_sdk::ClientBuilder {
    Client::builder().homeserver_url(homeserver).user_agent(user_agent())
}

/// Builds a client on the persistent sqlite store in `dir`, encrypted with
/// the session's passphrase. Only used once a session exists — a login does
/// not know its directory yet, so it logs in through [`build_login_client`]
/// and only then builds this client.
async fn build_client(homeserver: &str, dir: &Path, passphrase: &str) -> Result<Client, ClientBuildError> {
    client_builder(homeserver)
        .sqlite_store(dir.join("diddy-sdk.db"), Some(passphrase))
        // A message whose key this device lacks asks the key backup for that one key, so history
        // becomes readable after `backend_recover` without downloading the whole backup at once.
        .with_encryption_settings(matrix_sdk::encryption::EncryptionSettings {
            backup_download_strategy: matrix_sdk::encryption::BackupDownloadStrategy::AfterDecryptionFailure,
            ..Default::default()
        })
        // Renews an expired access token with the refresh token, when the server issued one;
        // `save_refreshed_tokens` stores the new pair.
        .handle_refresh_tokens()
        .build()
        .await
}

/// Builds a client for one thing only: sending the password login request. It
/// has **no** sqlite store, so the login itself has no side effects on disk
/// and no crypto state:
///
/// * `ClientBuilder` defaults to `StoreConfig::new(...)`, whose state, crypto,
///   event-cache and media stores are all in-memory
///   (`matrix-sdk-base-0.16.1/src/store/mod.rs`, `StoreConfig::new`), so
///   nothing is created under the session directory. In particular no `cipher`
///   row is written: that row is what ties a store to the passphrase which
///   encrypted it (`matrix-sdk-sqlite-0.16.1/src/utils.rs`,
///   `get_or_create_store_cipher`) — the row a wrong password used to orphan.
/// * `Client::send` only performs the HTTP call: `send_inner` takes the access
///   token from the in-memory auth context and sends
///   (`matrix-sdk-0.16.1/src/client/mod.rs`, `send_inner`).
/// * It never calls `activate`, so no `OlmMachine` exists: `BaseClient::new`
///   leaves the field as `Arc<RwLock<Option<OlmMachine>>>::default()`, i.e.
///   `None`, and only `activate` → `regenerate_olm` fills it
///   (`matrix-sdk-base-0.16.1/src/client.rs`).
/// * No session is attached and nothing is uploaded: the device keys, the
///   cross-signing bootstrap, the key backup and the recovery setup all hang
///   off `Encryption::spawn_initialization_task`, reachable only from
///   `MatrixAuth::set_session` — i.e. from `receive_login_response` (what
///   `login_username(..).send()` does *after* `client.send`) or from
///   `restore_session` (`matrix-sdk-0.16.1/src/encryption/mod.rs`,
///   `matrix-sdk-0.16.1/src/authentication/matrix/mod.rs`).
///
/// The trade-off is that the response is not applied by the SDK: the caller
/// builds the persistent client and restores the session there
/// ([`create_session_store`]).
async fn build_login_client(homeserver: &str) -> Result<Client, String> {
    client_builder(homeserver)
        .build()
        .await
        .map_err(|e| format!("backend client build: {e}"))
}

/// True only when the sqlite store on disk cannot be decrypted with the
/// passphrase saved for it (`OpenStoreError::InitCipher`): then the store is
/// useless and `backend_restore` deletes it. Every other failure — a full
/// disk, a locked database, a pool or migration error, a network error during
/// discovery, an unparsable URL — may be transient, and deleting the store
/// would throw away the device's E2EE keys, so the session is kept.
fn store_is_unusable(error: &ClientBuildError) -> bool {
    matches!(
        error,
        ClientBuildError::SqliteStore(matrix_sdk_sqlite::OpenStoreError::InitCipher(_))
    )
}

pub(crate) fn client_of(state: &BackendState) -> Result<Client, String> {
    let inner = inner_of(state)?;
    check_expected_session(&inner)?;
    inner.client.clone().ok_or_else(|| "backend not started".to_string())
}

fn inner_of(state: &BackendState) -> Result<std::sync::MutexGuard<'_, BackendInner>, String> {
    state.inner.lock().map_err(|_| "backend state poisoned".to_string())
}

/// Stops the session that is currently running: aborts its sync task, marks
/// its feed stopped (pending `backend_wait_sync` callers return
/// `{"stopped": true}` instead of hanging on a feed that will never produce
/// another delta) and drops the client, so login and restore can build a new
/// client without two of them sharing one sqlite store at the same time.
/// Returns the dropped client and the store directory in use, which callers
/// delete once the client is gone: logout always does, and a login does when
/// the new session is for the same user (its device is replaced). A restore
/// keeps it — the same user's data survives an app restart.
///
/// `abort()` alone does not stop the task *now*: cancellation lands at the
/// task's next await point, and until then the sync loop may still touch the
/// sqlite store. Awaiting the JoinHandle stops that loop before the caller
/// reopens or removes the store. SDK background tasks can release their
/// connections after the loop and the caller's client have been dropped.
/// The std-mutex guard is held only for taking the fields out — never across
/// the `.await` below.
async fn stop_running(state: &BackendState) -> Result<(Option<Client>, Option<PathBuf>), String> {
    let (task, feed, client, dir) = {
        let mut inner = inner_of(state)?;
        inner.generation += 1;
        // Bytes fetched or staged for the old session never reach the next one.
        state.media.clear();
        inner.cross_signing_session = None;
        (
            inner.sync_task.take(),
            inner.sync_feed.take(),
            inner.client.take(),
            inner.store_dir.take(),
        )
    };
    if let Some(feed) = &feed {
        feed.stop();
    }
    if let Some(task) = task {
        task.abort();
        // The task was cancelled, so this resolves with a `JoinError` we
        // ignore — waiting for it is the point, not the result.
        let _ = task.await;
    }
    Ok((client, dir))
}

/// Long-polling sync loop: queues one delta per sync response for the
/// frontend. Transient errors back off exponentially (5 s doubling up to
/// 60 s) and are queued as `{ error }` deltas; the loop keeps running so a
/// hiccup does not kill the session. Errors that mean the token is dead
/// server-side end the loop with a terminal `{ stopped: true, error }` delta
/// instead of retrying forever, and the loop ends as soon as its feed is
/// stopped (logout or a replaced session).
#[cfg(test)]
fn start_sync(client: Client, feed: Arc<SyncFeed>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(sync_loop(client, feed))
}

/// The tasks of a running session: the sync loop of [`start_sync`] plus the
/// watcher that writes refreshed tokens back to the session's secrets
/// ([`save_refreshed_tokens`]). Both end together, so `stop_running` stops them
/// with one abort.
fn start_session_tasks(
    client: Client,
    feed: Arc<SyncFeed>,
    dir: PathBuf,
    media: crate::media::MediaTransfers,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Keep reclaiming transfers even if a terminal sync error ends the feed.
        tokio::join!(media.reap_idle(), async {
            tokio::select! {
                _ = sync_loop(client.clone(), feed.clone()) => {}
                _ = save_refreshed_tokens(client.clone(), dir) => {}
                _ = watch_room_keys(client.clone(), feed.clone()) => {}
                _ = crate::verification::watch(client, feed) => {}
            }
        });
    })
}

/// Keeps the stored secrets in step with the client's tokens: a server that
/// hands out refresh tokens renews the access token from time to time
/// (`handle_refresh_tokens`), and the next start must restore with the new
/// pair, not the expired one. The store passphrase is kept as it is.
async fn save_refreshed_tokens(client: Client, dir: PathBuf) {
    let mut changes = client.subscribe_to_session_changes();
    loop {
        match changes.recv().await {
            Ok(matrix_sdk::SessionChange::TokensRefreshed) => {
                let Some(tokens) = client.session_tokens() else { continue };
                let store = SecretStore::new(dir.clone());
                let Some(mut secrets) = store.load() else {
                    diag::diag_log("backend: refreshed tokens, but the session secrets are gone".to_string());
                    continue;
                };
                secrets.access_token = tokens.access_token;
                secrets.refresh_token = tokens.refresh_token;
                if let Err(error) = store.save_with_file_dir(&dir, &secrets) {
                    diag::diag_log(format!("backend: could not save refreshed tokens: {error}"));
                }
            }
            Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                // The client is gone; park so `select!` keeps the sync loop as the deciding task.
                std::future::pending::<()>().await;
            }
        }
    }
}

/// Tells the page which rooms got new room keys (`{ "roomKeys": [roomId…] }`):
/// messages there that were undecryptable (`utd`) may be readable now — a key
/// that arrived late, from another device or from the backup — so the page
/// reloads them. Never ends on its own while the client lives.
async fn watch_room_keys(client: Client, feed: Arc<SyncFeed>) {
    use futures_util::StreamExt;
    // The OlmMachine exists once the session is restored; until then there is no stream.
    let stream = loop {
        if let Some(stream) = client.encryption().room_keys_received_stream().await {
            break stream;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    };
    let mut stream = std::pin::pin!(stream);
    while let Some(batch) = stream.next().await {
        let Ok(keys) = batch else { continue };
        if let Some(delta) = room_keys_delta(keys.iter().map(|key| key.room_id.as_str())) {
            feed.push(delta);
        }
    }
    std::future::pending::<()>().await;
}

/// The `roomKeys` delta for a batch of received keys: each room once, in order.
fn room_keys_delta<'a>(room_ids: impl Iterator<Item = &'a str>) -> Option<serde_json::Value> {
    let mut rooms: Vec<&str> = Vec::new();
    for room_id in room_ids {
        if !rooms.contains(&room_id) {
            rooms.push(room_id);
        }
    }
    (!rooms.is_empty()).then(|| serde_json::json!({ "roomKeys": rooms }))
}

/// True when the server ended the session with a soft logout: the device and
/// its keys stay valid, a new login for the same device continues it.
fn is_soft_logout(error: &matrix_sdk::Error) -> bool {
    if let matrix_sdk::Error::Http(http) = error {
        if let Some(ErrorKind::UnknownToken { soft_logout }) = http.client_api_error_kind() {
            return *soft_logout;
        }
    }
    false
}

async fn sync_loop(client: Client, feed: Arc<SyncFeed>) {
    {
        let mut backoff = Duration::from_secs(5);
        loop {
            if feed.is_stopped() {
                break;
            }
            // Lazy-loading members keeps sync responses small: the server only
            // sends membership events for the rooms that actually changed. The
            // presence is read per request, so a status change reaches the server
            // with the next sync.
            let settings = SyncSettings::default()
                .timeout(Duration::from_secs(30))
                .filter(SyncFilter::from(FilterDefinition::with_lazy_loading()))
                .set_presence(feed.presence().state());
            let mut session_changes = client.subscribe_to_session_changes();
            match client.sync_once(settings.clone()).await {
                Ok(response) => {
                    backoff = Duration::from_secs(5);
                    let rooms: Vec<serde_json::Value> = response
                        .rooms
                        .joined
                        .iter()
                        .map(|(room_id, joined)| {
                            serde_json::json!({
                                "roomId": room_id.as_str(),
                                "newEvents": joined.timeline.events.len(),
                                "limited": joined.timeline.limited,
                            })
                        })
                        .collect();
                    let mut delta = serde_json::json!({
                        "nextBatch": response.next_batch,
                        "invites": response.rooms.invited.len(),
                        "rooms": rooms,
                        "invitedRoomIds": response.rooms.invited.keys().map(|id| id.as_str()).collect::<Vec<_>>(),
                        "leftRoomIds": response.rooms.left.keys().map(|id| id.as_str()).collect::<Vec<_>>(),
                    });
                    // Call traffic for the Element Call bridge (#299): to-device messages and
                    // MatrixRTC room events of this sync.
                    let to_device = crate::rtc::to_device_deltas(&response.to_device);
                    if !to_device.is_empty() {
                        delta["toDevice"] = serde_json::Value::Array(to_device);
                    }
                    let rtc = crate::rtc::rtc_room_events(&response.rooms.joined);
                    if !rtc.is_empty() {
                        delta["rtcEvents"] = serde_json::Value::Array(rtc);
                    }
                    let ephemeral = crate::presence::ephemeral_deltas(&response.rooms.joined);
                    if !ephemeral.is_empty() {
                        delta["ephemeral"] = serde_json::json!(ephemeral);
                    }
                    let account_data = response.account_data.iter().filter_map(|event| {
                        event.get_field::<String>("type").ok().flatten()
                    }).collect::<Vec<_>>();
                    delta["accountData"] = serde_json::json!(account_data);
                    let presence = crate::user_presence::presence_deltas(&response.presence);
                    if !presence.is_empty() {
                        delta["presence"] = serde_json::json!(presence);
                    }
                    feed.push(delta);
                }
                Err(error) => {
                    // On failed automatic refresh the SDK returns the refresh error and
                    // broadcasts the original soft-logout bit separately.
                    let soft_logout = is_soft_logout(&error)
                        || matches!(&error, matrix_sdk::Error::Http(http)
                            if matches!(http.as_ref(), matrix_sdk::HttpError::RefreshToken(_)))
                            && std::iter::from_fn(|| session_changes.try_recv().ok()).any(|change| {
                                matches!(change, matrix_sdk::SessionChange::UnknownToken { soft_logout: true })
                            });
                    let terminal = soft_logout || is_auth_error(&error);
                    let failure = if terminal {
                        ApiFailure::sdk("auth_failed", "The homeserver ended this session", false, &error)
                    } else {
                        ApiFailure::sdk("unknown", "Sync failed", true, &error)
                    };
                    diag::diag_log(format!("backend: sync error: {failure}"));
                    if terminal {
                        // The token is dead: a terminal delta, then stop.
                        feed.push(serde_json::json!({
                            "stopped": true,
                            "error": "authentication_required",
                            "failure": failure,
                            "softLogout": soft_logout,
                        }));
                        feed.stop();
                        break;
                    }
                    feed.push(serde_json::json!({ "error": failure.message(), "failure": failure }));
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(60));
                }
            }
        }
    }
}

/// Removes one delta from the feed, if any.
fn pop_delta(feed: &SyncFeed) -> Result<Option<serde_json::Value>, String> {
    let mut queue = feed.queue.lock().map_err(|_| "backend state poisoned".to_string())?;
    if std::mem::take(&mut queue.gap) {
        return Ok(Some(serde_json::json!({ "gap": true })));
    }
    Ok(queue.deltas.pop_front())
}

/// The body of `backend_wait_sync` with the ceiling injectable, so the
/// queued-delta / idle / stopped behaviour can be unit-tested.
async fn wait_sync(feed: &SyncFeed, timeout: Duration) -> Result<serde_json::Value, String> {
    loop {
        // Fast path: a delta that queued up while nobody was waiting. Queued
        // deltas are always delivered before a stop is reported.
        if let Some(delta) = pop_delta(feed)? {
            return Ok(delta);
        }
        // The feed is done and drained: end the wait instead of hanging on a
        // feed that will never produce another delta.
        if feed.is_stopped() {
            return Ok(serde_json::json!({ "stopped": true }));
        }
        // `notify_one`/`notify_waiters` store a permit while no call is
        // pending, so a delta or a stop that arrives between the checks above
        // and the wait still wakes us.
        let notified = feed.notify.notified();
        tokio::select! {
            _ = notified => {}
            _ = tokio::time::sleep(timeout) => {
                // Nothing arrived within the ceiling: answer `idle` instead
                // of holding the caller forever; the frontend calls again.
                if let Some(delta) = pop_delta(feed)? {
                    return Ok(delta);
                }
                return Ok(serde_json::json!({ "idle": true }));
            }
        }
    }
}

/// Blocks until the next sync delta arrives; the frontend keeps one call in
/// flight at all times (see `onBackendSync` in cinny/src/client/rustBackend.ts).
/// Answers with the delta, with `{ "idle": true }` after 60 s without one (the
/// frontend simply calls again) and with `{ "stopped": true }` once the feed is
/// done and drained.
pub async fn backend_wait_sync(state: &BackendState) -> Result<serde_json::Value, String> {
    let feed = {
        let inner = inner_of(state)?;
        check_expected_session(&inner)?;
        inner
            .sync_feed
            .clone()
            .ok_or_else(|| "backend not started".to_string())?
    };
    wait_sync(&feed, Duration::from_secs(60)).await
}

/// Reads the `name`/`topic` state events of a room. Only the synced (joined)
/// variant is read — stripped state belongs to invite previews, which the
/// room list does not show.
async fn room_titles(room: &matrix_sdk::Room) -> (Option<String>, Option<String>) {
    let name = room
        .get_state_event_static::<RoomNameEventContent>()
        .await
        .ok()
        .flatten()
        .and_then(|raw| raw.deserialize().ok())
        .and_then(|state| {
            state
                .as_sync()
                .and_then(|sync| sync.as_original())
                .map(|original| original.content.name.clone())
        });
    let topic = room
        .get_state_event_static::<RoomTopicEventContent>()
        .await
        .ok()
        .flatten()
        .and_then(|raw| raw.deserialize().ok())
        .and_then(|state| {
            state
                .as_sync()
                .and_then(|sync| sync.as_original())
                .map(|original| original.content.topic.clone())
        });
    (name, topic)
}

/// Pulls the display fields out of an event's raw JSON. Split out from
/// `summarize_event` so the extraction can be unit-tested without a synced
/// timeline.
fn summarize_fields(
    event_id: &str,
    sender: &str,
    event_type: &str,
    content: Option<&serde_json::Value>,
    timestamp_ms: Option<u64>,
    utd: bool,
) -> MessageSummary {
    let text = |key: &str| {
        content
            .and_then(|c| c.get(key))
            .and_then(|v| v.as_str())
            .map(str::to_owned)
    };
    MessageSummary {
        event_id: event_id.to_owned(),
        sender: sender.to_owned(),
        event_type: event_type.to_owned(),
        msgtype: text("msgtype"),
        body: text("body"),
        timestamp_ms,
        utd,
        formatted_body: text("formatted_body"),
        relation: content.and_then(relation_of),
        redacted: false,
        state_key: None,
        txn_id: None,
        media: content.and_then(media_of),
        thread: None,
        new_content: content
            .and_then(|c| c.get("m.new_content"))
            .filter(|v| v.is_object())
            .cloned(),
        redacts: None,
    }
}

/// Reads the bundled thread aggregation of a root event. `None` for an event
/// without replies in a thread.
fn thread_of(unsigned: &serde_json::Value) -> Option<ThreadSummary> {
    let thread = unsigned.get("m.relations")?.get("m.thread")?;
    let count = thread.get("count")?.as_u64()?;
    let latest = thread.get("latest_event");
    Some(ThreadSummary {
        count,
        participated: thread
            .get("current_user_participated")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        latest_sender: latest
            .and_then(|e| e.get("sender"))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        latest_ts: latest.and_then(|e| e.get("origin_server_ts")).and_then(|v| v.as_u64()),
    })
}

/// The attachment part of a content: present when it has a `url` or a `file`.
fn media_of(content: &serde_json::Value) -> Option<serde_json::Value> {
    if content.get("url").is_none() && content.get("file").is_none() {
        return None;
    }
    let mut media = serde_json::Map::new();
    for key in ["url", "file", "info", "filename"] {
        if let Some(value) = content.get(key) {
            media.insert(key.to_owned(), value.clone());
        }
    }
    Some(serde_json::Value::Object(media))
}

/// Reads `m.relates_to` of a content. `None` when the event relates to nothing.
fn relation_of(content: &serde_json::Value) -> Option<RelationSummary> {
    let relates = content.get("m.relates_to")?;
    let text = |value: Option<&serde_json::Value>| value.and_then(|v| v.as_str()).map(str::to_owned);
    let relation = RelationSummary {
        rel_type: text(relates.get("rel_type")),
        event_id: text(relates.get("event_id")),
        key: text(relates.get("key")),
        in_reply_to: text(relates.get("m.in_reply_to").and_then(|r| r.get("event_id"))),
        is_falling_back: relates.get("is_falling_back").and_then(|v| v.as_bool()),
    };
    (relation != RelationSummary::default()).then_some(relation)
}

/// [`summarize_fields`] plus what only the whole event knows: the state key,
/// whether it was redacted and our own transaction id.
pub(crate) fn summarize_value(event: &serde_json::Value, timestamp_ms: Option<u64>, utd: bool) -> MessageSummary {
    fn text(value: Option<&serde_json::Value>) -> &str {
        value.and_then(|v| v.as_str()).unwrap_or_default()
    }
    let mut summary = summarize_fields(
        text(event.get("event_id")),
        text(event.get("sender")),
        text(event.get("type")),
        event.get("content"),
        timestamp_ms,
        utd,
    );
    if summary.event_type == "m.room.redaction" {
        summary.redacts = event
            .get("content")
            .and_then(|c| c.get("redacts"))
            .and_then(|v| v.as_str())
            .or_else(|| event.get("redacts").and_then(|v| v.as_str()))
            .map(str::to_owned);
    }
    let unsigned = event.get("unsigned");
    summary.redacted = unsigned.and_then(|u| u.get("redacted_because")).is_some();
    summary.state_key = event.get("state_key").and_then(|v| v.as_str()).map(str::to_owned);
    summary.txn_id = unsigned
        .and_then(|u| u.get("transaction_id"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    summary.thread = unsigned.and_then(thread_of);
    summary
}

/// Reduces one timeline event to display fields. Works off the raw JSON so it
/// survives event types the facade does not model yet.
pub(crate) fn summarize_event(event: &TimelineEvent) -> MessageSummary {
    let value = event
        .kind
        .raw()
        .deserialize_as::<serde_json::Value>()
        .unwrap_or(serde_json::Value::Null);
    summarize_value(&value, event.timestamp.map(|t| i64::from(t.0) as u64), event.kind.is_utd())
}

/// Puts message summaries in timeline order: the SDK's backward pagination
/// returns newest first, the API hands out oldest first, newest last.
fn chronological(mut summaries: Vec<MessageSummary>) -> Vec<MessageSummary> {
    summaries.reverse();
    summaries
}

pub(crate) fn room_of(state: &BackendState, room_id: &str) -> Result<matrix_sdk::Room, String> {
    let client = client_of(state)?;
    let id: matrix_sdk::ruma::OwnedRoomId = room_id
        .parse()
        .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
    client
        .get_room(&id)
        .ok_or_else(|| format!("room not found or not synced: {room_id}"))
}

/// True for transient Windows file-lock errors left behind briefly while `deadpool-sqlite`
/// closes SQLite connections on a blocking threadpool worker after a `Client` is dropped.
#[cfg(windows)]
fn is_transient_lock_error(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(5 | 32))
}

#[cfg(windows)]
async fn rename_dir_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut delay = Duration::from_millis(10);
    let mut waited = Duration::ZERO;
    let max_wait = Duration::from_secs(5);
    loop {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) if is_transient_lock_error(&error) && waited < max_wait => {
                tokio::time::sleep(delay).await;
                waited += delay;
                delay = (delay * 2).min(Duration::from_millis(100));
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(not(windows))]
async fn rename_dir_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::rename(from, to)
}

async fn remove_dir_all_retry(dir: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut delay = Duration::from_millis(15);
        let mut waited = Duration::ZERO;
        let max_wait = Duration::from_secs(3);
        loop {
            match std::fs::remove_dir_all(dir) {
                Ok(()) => return Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(error) if is_transient_lock_error(&error) && waited < max_wait => {
                    // SDK tasks can still hold SQLite connections after the
                    // client is dropped. Let them run between delete attempts.
                    tokio::time::sleep(delay).await;
                    waited += delay;
                    delay = (delay * 2).min(Duration::from_millis(100));
                }
                Err(error) => return Err(error),
            }
        }
    }
    #[cfg(not(windows))]
    {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

/// Deletes a session store: its directory (the sqlite store with its WAL/SHM
/// files and `session.json`) together with its secrets — the Keychain entry on
/// macOS, `secrets.json` elsewhere.
///
/// Both halves matter. A store encrypted with a passphrase that was never
/// saved can never be opened again, so leaving one behind breaks every later
/// login for that user; and a leftover secret would hand the next session a
/// token that matches nothing on disk.
///
/// An already missing directory is not an error. A directory that *survives*
/// the removal is: building a new session on top of a half-deleted store would
/// mix two devices' data.
async fn remove_session_store(dir: &Path) -> Result<(), String> {
    SecretStore::new(dir.to_path_buf()).delete();
    remove_dir_all_retry(dir)
        .await
        .map_err(|error| format!("backend: could not remove {}: {error}", dir.display()))
}

/// True when the `session.json` in `dir` names exactly `user_id` (canonically)
/// and `homeserver` (normalised). A directory is only ever deleted for an
/// account once this says the directory holds *that* account's session — a
/// path match alone never deletes anything.
fn session_matches(dir: &Path, user_id: &str, homeserver: &str) -> bool {
    let Ok(homeserver) = normalize_homeserver(homeserver) else {
        return false;
    };
    read_session(dir).is_some_and(|session| {
        canonical_user_id(&session.user_id).as_deref() == Ok(user_id)
            && normalize_homeserver(&session.homeserver).as_deref() == Ok(homeserver.as_str())
    })
}

/// The store directories a login for `user_id` on `homeserver` replaces.
///
/// The canonical one: this login just created a new device server-side, and a
/// new device means a new crypto store, so the old one is dropped instead of
/// being reused with a fresh passphrase. But only once it holds *this*
/// account — a directory is never deleted merely because the path matched:
/// a missing directory is a no-op (`remove_session_store` tolerates it), and
/// a directory whose `session.json` names another user or homeserver (or is
/// unreadable) is kept. Plus any leftover directory of the running session
/// that also holds a session for the same user. The directory of a
/// *different* user is always kept: switching accounts does not delete the
/// other account's data.
fn replaced_store_dirs(canonical: &Path, previous: Option<&Path>, user_id: &str, homeserver: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if !canonical.exists() || session_matches(canonical, user_id, homeserver) {
        dirs.push(canonical.to_path_buf());
    } else {
        diag::diag_log(format!(
            "backend: keeping {}: its session is not {user_id} on {homeserver}",
            canonical.display()
        ));
    }
    if let Some(previous) = previous {
        if previous != canonical && session_matches(previous, user_id, homeserver) {
            dirs.push(previous.to_path_buf());
        }
    }
    dirs
}

/// The `SessionMeta` of a stored session: the user and device ids the server
/// handed out.
fn session_meta_of(stored: &StoredSession) -> Result<SessionMeta, String> {
    Ok(SessionMeta {
        user_id: stored.user_id.parse().map_err(|e| format!("user id: {e}"))?,
        device_id: matrix_sdk::ruma::OwnedDeviceId::from(stored.device_id.as_str()),
    })
}

/// The ruma request behind a password login: the identifier and the password
/// the user typed, plus the display name of the device the server shall create.
/// No `device_id` is set — the server picks it, and [`backend_login`] keys the
/// store directory by the user id from the response.
/// How a login proves the account: a password, or the one-time `m.login.token`
/// a single sign-on flow hands back to the app.
#[derive(Clone, Copy)]
pub enum LoginMethod<'a> {
    Password { user: &'a str, password: &'a str },
    Token { token: &'a str },
}

/// The login request. It asks for a refresh token: a server that hands one out
/// lets the session renew an expired access token (the client is built with
/// `handle_refresh_tokens`), a server that does not simply omits it.
fn login_request(method: LoginMethod<'_>, device_name: &str) -> matrix_sdk::ruma::api::client::session::login::v3::Request {
    let info = match method {
        LoginMethod::Password { user, password } => LoginInfo::Password(Password::new(
            UserIdentifier::UserIdOrLocalpart(user.to_owned()),
            password.to_owned(),
        )),
        LoginMethod::Token { token } => LoginInfo::Token(Token::new(token.to_owned())),
    };
    assign!(
        matrix_sdk::ruma::api::client::session::login::v3::Request::new(info),
        { initial_device_display_name: Some(device_name.to_owned()), refresh_token: true }
    )
}

#[cfg(test)]
fn password_login_request(
    user: &str,
    password: &str,
    device_name: &str,
) -> matrix_sdk::ruma::api::client::session::login::v3::Request {
    login_request(LoginMethod::Password { user, password }, device_name)
}

/// Sends the password login request and returns the server's answer.
///
/// This is the whole login: a [`build_login_client`] client — no sqlite store,
/// no crypto — sends `POST /_matrix/client/v3/login` and nothing else. The
/// session is deliberately *not* attached to that client, so a wrong password
/// or any other error costs nothing on disk and leaves the running session
/// untouched; [`backend_login`] stops it only once the server has answered.
async fn send_login(
    homeserver: &str,
    method: LoginMethod<'_>,
    device_name: &str,
    device_id: Option<&str>,
) -> Result<matrix_sdk::ruma::api::client::session::login::v3::Response, ApiFailure> {
    let client = build_login_client(homeserver)
        .await
        .map_err(|_| ApiFailure::new("unknown", "Could not connect to the homeserver for login", true))?;
    let mut request = login_request(method, device_name);
    if let Some(device_id) = device_id {
        request.device_id = Some(device_id.into());
        request.initial_device_display_name = None;
    }
    client
        .send(request)
        .with_request_config(RequestConfig::short_retry())
        .await
        .map_err(|error| {
            let failure = ApiFailure::login(&error.into());
            diag::diag_log(format!("backend: login failed: {failure}"));
            failure
        })
}

/// Builds the persistent session of a successful login in `dir`.
///
/// The caller has removed any older store of this user already; this creates
/// the directory fresh, generates a new passphrase, builds the encrypted client
/// on it, restores the session and writes `session.json` plus the secrets.
/// Everything from the directory onwards is undone on failure
/// ([`remove_session_store`]), so a login that fails half way never leaves an
/// encrypted store behind whose passphrase was never saved — the orphan store
/// that made every later login for that user fail forever.
async fn create_session_store(
    homeserver: &str,
    dir: &Path,
    stored: &StoredSession,
    tokens: SessionTokens,
) -> Result<Client, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_STAGE: AtomicU64 = AtomicU64::new(0);

    if dir.exists() {
        return Err(format!("backend store dir already exists: {}", dir.display()));
    }
    let parent = dir
        .parent()
        .ok_or_else(|| format!("backend store dir has no parent: {}", dir.display()))?;
    std::fs::create_dir_all(parent).map_err(|e| format!("backend store parent: {e}"))?;
    let name = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "store".to_string());
    let staging = parent.join(format!(
        ".{name}.staging-{}-{}",
        std::process::id(),
        NEXT_STAGE.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir(&staging).map_err(|e| format!("backend store staging dir: {e}"))?;

    let passphrase = new_store_passphrase();
    let stage_result = build_persistent_session(homeserver, dir, &staging, stored, &tokens, &passphrase).await;
    if let Err(error) = stage_result {
        let _ = remove_dir_all_retry(&staging).await;
        SecretStore::new(dir.to_path_buf()).delete();
        return Err(error);
    }
    // Publish the completed store only after SQLite initialization, session.json and secrets are
    // all on disk, so an abrupt shutdown during login never leaves a half-populated store at `dir`.
    if let Err(e) = rename_dir_retry(&staging, dir).await {
        let _ = remove_dir_all_retry(&staging).await;
        SecretStore::new(dir.to_path_buf()).delete();
        return Err(format!("publish backend store: {e}"));
    }
    let reopen = async {
        let client = build_client(homeserver, dir, &passphrase)
            .await
            .map_err(|e| format!("backend client reopen: {e}"))?;
        client
            .restore_session(MatrixSession {
                meta: session_meta_of(stored)?,
                tokens,
            })
            .await
            .map_err(|e| format!("reopen restore: {e}"))?;
        Ok::<Client, String>(client)
    }
    .await;
    match reopen {
        Ok(client) => Ok(client),
        Err(error) => {
            let cleanup = remove_session_store(dir).await;
            Err(match cleanup {
                Ok(()) => error,
                Err(cleanup_error) => format!("{error} (cleanup also failed: {cleanup_error})"),
            })
        }
    }
}

/// Builds the encrypted client inside `staging`, restores `tokens`, drops the client so SQLite
/// closes its files cleanly before rename, and writes `session.json` plus the secrets.
async fn build_persistent_session(
    homeserver: &str,
    final_dir: &Path,
    staging: &Path,
    stored: &StoredSession,
    tokens: &SessionTokens,
    passphrase: &str,
) -> Result<(), String> {
    {
        let client = build_client(homeserver, staging, passphrase)
            .await
            .map_err(|e| format!("backend client build: {e}"))?;
        client
            .restore_session(MatrixSession {
                meta: session_meta_of(stored)?,
                tokens: SessionTokens {
                    access_token: tokens.access_token.clone(),
                    refresh_token: tokens.refresh_token.clone(),
                },
            })
            .await
            .map_err(|e| format!("restore: {e}"))?;
    }
    write_session(staging, stored)?;
    SecretStore::new(final_dir.to_path_buf()).save_with_file_dir(
        staging,
        &SessionSecrets {
            access_token: tokens.access_token.clone(),
            refresh_token: tokens.refresh_token.clone(),
            store_passphrase: passphrase.to_string(),
        },
    )?;
    Ok(())
}

/// The `via` servers for a join. An alias must be resolved through a server
/// that knows it — the account's own server is always a valid guess. A room
/// id carries its own server (or none when the id has no server part) and
/// never the account's server, which need not be in the room at all.
fn join_via_servers(
    id: &RoomOrAliasId,
    own_server: Option<&matrix_sdk::ruma::ServerName>,
) -> Vec<matrix_sdk::ruma::OwnedServerName> {
    if id.as_str().starts_with('#') {
        own_server.map(|server| vec![server.to_owned()]).unwrap_or_default()
    } else {
        id.server_name()
            .map(|server| vec![server.to_owned()])
            .unwrap_or_default()
    }
}

/// Test seams for the lifecycle operations. Default (production) is empty;
/// the regression tests set [`LifecycleHooks::logout_pause`] to freeze a
/// logout between stopping the session and deleting its store, so a login
/// can be interleaved.
#[derive(Default)]
struct LifecycleHooks {
    logout_pause: Option<LogoutPause>,
}

/// A oneshot handshake for [`LifecycleHooks::logout_pause`]: logout sends on
/// `paused` once it holds the client and directory of the old session (still
/// under the lifecycle lock) and then waits for `release` before it logs out
/// server-side and deletes the directory.
struct LogoutPause {
    paused: tokio::sync::oneshot::Sender<()>,
    release: tokio::sync::oneshot::Receiver<()>,
}

/// Logs in with a password, persists the session and starts the sync loop.
///
/// The whole operation — login request, store deletion, store creation and
/// client build — runs under [`BackendState::lifecycle`], so no concurrent
/// restore or logout can interleave with it.
///
/// The order inside matters, and it is the opposite of the obvious one:
///
/// 1. **Log in first, with no store at all.** [`send_login`] sends the
///    ruma `session::login::v3::Request` through a client built without a
///    sqlite store and without an attached session, so the request has no
///    side effects on disk and creates no crypto state (see
///    [`build_login_client`] for the SDK code paths this rules out). A wrong
///    password therefore leaves nothing behind.
/// 2. **Only now the directory is known.** The store directory is keyed by the
///    normalised homeserver and the *canonical* full user id from the response
///    (see [`store_dir_name`]), never by the name typed at login — so a server
///    that canonicalises the typed name (different case, a third-party id)
///    cannot leave the session under a name [`run_restore`] never looks for,
///    and two accounts whose slugs collide get different directories.
/// 3. **Then stop the running session.** [`stop_running`] aborts the old sync
///    task *and waits for it* before its directory is touched, and drops its
///    client. Doing this before the login *succeeded* used to kill a healthy
///    session on a typo; the login request above already answered by then.
/// 4. **Replace, don't reuse — but only what is provably this account.** The
///    login created a new device server-side, so the old store — encrypted
///    with a passphrase of its own and holding the old device's crypto state —
///    is deleted together with its secrets ([`replaced_store_dirs`],
///    [`remove_session_store`]) and a fresh directory, passphrase and client
///    take its place. A directory is only deleted once its `session.json`
///    names the same canonical user id and homeserver; a path match alone
///    never deletes. Nothing is renamed while the database is open.
/// 5. **Restore and persist**, then start the sync loop. Any failure between
///    step 4's directory creation and the end deletes the directory and the
///    secrets again ([`create_session_store`]), so no orphan encrypted store
///    survives a failed login.
///
/// The store directory of a *different* user is kept, so switching accounts
/// does not lose the other account's data. Logging the old device out
/// server-side is not attempted: the local session is gone either way.
#[cfg(test)]
async fn run_login(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    user: &str,
    password: &str,
    device_name: &str,
) -> Result<SessionInfo, String> {
    let _lifecycle = state.lifecycle.lock().await;
    let response = send_login(homeserver, LoginMethod::Password { user, password }, device_name, None)
        .await
        .map_err(|error| error.to_string())?;
    complete_new_login(state, base, homeserver, response).await
}

/// The login of [`run_login`] for any [`LoginMethod`].
async fn run_login_with(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    method: LoginMethod<'_>,
    device_name: &str,
) -> Result<SessionInfo, ApiFailure> {
    let _lifecycle = state.lifecycle.lock().await;
    let response = send_login(homeserver, method, device_name, None).await?;
    complete_new_login(state, base, homeserver, response)
        .await
        .map_err(|_| ApiFailure::new("store_unusable", "Could not save the new session", true))
}

async fn complete_new_login(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    response: matrix_sdk::ruma::api::client::session::login::v3::Response,
) -> Result<SessionInfo, String> {
    // 2. Canonical identity from the response: the store is keyed by the
    //    normalised homeserver and the canonical full user id.
    let homeserver = normalize_homeserver(homeserver)?;
    let user_id = canonical_user_id(&response.user_id.to_string())?;
    let stored = StoredSession {
        homeserver: homeserver.clone(),
        user_id: user_id.clone(),
        device_id: response.device_id.to_string(),
    };
    let tokens = SessionTokens {
        access_token: response.access_token.clone(),
        refresh_token: response.refresh_token.clone(),
    };
    let dir = store_dir_at(base, &homeserver, &user_id)?;

    // A directory at this path whose session.json does not prove this
    // account (corrupt or foreign) is never reused or deleted: opening it with
    // a fresh passphrase would fail and the cleanup would delete it. Refuse
    // before anything — the running session included — is touched.
    if dir.exists() && !session_matches(&dir, &user_id, &homeserver) {
        return Err(format!(
            "store directory {} exists but does not hold a session of {user_id} on {homeserver}; \
             refusing to touch it",
            dir.display()
        ));
    }

    // 3. The server answered: the old session can go, its sync task is
    //    awaited (the sqlite store is quiescent) and its client is dropped.
    let (_, previous_dir) = stop_running(state).await?;

    // 4. Move provably-matching old stores of this account aside as backups until the new store
    //    is created and reopened cleanly, so a local failure during re-login never destroys the
    //    previous device's E2EE keys.
    let stale_dirs = replaced_store_dirs(&dir, previous_dir.as_deref(), &user_id, &homeserver);
    let mut backups: Vec<(PathBuf, PathBuf, Option<SessionSecrets>)> = Vec::new();
    for (idx, stale) in stale_dirs.into_iter().enumerate() {
        if !stale.exists() {
            continue;
        }
        let saved_secrets = {
            #[cfg(target_os = "macos")]
            {
                SecretStore::new(stale.clone()).load()
            }
            #[cfg(not(target_os = "macos"))]
            {
                None
            }
        };
        let parent = stale
            .parent()
            .ok_or_else(|| format!("backend store dir has no parent: {}", stale.display()))?;
        let name = stale
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "store".to_string());
        let backup = parent.join(format!(".{name}.backup-{}-{idx}", std::process::id()));
        let _ = remove_dir_all_retry(&backup).await;
        if let Err(error) = rename_dir_retry(&stale, &backup).await {
            for (orig, moved, _) in backups.into_iter().rev() {
                let _ = rename_dir_retry(&moved, &orig).await;
            }
            return Err(format!("backend: could not move previous store {}: {error}", stale.display()));
        }
        backups.push((stale, backup, saved_secrets));
    }

    // 5. Fresh encrypted store, restored session, persisted metadata.
    let client = match create_session_store(&homeserver, &dir, &stored, tokens).await {
        Ok(client) => {
            for (_, backup, _) in backups {
                let _ = remove_dir_all_retry(&backup).await;
            }
            client
        }
        Err(error) => {
            for (orig, backup, _saved_secrets) in backups.into_iter().rev() {
                if !orig.exists() {
                    let _ = rename_dir_retry(&backup, &orig).await;
                }
                #[cfg(target_os = "macos")]
                if let Some(secrets) = _saved_secrets {
                    let _ = SecretStore::new(orig).save(&secrets);
                }
            }
            return Err(error);
        }
    };

    install_session(state, client, dir, stored)
}

fn install_session(
    state: &BackendState,
    client: Client,
    dir: PathBuf,
    stored: StoredSession,
) -> Result<SessionInfo, String> {
    let feed = Arc::new(SyncFeed::default());
    let mut inner = inner_of(state)?;
    let task = start_session_tasks(client.clone(), feed.clone(), dir.clone(), state.media.clone());
    inner.sync_task = Some(task);
    inner.sync_feed = Some(feed);
    inner.client = Some(client);
    inner.store_dir = Some(dir);
    Ok(SessionInfo {
        user_id: stored.user_id,
        device_id: stored.device_id,
        homeserver: stored.homeserver,
        session: inner.generation,
    })
}

/// `base` is the app data directory; the stores live under `base/backend/`.
pub async fn backend_login(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    user: &str,
    password: &str,
    device_name: &str,
) -> Result<SessionInfo, ApiFailure> {
    run_login_with(state, base, homeserver, LoginMethod::Password { user, password }, device_name).await
}

/// Re-authenticates the saved identity after a soft logout. The existing
/// SQLite store and its passphrase stay in place, even if any step fails.
pub async fn backend_reauthenticate(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    user_id: &str,
    password: Option<&str>,
    token: Option<&str>,
) -> Result<SessionInfo, ApiFailure> {
    let _lifecycle = state.lifecycle.lock().await;
    let store_error = || ApiFailure::new("store_unusable", "Could not reopen the saved session", true);
    let homeserver = normalize_homeserver(homeserver).map_err(|_| store_error())?;
    let user_id = canonical_user_id(user_id).map_err(|_| store_error())?;
    let dir = store_dir_at(base, &homeserver, &user_id).map_err(|_| store_error())?;
    let stored = read_session(&dir)
        .filter(|stored| !stored.device_id.is_empty() && session_matches(&dir, &user_id, &homeserver))
        .ok_or_else(store_error)?;
    let meta = session_meta_of(&stored).map_err(|_| store_error())?;
    if !dir.join("diddy-sdk.db").is_dir() {
        return Err(store_error());
    }
    {
        let inner = inner_of(state).map_err(|_| store_error())?;
        if inner.store_dir.as_ref().is_some_and(|active| active != &dir) {
            return Err(ApiFailure::new("stale_session", "Another session is active", false));
        }
    }
    let store = SecretStore::new(dir.clone());
    let mut secrets = store.load().ok_or_else(store_error)?;
    let method = match (password, token) {
        (Some(password), None) => LoginMethod::Password { user: &user_id, password },
        (None, Some(token)) => LoginMethod::Token { token },
        _ => return Err(ApiFailure::new("unknown", "One login credential is required", false)),
    };
    let response = send_login(&homeserver, method, "", Some(&stored.device_id)).await?;
    if response.user_id != meta.user_id || response.device_id != meta.device_id {
        return Err(ApiFailure::new("auth_failed", "The homeserver returned a different account or device", false));
    }

    // Stop old tasks before reopening SQLite and before replacing their tokens on disk.
    stop_running(state).await.map_err(|_| store_error())?;
    let client = build_client(&homeserver, &dir, &secrets.store_passphrase)
        .await
        .map_err(|_| store_error())?;
    let tokens = SessionTokens { access_token: response.access_token, refresh_token: response.refresh_token };
    client.restore_session(MatrixSession { meta, tokens: tokens.clone() })
        .await
        .map_err(|_| store_error())?;
    secrets.access_token = tokens.access_token;
    secrets.refresh_token = tokens.refresh_token;
    store.replace_secrets(&secrets).map_err(|_| store_error())?;
    install_session(state, client, dir, stored).map_err(|_| store_error())
}

/// Restores a persisted session (next app start) and starts the sync loop.
///
/// `user` must be the **full canonical user id** (`@local:server`) of the
/// session: it keys the store directory ([`store_dir_at`]) and is verified
/// against the `session.json` found there — together with the normalised
/// `homeserver` — before anything is touched. A mismatch is an error and
/// changes nothing; a bare localpart is rejected outright.
///
/// The whole operation runs under [`BackendState::lifecycle`] like
/// [`run_login`], and [`stop_running`] awaits the old sync task before the
/// store is reopened.
///
/// A store that cannot be opened with the saved passphrase is unusable for
/// good: every value in it is encrypted with a key derived from a passphrase
/// nobody has any more. Such a session reports "stored session unusable, log
/// in again" and its directory and secrets are deleted — only after the
/// `session.json` check above proved the directory holds the requested
/// session — so the next login starts from an empty directory instead of
/// meeting the same store again. Other build failures (a network error during
/// discovery, an unparsable URL) say nothing about the store and keep it.
async fn run_restore(state: &BackendState, base: &Path, homeserver: &str, user: &str) -> Result<SessionInfo, String> {
    let _lifecycle = state.lifecycle.lock().await;

    let homeserver = normalize_homeserver(homeserver)?;
    // A full user id is required: a bare localpart does not say which server
    // the account lives on, so it could name more than one store.
    let user_id = canonical_user_id(user)?;
    let dir = store_dir_at(base, &homeserver, &user_id)?;

    // The saved session must name exactly the requested account. Verify
    // before stopping anything or deleting anything.
    let stored = read_session(&dir).ok_or_else(|| format!("no saved session for {user_id} on {homeserver}"))?;
    if canonical_user_id(&stored.user_id)? != user_id || normalize_homeserver(&stored.homeserver)? != homeserver {
        return Err(format!(
            "saved session at {} belongs to {} on {}, not to {user_id} on {homeserver}",
            dir.display(),
            stored.user_id,
            stored.homeserver
        ));
    }
    if stored.device_id.is_empty() {
        return Err(format!("saved session at {} has no device id", dir.display()));
    }
    // The device id and user id must be usable by the SDK before the store is
    // touched, so a corrupt session.json fails here — not after a deletion.
    let meta = session_meta_of(&stored)?;
    let secrets = SecretStore::new(dir.clone())
        .load()
        .ok_or_else(|| "no saved secrets for this session (keychain entry or secrets file lost?)".to_string())?;

    // The requested session is proven: the running one can be stopped, and
    // its sync task is awaited so the store is quiescent before reopening.
    let (_, _previous_dir) = stop_running(state).await?;

    let client = match build_client(&stored.homeserver, &dir, &secrets.store_passphrase).await {
        Ok(client) => client,
        Err(error) if store_is_unusable(&error) => {
            // The passphrase no longer matches the store: drop both halves.
            // Safe to delete: the session.json check above proved this
            // directory holds the requested session.
            remove_session_store(&dir).await?;
            return Err(format!("stored session unusable, log in again ({error})"));
        }
        Err(error) => return Err(format!("backend client build: {error}")),
    };
    client
        .restore_session(MatrixSession {
            meta,
            tokens: SessionTokens {
                access_token: secrets.access_token.clone(),
                refresh_token: secrets.refresh_token.clone(),
            },
        })
        .await
        .map_err(|e| format!("restore: {e}"))?;

    install_session(state, client, dir, stored)
}

/// `base` is the app data directory; the stores live under `base/backend/`.
pub async fn backend_restore(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    user: &str,
) -> Result<SessionInfo, String> {
    run_restore(state, base, homeserver, user).await
}

pub async fn backend_whoami(state: &BackendState) -> Result<SessionInfo, String> {
    let (client, session) = {
        let inner = inner_of(state)?;
        check_expected_session(&inner)?;
        let client = inner.client.clone().ok_or_else(|| "backend not started".to_string())?;
        (client, inner.generation)
    };
    let user_id = client
        .user_id()
        .ok_or_else(|| "backend not logged in".to_string())?
        .to_string();
    let device_id = client
        .device_id()
        .ok_or_else(|| "backend not logged in".to_string())?
        .to_string();
    Ok(SessionInfo {
        user_id,
        device_id,
        homeserver: client.homeserver().to_string(),
        session,
    })
}

/// Joined rooms with name, topic, encryption state and what the room list
/// shows: display name, avatar, alias, direct/space flags, member count and
/// the server's unread counts.
pub async fn backend_rooms(state: &BackendState) -> Result<Vec<RoomSummary>, String> {
    let client = client_of(state)?;
    let mut rooms = Vec::new();
    for room in client.joined_rooms() {
        let (name, topic) = room_titles(&room).await;
        let counts = room.unread_notification_counts();
        rooms.push(RoomSummary {
            room_id: room.room_id().to_string(),
            name,
            topic,
            encrypted: matches!(room.encryption_state(), EncryptionState::Encrypted),
            display_name: room.cached_display_name().map(|n| n.to_string()),
            avatar_url: room.avatar_url().map(|u| u.to_string()),
            canonical_alias: room.canonical_alias().map(|a| a.to_string()),
            is_direct: room.is_direct().await.unwrap_or(false),
            is_space: room.is_space(),
            joined_members: room.joined_members_count(),
            notifications: counts.notification_count,
            highlights: counts.highlight_count,
        });
    }
    Ok(rooms)
}

/// Rooms the account is invited to, with who invited it.
pub async fn backend_invites(state: &BackendState) -> Result<Vec<InviteSummary>, String> {
    let client = client_of(state)?;
    let mut invites = Vec::new();
    for room in client.invited_rooms() {
        let inviter = room
            .invite_details()
            .await
            .ok()
            .and_then(|invite| invite.inviter.map(|member| member.user_id().to_string()));
        invites.push(InviteSummary {
            room_id: room.room_id().to_string(),
            display_name: room.cached_display_name().map(|n| n.to_string()),
            avatar_url: room.avatar_url().map(|u| u.to_string()),
            is_direct: room.is_direct().await.unwrap_or(false),
            inviter,
        });
    }
    Ok(invites)
}

/// One page of history before `from` (the newest page without it), oldest
/// first, with the token for the page before it. Repeating a request with the
/// same token returns the same events, so a retry never duplicates.
pub async fn backend_room_history(
    state: &BackendState,
    room_id: &str,
    from: Option<&str>,
    limit: Option<u32>,
) -> Result<HistoryPage, String> {
    let room = room_of(state, room_id)?;
    let mut options = MessagesOptions::backward();
    options.from = from.map(str::to_owned);
    let limit = limit.unwrap_or(30).clamp(1, 100);
    options.limit = matrix_sdk::ruma::UInt::try_from(i64::from(limit)).map_err(|e| format!("limit: {e}"))?;
    let page = room.messages(options).await.map_err(|e| format!("messages: {e}"))?;
    // An empty chunk with a token can happen at gaps; no token means the start of the room.
    let prev_batch = if page.chunk.is_empty() && page.end.as_deref() == from { None } else { page.end };
    Ok(HistoryPage {
        messages: chronological(page.chunk.iter().map(summarize_event).collect()),
        prev_batch,
    })
}

/// The body of `backend_room_messages`: the latest messages of a room,
/// decrypted by the SDK, in chronological order (oldest first, newest last).
/// The SDK paginates backward from the end of the timeline and returns newest
/// first; this reverses that so callers get timeline order. Split out from
/// the command so the acceptance test drives the same code path.
async fn room_messages_core(
    state: &BackendState,
    room_id: &str,
    limit: Option<u32>,
) -> Result<Vec<MessageSummary>, String> {
    let room = room_of(state, room_id)?;
    let mut options = MessagesOptions::backward();
    let limit = limit.unwrap_or(30).clamp(1, 100);
    options.limit = matrix_sdk::ruma::UInt::try_from(i64::from(limit)).map_err(|e| format!("limit: {e}"))?;
    let messages = room.messages(options).await.map_err(|e| format!("messages: {e}"))?;
    Ok(chronological(messages.chunk.iter().map(summarize_event).collect()))
}

/// The latest messages of a room, decrypted by the SDK, in chronological
/// order (oldest first, newest last).
pub async fn backend_room_messages(
    state: &BackendState,
    room_id: &str,
    limit: Option<u32>,
) -> Result<Vec<MessageSummary>, String> {
    room_messages_core(state, room_id, limit).await
}

/// The body of `backend_send_message`: sends a plain-text message and returns
/// the event id. Split out from the command so the acceptance test drives the
/// same code path.
#[cfg(test)]
async fn send_message_core(state: &BackendState, room_id: &str, body: &str) -> Result<String, String> {
    send_message_with(state, room_id, body, None).await
}

/// Sends a plain-text message under the page's transaction id, when it gives
/// one: a retry with the same id is the same send for the server, so a send
/// that timed out on the way back never posts the message twice.
async fn send_message_with(state: &BackendState, room_id: &str, body: &str, txn_id: Option<&str>) -> Result<String, String> {
    let room = room_of(state, room_id)?;
    let send = room.send(RoomMessageEventContent::text_plain(body));
    let send = match txn_id {
        Some(txn) if !txn.is_empty() => send.with_transaction_id(txn.into()),
        _ => send,
    };
    let response = send.await.map_err(|e| format!("send: {e}"))?;
    Ok(response.event_id.to_string())
}

/// Sends a plain-text message; returns the event id. `txn_id` makes retries idempotent.
pub async fn backend_send_message(
    state: &BackendState,
    room_id: &str,
    body: &str,
    txn_id: Option<&str>,
) -> Result<String, String> {
    send_message_with(state, room_id, body, txn_id).await
}

/// Joins by room id or alias; returns the canonical room id.
pub async fn backend_join(state: &BackendState, room: &str) -> Result<String, String> {
    backend_join_via(state, room, &[]).await
}

/// Joins like [`backend_join`], asking the given servers first. A room id
/// without an alias (room version 12 ids carry no server) is only reachable
/// over federation through servers already in the room, such as the server
/// whose public directory listed it.
pub async fn backend_join_via(state: &BackendState, room: &str, via: &[String]) -> Result<String, String> {
    let client = client_of(state)?;
    let id = RoomOrAliasId::parse(room).map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
    let mut servers = Vec::new();
    for server in via {
        let server = matrix_sdk::ruma::ServerName::parse(server.trim()).map_err(|e| format!("via: {e}"))?;
        if !servers.contains(&server) {
            servers.push(server);
        }
    }
    for server in join_via_servers(&id, client.user_id().map(|user| user.server_name())) {
        if !servers.contains(&server) {
            servers.push(server);
        }
    }
    let via = servers;
    let joined = client
        .join_room_by_id_or_alias(&id, &via)
        .await
        .map_err(|e| format!("join: {e}"))?;
    Ok(joined.room_id().to_string())
}

pub async fn backend_leave(state: &BackendState, room_id: &str) -> Result<(), String> {
    let room = room_of(state, room_id)?;
    room.leave().await.map_err(|e| format!("leave: {e}"))?;
    Ok(())
}

/// Stops the sync loop, wakes pending `backend_wait_sync` callers (they get
/// the queued deltas first, then `{"stopped": true}`), logs the session out
/// server-side and deletes the whole store directory — session file, secrets
/// and the sqlite store of this device — so a later restore cannot reuse the
/// now-dead token.
///
/// The whole operation runs under [`BackendState::lifecycle`], and the
/// directory deleted is exactly the one [`stop_running`] took from the state:
/// because the lock is held until the deletion is done, a concurrent login
/// can no longer create a store at that path in the meantime and have it
/// deleted here (the old race), and the sync task is awaited before the
/// directory goes away.
#[cfg(test)]
async fn run_logout(state: &BackendState, hooks: LifecycleHooks) -> Result<(), String> {
    run_logout_with(state, hooks, false).await.map_err(|error| error.to_string())
}

/// Confirms the server logout before clearing this device. Local removal
/// is a separate, explicit choice and does not contact the homeserver.
async fn run_logout_with(state: &BackendState, hooks: LifecycleHooks, local_only: bool) -> Result<(), CommandError> {
    let _lifecycle = state.lifecycle.lock().await;
    let client = {
        let inner = inner_of(state)?;
        check_expected_session(&inner)?;
        // Only a server logout needs a client here. Any clone kept past this
        // point holds the SQLite store open, and Windows cannot delete it then.
        if local_only { None } else { inner.client.clone() }
    };
    if let Some(client) = client {
        const MESSAGE: &str =
            "The homeserver could not confirm logout. Removing this device only can leave the server session active.";
        // Report the logout result before the desktop command times out at 60 seconds.
        tokio::time::timeout(Duration::from_secs(45), client.matrix_auth().logout())
            .await
            .map_err(|_| ApiFailure::new("logout_unconfirmed", MESSAGE, true))?
            .map_err(|error| ApiFailure::sdk("logout_unconfirmed", MESSAGE, true, &error.into()))?;
    }

    let (_, dir) = stop_running(state).await?;
    if let Some(pause) = hooks.logout_pause {
        // Test seam: hold the lifecycle lock until the local store can be removed.
        let _ = pause.paused.send(());
        let _ = pause.release.await;
    }
    if let Some(dir) = dir {
        remove_session_store(&dir).await?;
    }
    Ok(())
}

pub async fn backend_logout(state: &BackendState, local_only: bool) -> Result<(), CommandError> {
    run_logout_with(state, LifecycleHooks::default(), local_only).await
}

/// Logs in with the one-time `m.login.token` of a single sign-on flow; the
/// rest is the password login ([`run_login_with`]).
pub async fn backend_login_token(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    token: &str,
    device_name: &str,
) -> Result<SessionInfo, ApiFailure> {
    run_login_with(state, base, homeserver, LoginMethod::Token { token }, device_name).await
}

/// One single sign-on identity provider of the homeserver.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityProvider {
    id: String,
    name: String,
}

/// How a homeserver can be logged into: the homeserver URL after discovery
/// (`.well-known`), the login types it offers and its SSO providers.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoginFlows {
    homeserver: String,
    flows: Vec<String>,
    identity_providers: Vec<IdentityProvider>,
}

fn login_flows_of(homeserver: String, flows: &[matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType]) -> LoginFlows {
    use matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType;
    let mut identity_providers = Vec::new();
    for flow in flows {
        if let LoginType::Sso(sso) = flow {
            identity_providers.extend(sso.identity_providers.iter().map(|provider| IdentityProvider {
                id: provider.id.clone(),
                name: provider.name.clone(),
            }));
        }
    }
    LoginFlows {
        homeserver,
        flows: flows.iter().map(|flow| flow.login_type().to_owned()).collect(),
        identity_providers,
    }
}

/// Resolves a server name or URL (`.well-known` discovery, like the login
/// page) and asks it how it can be logged into. No store, no session.
pub async fn backend_login_flows(server: &str) -> Result<LoginFlows, ApiFailure> {
    let client = Client::builder()
        .server_name_or_homeserver_url(server.trim())
        .user_agent(user_agent())
        .build()
        .await
        .map_err(|_| ApiFailure::new("unknown", "Could not discover the homeserver", true))?;
    let types = client
        .matrix_auth()
        .get_login_types()
        .await
        .map_err(|error| ApiFailure::sdk("unknown", "Could not check the sign-in methods", true, &error.into()))?;
    let homeserver = normalize_homeserver(client.homeserver().as_str())
        .map_err(|_| ApiFailure::new("unknown", "Invalid homeserver URL", false))?;
    Ok(login_flows_of(homeserver, &types.flows))
}

/// Encryption state of the running session, for the recovery and
/// verification views: cross-signing keys present locally, key backup state
/// and whether a backup exists on the server, the secret-storage recovery
/// state, and whether this device is verified by its owner.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptionStatus {
    cross_signing: bool,
    cross_signing_complete: bool,
    backup: &'static str,
    backup_on_server: Option<bool>,
    recovery: &'static str,
    device_verified: bool,
}

fn backup_label(state: matrix_sdk::encryption::backups::BackupState) -> &'static str {
    use matrix_sdk::encryption::backups::BackupState;
    match state {
        BackupState::Unknown => "unknown",
        BackupState::Creating => "creating",
        BackupState::Enabling => "enabling",
        BackupState::Resuming => "resuming",
        BackupState::Enabled => "enabled",
        BackupState::Downloading => "downloading",
        BackupState::Disabling => "disabling",
    }
}

fn recovery_label(state: matrix_sdk::encryption::recovery::RecoveryState) -> &'static str {
    use matrix_sdk::encryption::recovery::RecoveryState;
    match state {
        RecoveryState::Unknown => "unknown",
        RecoveryState::Enabled => "enabled",
        RecoveryState::Disabled => "disabled",
        RecoveryState::Incomplete => "incomplete",
    }
}

pub async fn backend_encryption_state(state: &BackendState) -> Result<EncryptionStatus, String> {
    let client = client_of(state)?;
    let encryption = client.encryption();
    let status = encryption.cross_signing_status().await;
    let device_verified = match encryption.get_own_device().await {
        Ok(Some(device)) => device.is_cross_signed_by_owner(),
        _ => false,
    };
    // Asks the server; offline that is unknown, not "no backup".
    let backup_on_server = encryption.backups().fetch_exists_on_server().await.ok();
    Ok(EncryptionStatus {
        cross_signing: status.as_ref().is_some_and(|s| s.has_master),
        cross_signing_complete: status.is_some_and(|s| s.is_complete()),
        backup: backup_label(encryption.backups().state()),
        backup_on_server,
        recovery: recovery_label(encryption.recovery().state()),
        device_verified,
    })
}

/// Unlocks secret storage with the recovery key or passphrase: imports the
/// cross-signing keys and the backup key, so this (new) device can read the
/// history the backup holds. The key itself is never logged or echoed.
pub async fn backend_recover(state: &BackendState, key: &str) -> Result<(), CommandError> {
    let _lifecycle = state.lifecycle.lock().await;
    let client = client_of(state)?;
    client
        .encryption()
        .recovery()
        .recover(key)
        .await
        .map_err(|error| recovery_failure("Could not unlock secret storage", &error).into())
}

/// Sets up recovery: secret storage, a server-side key backup and the
/// cross-signing secrets in it. Waits until the room keys this device holds
/// are uploaded, then returns the new recovery key, which the page shows once
/// (an optional passphrase unlocks it as well).
pub async fn backend_enable_recovery(state: &BackendState, passphrase: Option<&str>) -> Result<String, CommandError> {
    let _lifecycle = state.lifecycle.lock().await;
    let client = client_of(state)?;
    let encryption = client.encryption();
    let has_secret_storage = encryption
        .secret_storage()
        .is_enabled()
        .await
        .map_err(|error| ApiFailure::sdk("unknown", "Could not check secret storage", true, &error))?;
    if has_secret_storage {
        return Err(ApiFailure::new("unknown", "Secret storage already exists", false).into());
    }
    let recovery = encryption.recovery();
    let enable = recovery.enable().wait_for_backups_to_upload();
    let enable = match passphrase {
        Some(passphrase) if !passphrase.is_empty() => enable.with_passphrase(passphrase),
        _ => enable,
    };
    enable.await.map_err(|error| recovery_failure("Could not set up secret storage and backup", &error).into())
}

fn recovery_failure(message: &'static str, error: &matrix_sdk::encryption::recovery::RecoveryError) -> ApiFailure {
    use matrix_sdk::encryption::{recovery::RecoveryError, secret_storage::SecretStorageError};

    match error {
        RecoveryError::Sdk(error) | RecoveryError::SecretStorage(SecretStorageError::Sdk(error)) => {
            ApiFailure::sdk("unknown", message, false, error)
        }
        _ => ApiFailure::new("unknown", message, false),
    }
}

/// The session generation a media transfer belongs to: the running one, after
/// the request's own `session` check.
fn media_session(state: &BackendState) -> Result<(Client, u64), String> {
    let inner = inner_of(state)?;
    check_expected_session(&inner)?;
    let client = inner.client.clone().ok_or_else(|| "backend not started".to_string())?;
    Ok((client, inner.generation))
}

/// Downloads a file or thumbnail (plain `url` or encrypted `file` source of
/// the event) through the account's authenticated media endpoints; the SDK
/// decrypts and checks the hash. The bytes wait in a transfer for
/// [`backend_media_read`].
pub async fn backend_media_download(
    state: &BackendState,
    source: matrix_sdk::ruma::events::room::MediaSource,
    thumbnail: Option<&crate::media::ThumbnailRequest>,
) -> Result<crate::media::TransferInfo, String> {
    let (client, session) = media_session(state)?;
    let request = crate::media::request_for(source, thumbnail)?;
    let media = client.media();
    let data = tokio::time::timeout(Duration::from_secs(60), media.get_media_content(&request, true))
        .await
        .map_err(|_| "media download timed out".to_string())?
        .map_err(|e| format!("media download: {e}"))?;
    // Hold the generation check through insertion, so logout cannot miss the new handle.
    let inner = inner_of(state)?;
    if inner.generation != session {
        return Err("stale session: the download finished after a session change".to_string());
    }
    state.media.open_download(session, data)
}

pub fn backend_media_read(state: &BackendState, handle: u64, offset: u64, length: u64) -> Result<crate::media::Chunk, String> {
    let (_, session) = media_session(state)?;
    state.media.read(session, handle, offset, length)
}

pub fn backend_media_close(state: &BackendState, handle: u64) -> Result<(), String> {
    let (_, session) = media_session(state)?;
    state.media.close(session, handle)
}

pub fn backend_media_upload_begin(state: &BackendState, mimetype: &str, size: u64) -> Result<crate::media::TransferInfo, String> {
    let inner = inner_of(state)?;
    check_expected_session(&inner)?;
    if inner.client.is_none() {
        return Err("backend not started".to_string());
    }
    state.media.open_upload(inner.generation, mimetype, size)
}

pub fn backend_media_upload_append(state: &BackendState, handle: u64, offset: u64, data: &str) -> Result<u64, String> {
    let (_, session) = media_session(state)?;
    state.media.append(session, handle, offset, data)
}

/// Sends a complete upload. `encrypt` (for an encrypted room) encrypts it
/// first and answers the `file` object for the event; otherwise the `url`.
pub async fn backend_media_upload_finish(
    state: &BackendState,
    handle: u64,
    encrypt: bool,
) -> Result<serde_json::Value, String> {
    let (client, session) = media_session(state)?;
    let (mimetype, data) = state.media.finish_upload(session, handle)?;
    if encrypt {
        let mut reader = std::io::Cursor::new(data);
        let file = client
            .upload_encrypted_file(&mut reader)
            .await
            .map_err(|e| format!("media upload: {e}"))?;
        Ok(serde_json::json!({ "file": file }))
    } else {
        let mime: mime::Mime = mimetype.parse().map_err(|_| format!("invalid mimetype {mimetype:?}"))?;
        let response = client
            .media()
            .upload(&mime, data, None)
            .await
            .map_err(|e| format!("media upload: {e}"))?;
        Ok(serde_json::json!({ "url": response.content_uri }))
    }
}

/// Sends any message-like event (an image, a file, a voice message …) with
/// the page's content, encrypted in an encrypted room. `txn_id` makes a retry
/// the same send, so a retried upload never posts its message twice.
pub async fn backend_send_event(
    state: &BackendState,
    room_id: &str,
    event_type: &str,
    content: serde_json::Value,
    txn_id: Option<&str>,
) -> Result<String, String> {
    if !content.is_object() {
        return Err("content must be a JSON object".to_string());
    }
    let room = room_of(state, room_id)?;
    let send = room.send_raw(event_type, content);
    let send = match txn_id {
        Some(txn) if !txn.is_empty() => send.with_transaction_id(txn.into()),
        _ => send,
    };
    let response = send.await.map_err(|e| format!("send: {e}"))?;
    Ok(response.event_id.to_string())
}

/// Creates the account's cross-signing identity. If the server requires UIA,
/// the retry sends the password and the session from the first challenge.
pub async fn backend_bootstrap_cross_signing(
    state: &BackendState,
    auth: Option<crate::devices::DeviceAuth>,
) -> Result<serde_json::Value, CommandError> {
    let _lifecycle = state.lifecycle.lock().await;
    let client = client_of(state)?;
    let user = client.user_id().ok_or_else(|| "backend not started".to_string())?;
    let encryption = client.encryption();
    let pending = inner_of(state)?.cross_signing_session.clone();
    if let Some(auth) = &auth {
        if pending.is_none() || auth.session != pending {
            return Err(ApiFailure::new("unknown", "Start cross-signing authentication again", true).into());
        }
    } else {
        // A previous attempt can leave a local cross-signing identity before
        // the server accepts its keys. Check the server even after a restart.
        use matrix_sdk::ruma::api::client::keys::get_keys::v3::Request;
        let mut query = Request::new();
        query.device_keys.insert(user.to_owned(), Vec::new());
        let keys = client.send(query).await.map_err(|error| {
            ApiFailure::sdk("unknown", "Could not check the cross-signing keys", true, &error.into())
        })?;
        if keys.master_keys.contains_key(user) {
            inner_of(state)?.cross_signing_session = None;
            return Ok(serde_json::json!({ "bootstrapped": true }));
        }
        if !keys.failures.is_empty() {
            return Err(ApiFailure::new("unknown", "Could not check the cross-signing keys", true).into());
        }
    }
    // This reuses the SDK's locally created keys for each attempt, including the UIA retry.
    let auth_data = auth.as_ref().map(|auth| crate::devices::password_auth(user.as_str(), auth));
    let result = encryption.bootstrap_cross_signing(auth_data).await;
    match result {
        Ok(()) => {
            inner_of(state)?.cross_signing_session = None;
            Ok(serde_json::json!({ "bootstrapped": true }))
        }

        Err(error) => {
            if let Some(uia) = error
                .as_uiaa_response()
                .and_then(|info| crate::devices::uia_challenge(info, auth.as_ref()))
            {
                inner_of(state)?.cross_signing_session = uia["session"].as_str().map(str::to_owned);
                return Ok(serde_json::json!({ "uia": uia }));
            }
            Err(ApiFailure::sdk("unknown", "Could not set up cross-signing", false, &error).into())
        }
    }
}

/// Test seam for the protocol tests: installs a sync feed without a client,
/// so `backend_wait_sync` blocks on it the way it does on a live session.
#[cfg(test)]
pub(crate) fn install_test_feed(state: &BackendState) -> Arc<SyncFeed> {
    let feed = Arc::new(SyncFeed::default());
    inner_of(state).expect("state").sync_feed = Some(feed.clone());
    feed
}

/// Test seam: runs the state on a ready-made client (the device tests'
/// mock homeserver), without a store directory or sync task.
#[cfg(test)]
pub(crate) fn install_test_client(state: &BackendState, client: Client) {
    inner_of(state).expect("state").client = Some(client);
}

/// Stops the running session for a process exit (stdin EOF, SIGTERM): the
/// sync task is aborted and awaited, pending `backend_wait_sync` callers get
/// `{"stopped": true}`, and the client is dropped so the sqlite store is
/// closed. Unlike [`backend_logout`] nothing is deleted — the session is
/// restored on the next start. Waits up to `grace` for a login, restore or
/// logout in progress to finish first, so an exit does not cut a store
/// creation in half when it can avoid it.
pub async fn shutdown(state: &BackendState, grace: Duration) {
    let _lifecycle = tokio::time::timeout(grace, state.lifecycle.lock()).await.ok();
    let _ = stop_running(state).await;
}

/// The automated acceptance test of the documented Mac acceptance
/// (docs/rust-backend.md): three phases, each a separate `cargo test` process
/// (= an app restart), against a real Synapse homeserver and the real macOS
/// Keychain. See `.github/workflows/backend-acceptance.yml`.
#[cfg(test)]
#[path = "backend_acceptance.rs"]
mod backend_acceptance;

#[cfg(test)]
#[path = "account_tests.rs"]
mod account_tests;

#[cfg(test)]
#[path = "account_settings_tests.rs"]
mod account_settings_tests;

#[cfg(test)]
#[path = "session_tools_tests.rs"]
mod session_tools_tests;

#[cfg(test)]
#[path = "directory_tests.rs"]
mod directory_tests;

#[cfg(test)]
#[path = "moderation_tests.rs"]
mod moderation_tests;

#[cfg(test)]
mod tests {
    mod presence;
    mod room_tools;
    mod threads;

    use super::*;
    use serde_json::{json, Value};
    use std::sync::atomic::AtomicU32;

    // --- homeserver normalisation and user id canonicalisation ----------------------

    #[test]
    fn homeserver_normalisation_is_stable_and_canonical() {
        // Scheme, host case, default port and trailing slash do not matter.
        assert_eq!(
            normalize_homeserver("https://matrix.org").unwrap(),
            "https://matrix.org"
        );
        assert_eq!(normalize_homeserver("matrix.org").unwrap(), "https://matrix.org");
        assert_eq!(
            normalize_homeserver("https://Matrix.ORG").unwrap(),
            "https://matrix.org"
        );
        assert_eq!(
            normalize_homeserver("https://matrix.org/").unwrap(),
            "https://matrix.org"
        );
        assert_eq!(
            normalize_homeserver("https://matrix.org:443").unwrap(),
            "https://matrix.org"
        );
        assert_eq!(
            normalize_homeserver("http://localhost:80/").unwrap(),
            "http://localhost"
        );
        // An explicit non-default port matters.
        assert_eq!(
            normalize_homeserver("http://localhost:1").unwrap(),
            "http://localhost:1"
        );
        assert_eq!(
            normalize_homeserver("https://matrix.org:8443").unwrap(),
            "https://matrix.org:8443"
        );
        // The two ids that used to slug to the same directory keep distinct
        // normalised homeservers only when the servers differ.
        assert_ne!(
            normalize_homeserver("https://hs.example").unwrap(),
            normalize_homeserver("https://other.example").unwrap()
        );
        // Garbage is an error, not a silent key.
        assert!(normalize_homeserver("https://").is_err());
        assert!(normalize_homeserver("").is_err());
    }

    #[test]
    fn user_id_canonicalisation_keeps_localpart_case_and_requires_a_server() {
        assert_eq!(canonical_user_id("@alice:example.com").unwrap(), "@alice:example.com");
        // Server names are case-insensitive: lowercased.
        assert_eq!(canonical_user_id("@alice:Example.COM").unwrap(), "@alice:example.com");
        // Localparts are case-sensitive: `@Alice` and `@alice` are different
        // accounts and must get different keys.
        assert_eq!(canonical_user_id("@Alice:example.com").unwrap(), "@Alice:example.com");
        assert_ne!(
            canonical_user_id("@Alice:example.com").unwrap(),
            canonical_user_id("@alice:example.com").unwrap()
        );
        // A bare localpart does not say which server the account lives on.
        assert!(canonical_user_id("alice").is_err());
        assert!(canonical_user_id("@alice").is_err());
        assert!(canonical_user_id("@alice:").is_err());
        assert!(canonical_user_id("").is_err());
        // Canonicalisation is idempotent (login stores the canonical form).
        let canonical = canonical_user_id("@alice:example.com").unwrap();
        assert_eq!(canonical_user_id(&canonical).unwrap(), canonical);
    }

    // --- store directory naming -------------------------------------------------

    #[test]
    fn store_dir_name_keys_by_homeserver_and_full_user_id() {
        // The same account typed differently (scheme, server case, trailing
        // slash) lands on the same directory.
        let key = |hs: &str, user: &str| {
            store_dir_name(&normalize_homeserver(hs).unwrap(), &canonical_user_id(user).unwrap())
        };
        assert_eq!(
            key("https://matrix.org", "@alice:matrix.org"),
            key("matrix.org", "@alice:MATRIX.ORG")
        );
        // Two accounts on one homeserver never collide.
        assert_ne!(
            key("matrix.org", "@alice:matrix.org"),
            key("matrix.org", "@bob:matrix.org")
        );
    }

    #[test]
    fn store_dir_names_do_not_collide_when_slugs_do() {
        let key = |hs: &str, user: &str| {
            store_dir_name(&normalize_homeserver(hs).unwrap(), &canonical_user_id(user).unwrap())
        };
        // The original bug: `-` and `_` both slugged to `_`, so both accounts
        // shared one directory and one Keychain entry.
        assert_ne!(key("https://hs", "@alice-bob:hs"), key("https://hs", "@alice_bob:hs"));
        // Case differences in the localpart are different accounts too.
        assert_ne!(key("https://hs", "@Alice:hs"), key("https://hs", "@alice:hs"));
        // And the same account on two servers is two stores.
        assert_ne!(key("https://hs", "@alice:hs"), key("https://other", "@alice:other"));
        // The name stays human-readable for debugging: slug prefix + hash.
        let name = key("https://hs", "@alice-bob:hs");
        assert!(name.starts_with("https___hs-alice_bob"), "unexpected name {name}");
        assert_eq!(
            name.rsplit('-').next().unwrap().len(),
            32,
            "the hash is 16 bytes of hex"
        );
        // And the hash really is over homeserver + full user id: `@alice.bob`
        // and `@alice-bob` slug to the same prefix but hash differently.
        assert_ne!(name, key("https://hs", "@alice.bob:hs"));
    }

    #[test]
    fn store_dir_at_requires_a_full_user_id() {
        let base = temp_dir("store-dir-at");
        let dir = store_dir_at(&base, "https://hs", "@alice:hs").expect("a full user id works");
        assert!(dir.starts_with(&base.join("backend")));
        assert!(dir.exists() == false, "the directory is not created here");
        // A bare localpart cannot name the store: error, nothing created.
        assert!(store_dir_at(&base, "https://hs", "alice").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn passphrase_is_random_hex() {
        let a = new_store_passphrase();
        let b = new_store_passphrase();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    // --- login request and session store lifecycle ---------------------------------

    /// A unique, empty temporary directory.
    pub(super) fn temp_dir(tag: &str) -> PathBuf {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let slot = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("diddy-backend-{tag}-{}-{slot}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("a temporary directory");
        dir
    }

    fn stored_session(user_id: &str, device_id: &str) -> StoredSession {
        StoredSession {
            homeserver: "https://matrix.org".to_owned(),
            user_id: user_id.to_owned(),
            device_id: device_id.to_owned(),
        }
    }

    #[test]
    fn password_login_request_carries_identifier_password_and_device_name() {
        let request = password_login_request("alice", "s3cret", "Diddy test device");
        // The server creates the device: no device id is preset. The store
        // directory is keyed by the user id from the response instead.
        assert!(request.device_id.is_none());
        assert_eq!(
            request.initial_device_display_name.as_deref(),
            Some("Diddy test device")
        );
        // Same identifier form as `MatrixAuth::login_username`: a typed
        // localpart or a full user id, never a third-party id.
        match &request.login_info {
            LoginInfo::Password(password) => {
                assert_eq!(password.password, "s3cret");
                assert_eq!(
                    password.identifier,
                    Some(UserIdentifier::UserIdOrLocalpart("alice".to_owned()))
                );
            }
            other => panic!("expected a password login, got {other:?}"),
        }
    }

    #[test]
    fn replaced_store_dirs_only_deletes_provable_accounts() {
        let base = temp_dir("replaced");
        // `stored_session` writes sessions for https://matrix.org.
        let hs = "https://matrix.org";
        let alice = "@alice:matrix.org";
        let canonical = base.join("canonical");
        let leftover = base.join("leftover");
        let other_user = base.join("other-user");
        let wrong_server = base.join("wrong-server");
        let empty = base.join("empty");
        let missing = base.join("missing");
        for dir in [&canonical, &leftover, &other_user, &wrong_server, &empty] {
            std::fs::create_dir_all(dir).unwrap();
        }
        write_session(&canonical, &stored_session(alice, "DEV1")).unwrap();
        write_session(&leftover, &stored_session(alice, "DEV0")).unwrap();
        write_session(&other_user, &stored_session("@bob:example.com", "DEV2")).unwrap();
        // Same user id, but a session.json from a *different* homeserver.
        let mut foreign = stored_session(alice, "DEV3");
        foreign.homeserver = "https://other.org".to_owned();
        write_session(&wrong_server, &foreign).unwrap();

        // The canonical directory holds this account's session: it goes. A
        // leftover of the same account goes too — one user must not end up
        // with two stores.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&leftover), alice, hs),
            vec![canonical.clone(), leftover.clone()]
        );
        // Another user's store survives; a same-user store on another server
        // is not provably this account's and survives too.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&other_user), alice, hs),
            vec![canonical.clone()]
        );
        assert!(replaced_store_dirs(&wrong_server, None, alice, hs).is_empty());
        // A previous session that *is* the canonical directory is listed once.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&canonical), alice, hs),
            vec![canonical.clone()]
        );
        // No previous session: the canonical one alone.
        assert_eq!(
            replaced_store_dirs(&canonical, None, alice, hs),
            vec![canonical.clone()]
        );
        // A directory with no session.json is never deleted for a path match
        // alone; a missing one is listed (the deletion tolerates it).
        assert!(replaced_store_dirs(&empty, None, alice, hs).is_empty());
        assert_eq!(replaced_store_dirs(&missing, None, alice, hs), vec![missing.clone()]);

        for dir in [&canonical, &leftover, &other_user, &wrong_server, &empty, &missing] {
            let _ = std::fs::remove_dir_all(dir);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn session_matches_checks_user_id_and_homeserver() {
        let base = temp_dir("session-matches");
        let dir = base.join("store");
        std::fs::create_dir_all(&dir).unwrap();
        write_session(&dir, &stored_session("@alice:example.com", "DEV1")).unwrap();
        // The stored session says matrix.org; matching is canonical/normalised.
        // The user id argument is the canonical one (as every caller passes);
        // the homeserver argument may be typed any way and is normalised.
        assert!(session_matches(&dir, "@alice:example.com", "https://matrix.org"));
        assert!(session_matches(&dir, "@alice:example.com", "Matrix.ORG/"));
        // A different user, a different server, or no session: no match.
        assert!(!session_matches(&dir, "@bob:example.com", "https://matrix.org"));
        assert!(!session_matches(&dir, "@alice:example.com", "https://other.org"));
        assert!(!session_matches(
            &base.join("nowhere"),
            "@alice:example.com",
            "https://matrix.org"
        ));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn remove_session_store_deletes_the_directory_and_the_secrets() {
        let dir = temp_dir("cleanup");
        std::fs::write(dir.join("matrix-sdk-state.sqlite3"), b"store").unwrap();
        write_session(&dir, &stored_session("@alice:example.com", "DEV1")).unwrap();
        let secrets = SecretStore::new(dir.clone());
        secrets
            .save(&SessionSecrets {
                access_token: "tok".to_owned(),
                refresh_token: None,
                store_passphrase: "0123456789abcdef".repeat(4),
            })
            .expect("the secrets save");

        remove_session_store(&dir).await.expect("a store directory can be removed");
        assert!(!dir.exists(), "the directory is gone");
        // The secrets went with it: the Keychain entry on macOS, the
        // `secrets.json` file (which lived inside the removed directory)
        // everywhere else.
        assert_eq!(SecretStore::new(dir.clone()).load(), None);
        // Removing a store that is not there is not an error.
        remove_session_store(&dir).await.expect("a missing directory is fine");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "current_thread")]
    async fn removing_a_store_yields_while_another_task_holds_a_file_open() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = temp_dir("locked-store");
        let file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .share_mode(0)
            .open(dir.join("locked.sqlite"))
            .expect("create a file without sharing delete access");
        let release = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            drop(file);
        });

        let result = remove_session_store(&dir).await;
        release.await.expect("the task releases its file");
        result.expect("the store is removed after the file closes");
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn a_store_tied_to_one_passphrase_cannot_be_opened_with_another() {
        let dir = temp_dir("passphrase");
        // Building a store writes a `cipher` row encrypted with the passphrase
        // (`get_or_create_store_cipher`), so the store can only ever be opened
        // with that same passphrase. This is the orphan store a failed login
        // used to leave behind: its passphrase was never saved, so every later
        // login for the user failed while building the client — forever.
        drop(
            build_client("http://localhost:1", &dir, "passphrase-a")
                .await
                .expect("a fresh store builds"),
        );

        let error = build_client("http://localhost:1", &dir, "passphrase-b")
            .await
            .expect_err("a wrong passphrase cannot open the store");
        assert!(
            store_is_unusable(&error),
            "a wrong passphrase is a store error, so the session is dropped: {error}"
        );
        // And it fails on the cipher, not on something incidental (a locked
        // database would also be a `SqliteStore` error).
        assert!(
            error.to_string().contains("cipher"),
            "the store cipher rejects the wrong passphrase: {error}"
        );

        // The store is not corrupt: the right passphrase still opens it.
        drop(
            build_client("http://localhost:1", &dir, "passphrase-a")
                .await
                .expect("the right passphrase opens the store"),
        );

        // Removing the store makes the directory usable from scratch again.
        remove_session_store(&dir).await.expect("the store is removed");
        assert!(!dir.exists());
        drop(
            build_client("http://localhost:1", &dir, "passphrase-c")
                .await
                .expect("a fresh store builds"),
        );
        remove_session_store(&dir).await.unwrap();
    }

    #[tokio::test]
    async fn a_build_failure_that_is_not_the_store_keeps_the_session() {
        // An unparsable homeserver URL fails the build as well, but says
        // nothing about the store: `backend_restore` must keep it.
        let error = client_builder("not a url").build().await.unwrap_err();
        assert!(!store_is_unusable(&error), "a bad URL is not a store problem: {error}");
    }

    #[tokio::test]
    async fn the_login_client_has_no_store_and_writes_nothing() {
        let dir = temp_dir("login-client");
        // A client without a sqlite store creates no files — that is what keeps
        // a failed login from leaving an encrypted store behind.
        drop(
            build_login_client("http://localhost:1")
                .await
                .expect("builds without network"),
        );
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            0,
            "a storeless client writes nothing"
        );
        // The persistent client on the very same directory does write its
        // stores: the difference the login flow relies on.
        drop(
            build_client("http://localhost:1", &dir, "passphrase")
                .await
                .expect("a store builds"),
        );
        assert!(std::fs::read_dir(&dir).unwrap().count() > 0, "the sqlite stores appear");
        remove_session_store(&dir).await.unwrap();
    }

    // --- join `via` selection ----------------------------------------------------

    #[test]
    fn join_via_alias_uses_own_server_room_id_uses_its_own() {
        let alias = RoomOrAliasId::parse("#diddy:example.com").unwrap();
        assert_eq!(
            join_via_servers(&alias, Some(&matrix_sdk::ruma::server_name!("matrix.org"))),
            vec![matrix_sdk::ruma::server_name!("matrix.org").to_owned()]
        );
        // A room id keeps its own server, never the account's.
        let room = RoomOrAliasId::parse("!abc:other.org").unwrap();
        assert_eq!(
            join_via_servers(&room, Some(&matrix_sdk::ruma::server_name!("matrix.org"))),
            vec![matrix_sdk::ruma::server_name!("other.org").to_owned()]
        );
        // A room id without a server part gets no `via` at all.
        let room_no_server = RoomOrAliasId::parse("!abc").unwrap();
        assert!(join_via_servers(&room_no_server, Some(&matrix_sdk::ruma::server_name!("matrix.org"))).is_empty());
    }

    // --- auth error detection ------------------------------------------------------

    #[test]
    fn auth_errors_are_recognised() {
        use matrix_sdk::ruma::api::client::error::{ErrorBody, StandardErrorBody};
        // A client without session tokens (e.g. a soft logout the app never handled).
        assert!(is_auth_error(&matrix_sdk::Error::AuthenticationRequired));
        // The server rejects the token: `M_UNKNOWN_TOKEN` over HTTP 401.
        let client_error = matrix_sdk::ruma::api::client::Error::new(
            "401".parse().unwrap(),
            ErrorBody::Standard(StandardErrorBody::new(
                ErrorKind::UnknownToken { soft_logout: false },
                "Invalid token".to_owned(),
            )),
        );
        let http_error = matrix_sdk::Error::Http(Box::new(matrix_sdk::HttpError::Api(Box::new(
            matrix_sdk::ruma::api::error::FromHttpResponseError::Server(matrix_sdk::RumaApiError::ClientApi(
                client_error,
            )),
        ))));
        assert!(is_auth_error(&http_error));
        // Anything else keeps retrying.
        assert!(!is_auth_error(&matrix_sdk::Error::Io(std::io::Error::other("disk"))));
    }

    // --- sync feed and wait behaviour ----------------------------------------------

    #[tokio::test]
    async fn wait_returns_queued_deltas_first() {
        let feed = SyncFeed::default();
        feed.push(json!({ "seq": 1 }));
        feed.push(json!({ "seq": 2 }));
        let ceiling = Duration::from_secs(60);
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "seq": 1 }));
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "seq": 2 }));
    }

    #[tokio::test]
    async fn wait_times_out_with_idle() {
        let feed = SyncFeed::default();
        let delta = wait_sync(&feed, Duration::from_millis(80)).await.unwrap();
        assert_eq!(delta, json!({ "idle": true }));
    }

    #[tokio::test]
    async fn wait_drains_the_queue_before_reporting_stopped() {
        let feed = SyncFeed::default();
        feed.push(json!({ "seq": 1 }));
        feed.stop();
        let ceiling = Duration::from_secs(60);
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "seq": 1 }));
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "stopped": true }));
        // Still stopped: every later call ends immediately.
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "stopped": true }));
    }

    #[tokio::test]
    async fn stop_wakes_a_blocked_waiter() {
        let feed = Arc::new(SyncFeed::default());
        let waiting_feed = feed.clone();
        let waiter = tokio::spawn(async move { wait_sync(&waiting_feed, Duration::from_secs(60)).await });
        // Let the waiter register before stopping it.
        tokio::time::sleep(Duration::from_millis(50)).await;
        feed.stop();
        let delta = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("waiter wakes on stop")
            .unwrap()
            .unwrap();
        assert_eq!(delta, json!({ "stopped": true }));
    }

    #[tokio::test]
    async fn push_wakes_a_blocked_waiter() {
        let feed = Arc::new(SyncFeed::default());
        let waiting_feed = feed.clone();
        let waiter = tokio::spawn(async move { wait_sync(&waiting_feed, Duration::from_secs(60)).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        feed.push(json!({ "seq": 7 }));
        let delta = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("waiter wakes on push")
            .unwrap()
            .unwrap();
        assert_eq!(delta, json!({ "seq": 7 }));
    }

    // --- stop_running ----------------------------------------------------------------

    #[tokio::test]
    async fn stop_running_stops_feed_and_returns_client_and_dir() {
        let state = BackendState::default();
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .build()
            .await
            .expect("a client builds without network");
        let feed = Arc::new(SyncFeed::default());
        {
            let mut inner = state.inner.lock().unwrap();
            inner.client = Some(client);
            inner.sync_feed = Some(feed.clone());
            inner.store_dir = Some(PathBuf::from("/tmp/diddy-store-test"));
        }
        let (returned_client, returned_dir) = stop_running(&state).await.expect("no poison");
        assert!(returned_client.is_some());
        assert_eq!(returned_dir, Some(PathBuf::from("/tmp/diddy-store-test")));
        let inner = state.inner.lock().unwrap();
        assert!(inner.client.is_none());
        assert!(inner.sync_feed.is_none());
        assert!(inner.store_dir.is_none());
        assert!(feed.is_stopped());
    }

    #[tokio::test]
    async fn stop_running_awaits_the_sync_task_before_returning() {
        // `abort()` only *requests* cancellation: until the task reaches its
        // next await point it may still touch the store. `stop_running`
        // awaits the JoinHandle, so once it returns the task is finished.
        let state = BackendState::default();
        let ticks = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let task_ticks = ticks.clone();
        let task = tokio::spawn(async move {
            loop {
                task_ticks.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
            }
        });
        {
            let mut inner = state.inner.lock().unwrap();
            inner.sync_task = Some(task);
        }
        // Give the task time to start (the runtime may not have polled it yet).
        for _ in 0..500 {
            if ticks.load(Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(ticks.load(Ordering::SeqCst) > 0, "the task ran at all");
        let _ = stop_running(&state).await.expect("no poison");
        let after_stop = ticks.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            ticks.load(Ordering::SeqCst),
            after_stop,
            "the sync task is finished when stop_running returns"
        );
    }

    #[tokio::test]
    async fn sync_loop_ends_when_its_feed_is_stopped() {
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .build()
            .await
            .expect("a client builds without network");
        let feed = Arc::new(SyncFeed::default());
        feed.stop();
        let task = start_sync(client, feed.clone());
        for _ in 0..50 {
            if task.is_finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(task.is_finished(), "the loop ends on a stopped feed");
        assert!(pop_delta(&feed).unwrap().is_none(), "a stopped feed stays empty");
    }

    #[tokio::test]
    async fn sync_loop_queues_errors_and_ends_when_stopped() {
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .build()
            .await
            .expect("a client builds without network");
        let feed = Arc::new(SyncFeed::default());
        let task = start_sync(client, feed.clone());
        // Nothing listens on port 1: the first sync fails and the error is queued.
        let delta = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(delta) = pop_delta(&feed).unwrap() {
                    return delta;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("a sync error is queued");
        assert!(delta.get("error").is_some(), "the delta carries the error: {delta}");
        // The loop backs off, then notices the stopped feed and ends.
        feed.stop();
        for _ in 0..500 {
            if task.is_finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(task.is_finished(), "the loop ends once its feed is stopped");
    }

    // --- event summarizing and ordering -----------------------------------------------

    fn message(event_id: &str) -> MessageSummary {
        MessageSummary {
            event_id: event_id.to_owned(),
            sender: "@a:e".to_owned(),
            event_type: "m.room.message".to_owned(),
            msgtype: Some("m.text".to_owned()),
            body: Some(event_id.to_owned()),
            timestamp_ms: None,
            utd: false,
            formatted_body: None,
            relation: None,
            redacted: false,
            state_key: None,
            txn_id: None,
            media: None,
            thread: None,
            new_content: None,
            redacts: None,
        }
    }

    #[test]
    fn summaries_carry_edit_content_and_redaction_targets() {
        let edit = summarize_value(
            &json!({
                "type": "m.room.message",
                "content": {
                    "body": "* fallback",
                    "m.new_content": { "msgtype": "m.text", "body": "actual edit" }
                }
            }),
            Some(1),
            false,
        );
        assert_eq!(json!(edit)["newContent"]["body"], "actual edit");

        for event in [
            json!({ "type": "m.room.redaction", "redacts": "$old", "content": {} }),
            json!({ "type": "m.room.redaction", "content": { "redacts": "$old" } }),
        ] {
            let redaction = summarize_value(&event, Some(2), false);
            assert_eq!(json!(redaction)["redacts"], "$old");
        }
    }

    #[test]
    fn a_thread_root_carries_the_servers_reply_count() {
        let root = summarize_value(
            &json!({
                "event_id": "$root", "sender": "@a:hs", "type": "m.room.message",
                "content": { "msgtype": "m.text", "body": "start" },
                "unsigned": { "m.relations": { "m.thread": {
                    "count": 3, "current_user_participated": true,
                    "latest_event": { "sender": "@b:hs", "origin_server_ts": 99 }
                } } }
            }),
            Some(5),
            false,
        );
        assert_eq!(
            root.thread,
            Some(ThreadSummary {
                count: 3,
                participated: true,
                latest_sender: Some("@b:hs".to_owned()),
                latest_ts: Some(99),
            })
        );
        let plain = summarize_value(
            &json!({ "event_id": "$p", "sender": "@a:hs", "type": "m.room.message",
                     "content": { "body": "x" }, "unsigned": { "m.relations": {} } }),
            None,
            false,
        );
        assert_eq!(plain.thread, None);
        let reply = summarize_value(
            &json!({
                "event_id": "$r", "sender": "@b:hs", "type": "m.room.message",
                "content": { "body": "re", "m.relates_to": {
                    "rel_type": "m.thread", "event_id": "$root", "is_falling_back": true,
                    "m.in_reply_to": { "event_id": "$root" } } }
            }),
            None,
            false,
        );
        let relation = reply.relation.expect("a relation");
        assert_eq!(relation.rel_type.as_deref(), Some("m.thread"));
        assert_eq!(relation.is_falling_back, Some(true));
    }

    #[test]
    fn summaries_carry_relations_redaction_state_key_and_txn_id() {
        let edit = summarize_value(
            &json!({
                "event_id": "$e", "sender": "@a:hs", "type": "m.room.message",
                "content": {
                    "msgtype": "m.text", "body": "* fixed", "formatted_body": "<b>fixed</b>",
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$orig" }
                },
                "unsigned": { "transaction_id": "diddy-1" }
            }),
            Some(5),
            false,
        );
        assert_eq!(edit.formatted_body.as_deref(), Some("<b>fixed</b>"));
        assert_eq!(edit.txn_id.as_deref(), Some("diddy-1"));
        let relation = edit.relation.expect("a relation");
        assert_eq!(relation.rel_type.as_deref(), Some("m.replace"));
        assert_eq!(relation.event_id.as_deref(), Some("$orig"));

        let reaction = summarize_value(
            &json!({ "event_id": "$r", "sender": "@b:hs", "type": "m.reaction",
                "content": { "m.relates_to": { "rel_type": "m.annotation", "event_id": "$e", "key": "👍" } } }),
            None,
            false,
        );
        assert_eq!(reaction.relation.unwrap().key.as_deref(), Some("👍"));

        let reply = summarize_value(
            &json!({ "event_id": "$p", "sender": "@b:hs", "type": "m.room.message",
                "content": { "body": "yes", "m.relates_to": { "m.in_reply_to": { "event_id": "$e" } } } }),
            None,
            false,
        );
        assert_eq!(reply.relation.unwrap().in_reply_to.as_deref(), Some("$e"));

        let redacted = summarize_value(
            &json!({ "event_id": "$x", "sender": "@a:hs", "type": "m.room.message", "content": {},
                "unsigned": { "redacted_because": { "type": "m.room.redaction" } } }),
            None,
            false,
        );
        assert!(redacted.redacted);
        assert!(redacted.relation.is_none());

        let member = summarize_value(
            &json!({ "event_id": "$m", "sender": "@a:hs", "type": "m.room.member", "state_key": "@a:hs",
                "content": { "membership": "join" } }),
            None,
            false,
        );
        assert_eq!(member.state_key.as_deref(), Some("@a:hs"));
        let encoded = serde_json::to_value(&member).unwrap();
        // Absent extras stay out of the JSON, so stage-1 pages see the same shape as before.
        assert!(encoded.get("relation").is_none() && encoded.get("txnId").is_none());
        assert_eq!(encoded["redacted"], false);
    }

    #[test]
    fn room_keys_deltas_name_each_room_once() {
        assert_eq!(
            room_keys_delta(["!a:hs", "!b:hs", "!a:hs"].into_iter()),
            Some(json!({ "roomKeys": ["!a:hs", "!b:hs"] }))
        );
        assert_eq!(room_keys_delta(std::iter::empty()), None);
    }

    #[test]
    fn chronological_reverses_to_timeline_order() {
        // Backward pagination hands out newest first.
        let newest_first = vec![message("$c"), message("$b"), message("$a")];
        let ordered = chronological(newest_first);
        let ids: Vec<&str> = ordered.iter().map(|m| m.event_id.as_str()).collect();
        assert_eq!(ids, ["$a", "$b", "$c"]);
    }

    #[test]
    fn summarize_fields_reads_the_content() {
        let content = json!({ "msgtype": "m.text", "body": "hi" });
        let summary = summarize_fields(
            "$e:e",
            "@a:e",
            "m.room.message",
            Some(&content),
            Some(1700000000000),
            false,
        );
        assert_eq!(summary.event_id, "$e:e");
        assert_eq!(summary.sender, "@a:e");
        assert_eq!(summary.event_type, "m.room.message");
        assert_eq!(summary.msgtype.as_deref(), Some("m.text"));
        assert_eq!(summary.body.as_deref(), Some("hi"));
        assert_eq!(summary.timestamp_ms, Some(1700000000000));
        assert!(!summary.utd);

        // Missing or non-string fields stay null; UTD events are flagged.
        let odd = json!({ "body": 42 });
        let summary = summarize_fields("$x:e", "@b:e", "m.room.message", Some(&odd), None, true);
        assert_eq!(summary.msgtype, None);
        assert_eq!(summary.body, None);
        assert_eq!(summary.timestamp_ms, None);
        assert!(summary.utd);

        // No content at all (e.g. a redaction) is fine.
        let summary = summarize_fields("$y:e", "@c:e", "m.room.redaction", None, None, false);
        assert_eq!(summary.body, None);
    }

    // --- secrets file fallback -----------------------------------------------------------

    #[test]
    fn secrets_file_roundtrip_and_removal() {
        let dir = temp_dir("secrets");
        let store = SecretStore::new(dir.clone());
        assert_eq!(store.load(), None);

        let secrets = SessionSecrets {
            access_token: "syt_token".to_owned(),
            refresh_token: Some("rft_token".to_owned()),
            store_passphrase: "0123456789abcdef".repeat(4),
        };
        store.save(&secrets).unwrap();
        // macOS reads the Keychain entry (or the file when the Keychain is
        // unavailable); other targets read the file. Either way the roundtrip
        // works and `delete` removes both storages.
        assert_eq!(store.load().unwrap(), secrets);

        store.delete();
        assert_eq!(store.load(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- the lifecycle core against a mock homeserver --------------------------------

    /// A minimal HTTP/1.1 stand-in for a homeserver. Login requests consume
    /// the queued responses in order. Other routes have default 200 responses
    /// unless a test provides a custom handler. Enough to drive
    /// the real [`run_login`]/[`run_logout`]/[`run_restore`] code — including
    /// the sqlite store build — without a real homeserver.
    pub(super) struct MockHomeserver {
        pub(super) url: String,
        stop: Arc<AtomicBool>,
        /// `METHOD path body` of every request, in order.
        requests: Arc<Mutex<Vec<String>>>,
    }

    impl MockHomeserver {
        fn start(login_responses: Vec<serde_json::Value>) -> Self {
            Self::with_routes(login_responses, |_, _, _| None)
        }

        fn with_responses(
            login_responses: Vec<Value>,
            response_override: impl Fn(&str) -> Option<Value> + Send + 'static,
        ) -> Self {
            Self::with_routes(login_responses, move |_, path, _| response_override(path).map(|value| (200, value)))
        }

        pub(super) fn with_routes(
            login_responses: Vec<Value>,
            route: impl Fn(&str, &str, &[u8]) -> Option<(u16, Value)> + Send + 'static,
        ) -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a free port");
            let port = listener.local_addr().expect("the port").port();
            listener.set_nonblocking(true).expect("nonblocking listener");
            let responses = Arc::new(Mutex::new(VecDeque::from(login_responses)));
            let stop = Arc::new(AtomicBool::new(false));
            let thread_stop = stop.clone();
            let thread_responses = responses;
            let requests = Arc::new(Mutex::new(Vec::new()));
            let thread_requests = requests.clone();
            std::thread::spawn(move || {
                while !thread_stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            // macOS/BSD hand out accepted sockets with the listener's O_NONBLOCK;
                            // a read racing the request would then see WouldBlock and answer `{}`.
                            stream.set_nonblocking(false).ok();
                            mock_serve_one(&mut stream, &thread_responses, &thread_requests, &route)
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                url: format!("http://127.0.0.1:{port}"),
                stop,
                requests,
            }
        }

        pub(super) fn requests(&self) -> Vec<String> {
            self.requests.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    impl Drop for MockHomeserver {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    fn mock_serve_one(
        stream: &mut std::net::TcpStream,
        responses: &Mutex<VecDeque<serde_json::Value>>,
        requests: &Mutex<Vec<String>>,
        route: &impl Fn(&str, &str, &[u8]) -> Option<(u16, Value)>,
    ) {
        use std::io::{Read, Write};
        stream.set_read_timeout(Some(Duration::from_millis(500))).ok();
        // Read the request head, then its body if a Content-Length is set, so
        // the client's write completes.
        let mut head: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break None,
                Ok(n) => {
                    head.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = head.windows(4).position(|w| w == b"\r\n\r\n") {
                        break Some(pos + 4);
                    }
                    if head.len() > 65536 {
                        break None;
                    }
                }
            }
        };
        let head_str = String::from_utf8_lossy(&head).into_owned();
        let path = head_str
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .unwrap_or("/")
            .to_owned();
        let method = head_str.split_whitespace().next().unwrap_or("?");
        let mut body = Vec::new();
        if let Some(end) = head_end {
            let content_length: usize = head_str
                .lines()
                .find(|line| line.to_ascii_lowercase().starts_with("content-length:"))
                .and_then(|line| line.split_once(':').map(|(_, value)| value.trim().to_owned()))
                .and_then(|value| value.parse().ok())
                .unwrap_or(0);
            body.extend_from_slice(&head[end..]);
            while body.len() < content_length {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => body.extend_from_slice(&chunk[..n]),
                }
            }
            requests
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!("{method} {path} {}", String::from_utf8_lossy(&body)));
        }
        let (status, response_body) = if let Some(response) = route(method, &path, &body) {
            response
        } else if path.contains("/login") {
            let response = responses
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pop_front()
                .unwrap_or_else(|| json!({}));
            (200, response)
        } else if path.contains("/versions") {
            // The SDK negotiates endpoint versions against this response.
            (200, json!({ "versions": ["v1.11"], "unstable_features": {} }))
        } else if path.contains("/sync") {
            // A minimal valid sync response: the sync loop keeps running.
            (200, json!({ "next_batch": "s_mock", "rooms": { "join": {}, "invite": {}, "leave": {} } }))
        } else {
            (200, json!({}))
        };
        let json = serde_json::to_string(&response_body).unwrap_or_default();
        let response = format!(
            "HTTP/1.1 {status} mock\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
            json.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
    }

    /// The login response the mock server sends: the three fields ruma
    /// requires, plus a refresh token so the session tokens are realistic.
    pub(super) fn login_response(user_id: &str, device_id: &str) -> serde_json::Value {
        json!({
            "user_id": user_id,
            "access_token": format!("tok-{device_id}"),
            "device_id": device_id,
            "refresh_token": format!("rft-{device_id}"),
        })
    }

    #[test]
    fn a_token_login_sends_the_token_and_asks_for_a_refresh_token() {
        let request = login_request(LoginMethod::Token { token: "sso-once" }, "Diddy");
        assert!(request.refresh_token);
        match &request.login_info {
            LoginInfo::Token(token) => assert_eq!(token.token, "sso-once"),
            other => panic!("expected a token login, got {other:?}"),
        }
        assert!(password_login_request("a", "pw", "d").refresh_token);
    }

    #[test]
    fn login_flows_list_types_and_sso_providers() {
        use matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType;
        let types: Vec<LoginType> = serde_json::from_value(json!([
            { "type": "m.login.password" },
            { "type": "m.login.sso", "identity_providers": [
                { "id": "oidc-github", "name": "GitHub" },
                { "id": "oidc-google", "name": "Google" }
            ]},
            { "type": "m.login.token" }
        ]))
        .unwrap();
        let flows = login_flows_of("https://hs.example".into(), &types);
        assert_eq!(flows.flows, ["m.login.password", "m.login.sso", "m.login.token"]);
        assert_eq!(
            flows.identity_providers,
            [
                IdentityProvider { id: "oidc-github".into(), name: "GitHub".into() },
                IdentityProvider { id: "oidc-google".into(), name: "Google".into() },
            ]
        );
    }

    #[tokio::test]
    async fn a_token_login_creates_the_session_like_a_password_login() {
        let mock = MockHomeserver::start(vec![login_response("@alice:example.com", "DEV-T1")]);
        let base = temp_dir("token-login");
        let state = BackendState::default();
        let info = backend_login_token(&state, &base, &mock.url, "loginToken123", "Diddy")
            .await
            .expect("token login");
        assert_eq!(info.user_id, "@alice:example.com");
        assert_eq!(info.session, 1);
        let login = mock
            .requests()
            .into_iter()
            .find(|r| r.starts_with("POST") && r.contains("/login"))
            .expect("a login request");
        assert!(login.contains("\"type\":\"m.login.token\""), "{login}");
        assert!(login.contains("\"refresh_token\":true"), "{login}");
        let dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();
        let metadata = std::fs::read_to_string(session_path(&dir)).unwrap();
        assert!(!metadata.contains("loginToken123"));
        let fields: Value = serde_json::from_str(&metadata).unwrap();
        assert_eq!(fields.as_object().unwrap().len(), 3);
        backend_logout(&state, true).await.expect("logout");
    }

    #[tokio::test]
    async fn authentication_errors_exclude_server_supplied_text_and_create_no_session() {
        let mock = MockHomeserver::with_routes(vec![], |method, path, _| {
            (method == "POST" && path.ends_with("/login")).then(|| (403, json!({
                "errcode": "M_FORBIDDEN",
                "error": "fixture-password fixture-one-time-token",
            })))
        });
        let base = temp_dir("private-login");
        let state = BackendState::default();
        let password = backend_login(&state, &base, &mock.url, "alice", "fixture-password", "Diddy")
            .await
            .unwrap_err();
        let sso = backend_login_token(&state, &base, &mock.url, "fixture-one-time-token", "Diddy")
            .await
            .unwrap_err();
        let password = serde_json::to_value(password).unwrap();
        assert_eq!(serde_json::to_value(sso).unwrap(), password);
        assert_eq!(password, json!({
            "code": "auth_failed",
            "message": "The homeserver rejected the login",
            "retryable": false,
            "status": 403,
            "errcode": "M_FORBIDDEN",
        }));
        assert!(!base.join("backend").exists());
    }

    #[tokio::test]
    async fn recovery_errors_exclude_server_supplied_text_and_existing_secret_storage_is_kept() {
        let mock = MockHomeserver::with_routes(vec![], |method, path, _| {
            if method == "GET" && path.ends_with("/m.secret_storage.default_key") {
                Some((200, json!({ "key": "fixture-key-id" })))
            } else if method == "GET" && path.ends_with("/m.secret_storage.key.fixture-key-id") {
                Some((403, json!({ "errcode": "M_FORBIDDEN", "error": "fixture-private-recovery-key" })))
            } else {
                None
            }
        });
        let client = build_login_client(&mock.url).await.unwrap();
        client.restore_session(MatrixSession {
            meta: SessionMeta {
                user_id: "@alice:example.com".try_into().unwrap(),
                device_id: "DEV".into(),
            },
            tokens: SessionTokens { access_token: "fixture-access-token".to_owned(), refresh_token: None },
        }).await.unwrap();
        let state = BackendState::default();
        install_test_client(&state, client);
        let error = backend_recover(&state, "fixture-private-recovery-key").await.unwrap_err();
        let error = serde_json::to_value(error).unwrap();
        assert_eq!(error["message"], "Could not unlock secret storage");
        assert_eq!(error["status"], 403);
        assert_eq!(error["errcode"], "M_FORBIDDEN");
        assert!(!error.to_string().contains("fixture-private-recovery-key"));
        let error = backend_enable_recovery(&state, Some("fixture-private-recovery-key")).await.unwrap_err();
        assert_eq!(serde_json::to_value(error).unwrap()["message"], "Secret storage already exists");
        assert!(!mock.requests().iter().any(|request| request.starts_with("PUT")));
    }

    #[tokio::test]
    async fn soft_logout_reauthenticates_only_the_saved_device_and_keeps_its_keys() {
        let user = "@alice:example.com";
        let device = "DEV";
        let mut renewed = login_response(user, device);
        renewed["access_token"] = json!("renewed-access-token");
        renewed["refresh_token"] = json!("renewed-refresh-token");
        let expired = Arc::new(AtomicBool::new(true));
        let sync_expired = expired.clone();
        let mock = MockHomeserver::with_routes(
            vec![
                login_response(user, device),
                login_response("@other:example.com", device),
                login_response(user, "WRONG-DEVICE"),
                renewed,
            ],
            move |_, path, _| {
                if path.contains("/sync") && sync_expired.load(Ordering::SeqCst) {
                    return Some((401, json!({"errcode": "M_UNKNOWN_TOKEN", "error": "expired", "soft_logout": true})));
                }
                if path.ends_with("/refresh") {
                    return Some((403, json!({"errcode": "M_FORBIDDEN", "error": "refresh expired"})));
                }
                None
            },
        );
        let base = temp_dir("reauth");
        let state = BackendState::default();
        let initial = run_login(&state, &base, &mock.url, user, "fixture-password", "Diddy").await.unwrap();
        let dir = store_dir_at(&base, &mock.url, user).unwrap();
        let store = SecretStore::new(dir.clone());
        let initial_secrets = store.load().unwrap();
        let initial_key = client_of(&state).unwrap().encryption().ed25519_key().await.unwrap();

        let terminal = tokio::time::timeout(Duration::from_secs(5), backend_wait_sync(&state)).await.unwrap().unwrap();
        assert_eq!(terminal["stopped"], true);
        assert_eq!(terminal["softLogout"], true, "{terminal}");

        for _ in 0..2 {
            let error = backend_reauthenticate(&state, &base, &mock.url, user, Some("fixture-password"), None)
                .await.unwrap_err();
            assert_eq!(serde_json::to_value(error).unwrap()["code"], "auth_failed");
            assert_eq!(store.load().unwrap(), initial_secrets);
            assert_eq!(session_state(&state).unwrap(), (initial.session, true));
        }

        expired.store(false, Ordering::SeqCst);
        let same = backend_reauthenticate(&state, &base, &mock.url, user, None, Some("fixture-token")).await.unwrap();
        assert_eq!(same.device_id, initial.device_id);
        let saved = store.load().unwrap();
        assert_eq!(saved.store_passphrase, initial_secrets.store_passphrase);
        assert_eq!(saved.access_token, "renewed-access-token");
        assert_eq!(saved.refresh_token.as_deref(), Some("renewed-refresh-token"));
        assert_eq!(client_of(&state).unwrap().encryption().ed25519_key().await.as_deref(), Some(initial_key.as_str()));
        let requests = mock.requests();
        let bodies: Vec<Value> = requests.iter().filter_map(|line| {
            let (request, body) = line.split_once("/login ")?;
            request.starts_with("POST").then(|| serde_json::from_str(body).unwrap())
        }).collect();
        assert_eq!(bodies.len(), 4);
        assert!(bodies[0]["device_id"].is_null());
        for body in &bodies[1..] {
            assert_eq!(body["device_id"], "DEV");
        }
        backend_logout(&state, true).await.unwrap();
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn server_logout_failure_keeps_the_session_and_explicit_local_removal_skips_the_server() {
        let mock = MockHomeserver::with_routes(
            vec![login_response("@alice:example.com", "DEV")],
            |method, path, _| (method == "POST" && path.ends_with("/logout"))
                .then(|| (403, json!({"errcode": "M_FORBIDDEN", "error": "arbitrary server text"}))),
        );
        let base = temp_dir("logout-unconfirmed");
        let state = BackendState::default();
        let session = run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "Diddy").await.unwrap();
        let dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();
        let error = backend_logout(&state, false).await.unwrap_err();
        let error = serde_json::to_value(error).unwrap();
        assert_eq!(error["code"], "logout_unconfirmed");
        assert_eq!(error["status"], 403);
        assert!(!error.to_string().contains("arbitrary server text"));
        assert_eq!(session_state(&state).unwrap(), (session.session, true));
        assert!(session_path(&dir).exists());
        assert!(SecretStore::new(dir.clone()).load().is_some());
        backend_logout(&state, true).await.unwrap();
        assert!(!dir.exists());
        assert_eq!(mock.requests().iter().filter(|line| line.starts_with("POST") && line.contains("/logout ")).count(), 1);
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn sync_emits_global_account_data_without_room_changes_then_stops_on_plain_401() {
        let responses = AtomicU32::new(0);
        let mock = MockHomeserver::with_routes(vec![], move |_, path, _| {
            if !path.contains("/sync") { return None; }
            if responses.fetch_add(1, Ordering::SeqCst) == 0 {
                Some((200, json!({
                    "next_batch": "account-data-update",
                    "account_data": { "events": [
                        { "type": "m.direct", "content": {} },
                        { "type": "app.diddy.example", "content": {"value": true} }
                    ]}
                })))
            } else {
                Some((401, json!({ "error": "arbitrary server text" })))
            }
        });
        let client = build_login_client(&mock.url).await.unwrap();
        client.restore_session(MatrixSession {
            meta: SessionMeta { user_id: "@alice:example.com".try_into().unwrap(), device_id: "DEV".into() },
            tokens: SessionTokens { access_token: "fixture-token".into(), refresh_token: None },
        }).await.unwrap();
        let feed = Arc::new(SyncFeed::default());
        let task = start_sync(client, feed.clone());
        let delta = wait_sync(&feed, Duration::from_secs(3)).await.unwrap();
        assert_eq!(delta["nextBatch"], "account-data-update");
        assert_eq!(delta["rooms"], json!([]));
        assert_eq!(delta["accountData"], json!(["m.direct", "app.diddy.example"]));
        let terminal = wait_sync(&feed, Duration::from_secs(3)).await.unwrap();
        assert_eq!(terminal["stopped"], true, "{terminal}");
        assert_eq!(terminal["failure"]["code"], "auth_failed");
        assert_eq!(terminal["failure"]["status"], 401);
        assert!(terminal["failure"].get("errcode").is_none());
        assert!(!terminal.to_string().contains("arbitrary server text"));
        tokio::time::timeout(Duration::from_secs(2), task).await.unwrap().unwrap();
    }

    #[test]
    fn overflow_signals_a_gap_before_delivering_retained_deltas() {
        let feed = SyncFeed::default();
        for seq in 0..35 {
            feed.push(json!({ "seq": seq }));
        }
        assert_eq!(pop_delta(&feed).unwrap(), Some(json!({"gap": true})));
        for seq in 3..35 {
            assert_eq!(pop_delta(&feed).unwrap(), Some(json!({"seq": seq})));
        }
        assert_eq!(pop_delta(&feed).unwrap(), None);
    }

    #[tokio::test]
    async fn a_local_logout_deletes_the_store_without_asking_the_server() {
        let mock = MockHomeserver::start(vec![
            login_response("@alice:example.com", "DEV-L1"),
            login_response("@alice:example.com", "DEV-L2"),
        ]);
        let base = temp_dir("local-logout");
        let state = BackendState::default();
        let dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();

        run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "d").await.expect("login");
        backend_logout(&state, true).await.expect("local logout");
        assert!(!dir.exists(), "the local store is gone");
        assert!(
            !mock.requests().iter().any(|r| r.contains("/logout")),
            "a local logout never tells the server"
        );

        run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "d").await.expect("login again");
        backend_logout(&state, false).await.expect("server logout");
        assert!(!dir.exists());
        assert!(mock.requests().iter().any(|r| r.starts_with("POST") && r.contains("/logout")));
    }

    #[tokio::test]
    async fn login_flows_resolve_the_homeserver_and_list_the_flows() {
        let mock = MockHomeserver::start(vec![json!({
            "flows": [{ "type": "m.login.password" }, { "type": "m.login.sso" }]
        })]);
        let flows = backend_login_flows(&mock.url).await.expect("flows");
        assert_eq!(flows.homeserver, normalize_homeserver(&mock.url).unwrap());
        assert_eq!(flows.flows, ["m.login.password", "m.login.sso"]);
    }

    #[tokio::test]
    async fn encryption_and_recovery_need_a_session() {
        let state = BackendState::default();
        assert_eq!(backend_encryption_state(&state).await.unwrap_err(), "backend not started");
        assert_eq!(backend_recover(&state, "key").await.unwrap_err().to_string(), "backend not started");
        assert_eq!(
            backend_bootstrap_cross_signing(&state, None).await.unwrap_err().to_string(),
            "backend not started"
        );
    }

    #[tokio::test]
    async fn one_accounts_lifecycle_leaves_the_other_accounts_store_alone() {
        let mock = MockHomeserver::start(vec![
            login_response("@alice:example.com", "DEV-A1"),
            login_response("@bob:example.com", "DEV-B1"),
        ]);
        let base = temp_dir("two-accounts");
        let state = BackendState::default();

        // Account A logs in: its own store directory.
        let alice_dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();
        let info_a = run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device A")
            .await
            .expect("A logs in");
        assert_eq!(info_a.user_id, "@alice:example.com");
        assert_eq!(info_a.device_id, "DEV-A1");
        assert!(alice_dir.join("session.json").exists());
        // A marker inside the store: any lifecycle of another account that
        // wrongly touches this directory removes it.
        std::fs::write(alice_dir.join("marker"), b"A").unwrap();

        // Account B logs in: a different directory, and A's store survives.
        let bob_dir = store_dir_at(&base, &mock.url, "@bob:example.com").unwrap();
        let info_b = run_login(&state, &base, &mock.url, "@bob:example.com", "pw", "device B")
            .await
            .expect("B logs in");
        assert_eq!(info_b.user_id, "@bob:example.com");
        assert_ne!(alice_dir, bob_dir);
        assert!(alice_dir.join("marker").exists(), "B's login kept A's store");

        // Logging out B deletes B's directory — and only B's.
        run_logout(&state, LifecycleHooks::default()).await.expect("B logs out");
        assert!(!bob_dir.exists(), "the logged-out account's store is gone");
        assert!(alice_dir.join("marker").exists(), "A's store survived B's logout");

        // Restoring A works from A's own files and leaves them intact.
        let restored = run_restore(&state, &base, &mock.url, "@alice:example.com")
            .await
            .expect("A restores");
        assert_eq!(restored.user_id, "@alice:example.com");
        assert_eq!(restored.device_id, "DEV-A1");
        assert!(alice_dir.join("marker").exists());
        let inner = state.inner.lock().unwrap();
        assert_eq!(inner.store_dir.as_deref(), Some(alice_dir.as_path()));
        assert!(inner.client.is_some());
    }

    #[tokio::test]
    async fn login_refuses_a_store_dir_that_does_not_prove_the_account() {
        let mock = MockHomeserver::start(vec![login_response("@alice:example.com", "DEV-A1")]);
        let base = temp_dir("login-foreign-dir");
        let state = BackendState::default();

        // Something already sits at alice's path, but its session.json is
        // unreadable: it must survive the login untouched.
        let alice_dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();
        std::fs::create_dir_all(&alice_dir).unwrap();
        std::fs::write(alice_dir.join("session.json"), b"not json").unwrap();
        std::fs::write(alice_dir.join("marker"), b"keep").unwrap();

        let error = run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device A")
            .await
            .unwrap_err();
        assert!(error.contains("refusing to touch it"), "unexpected error: {error}");
        assert!(alice_dir.join("marker").exists(), "the foreign directory was kept");
        assert!(state.inner.lock().unwrap().client.is_none(), "no session was started");
    }

    #[tokio::test]
    async fn restore_verifies_the_session_before_touching_anything() {
        let base = temp_dir("restore-verify");
        let state = BackendState::default();
        let hs = "https://example.com";
        let alice = "@alice:example.com";

        // No store at all: an error, and nothing is created.
        let error = run_restore(&state, &base, hs, alice).await.unwrap_err();
        assert!(error.contains("no saved session"), "unexpected error: {error}");
        assert!(!base.join("backend").exists(), "a failed restore creates nothing");

        // A bare localpart does not name one store: rejected outright.
        let error = run_restore(&state, &base, hs, "alice").await.unwrap_err();
        assert!(error.contains("full user id"), "unexpected error: {error}");

        // A store that belongs to a *different* account: the error names both
        // sides and the directory is untouched.
        let dir = store_dir_at(&base, hs, alice).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let mut bob = StoredSession {
            homeserver: hs.to_owned(),
            user_id: "@bob:example.com".to_owned(),
            device_id: "DEV-B".to_owned(),
        };
        write_session(&dir, &bob).unwrap();
        let before = std::fs::read_dir(&dir).unwrap().count();
        let error = run_restore(&state, &base, hs, alice).await.unwrap_err();
        assert!(error.contains("belongs to"), "unexpected error: {error}");
        assert!(error.contains("@bob:example.com"));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), before, "nothing was touched");
        assert_eq!(read_session(&dir).unwrap().user_id, bob.user_id);
        // The same store is found by the right user id.
        bob.user_id = alice.to_owned();
        write_session(&dir, &bob).unwrap();
        assert!(session_matches(&dir, alice, hs));

        // A session.json from a different *homeserver* is a mismatch too.
        bob.homeserver = "https://other.org".to_owned();
        write_session(&dir, &bob).unwrap();
        let error = run_restore(&state, &base, hs, alice).await.unwrap_err();
        assert!(error.contains("belongs to"), "unexpected error: {error}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_paused_logout_does_not_delete_a_concurrent_login_store() {
        // The old race: logout took client+dir, awaited the server logout,
        // and deleted the directory — while a new login had already created a
        // store at that path, which logout then deleted. With the lifecycle
        // lock the login waits for the paused logout, and its store survives.
        let mock = MockHomeserver::start(vec![
            login_response("@alice:example.com", "DEV-1"),
            login_response("@alice:example.com", "DEV-2"),
        ]);
        let base = temp_dir("lifecycle-race");
        let state = Arc::new(BackendState::default());
        run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device 1")
            .await
            .expect("the first login");
        let dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();

        // Logout, paused right before it deletes the store — still holding
        // the lifecycle lock.
        let (paused_tx, paused_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let logout_state = state.clone();
        let logout = tokio::spawn(async move {
            run_logout(
                &logout_state,
                LifecycleHooks {
                    logout_pause: Some(LogoutPause {
                        paused: paused_tx,
                        release: release_rx,
                    }),
                },
            )
            .await
        });
        paused_rx.await.expect("the logout reached the pause");

        // A login of the same account starts while the logout is paused: it
        // must wait for the lifecycle lock instead of interleaving.
        let login_state = state.clone();
        let login_base = base.clone();
        let login_url = mock.url.clone();
        let mut login = tokio::spawn(async move {
            run_login(
                &login_state,
                &login_base,
                &login_url,
                "@alice:example.com",
                "pw",
                "device 2",
            )
            .await
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(300), &mut login)
                .await
                .is_err(),
            "the login waits for the paused logout"
        );
        // The old store is still on disk: the paused logout has not cleaned up.
        assert!(dir.join("session.json").exists());

        // Resume: the logout finishes, then the login proceeds.
        release_tx.send(()).expect("the release reaches the logout");
        logout
            .await
            .expect("the logout completes")
            .expect("the logout succeeds");
        let info = tokio::time::timeout(Duration::from_secs(60), login)
            .await
            .expect("the login finishes once the logout is done")
            .expect("the login task was not cancelled")
            .expect("the login succeeds");
        assert_eq!(info.user_id, "@alice:example.com");
        assert_eq!(info.device_id, "DEV-2");

        // The login's store survived the logout and is the active session.
        let session = read_session(&dir).expect("the login wrote a session.json");
        assert_eq!(session.device_id, "DEV-2");
        let inner = state.inner.lock().unwrap();
        assert!(inner.client.is_some(), "the login's client is active");
        assert_eq!(inner.store_dir.as_deref(), Some(dir.as_path()));
        assert!(dir.join("secrets.json").exists() || cfg!(target_os = "macos"));
    }

    #[tokio::test]
    async fn overlapping_login_and_restore_end_with_exactly_one_active_session() {
        let mock = MockHomeserver::start(vec![
            login_response("@alice:example.com", "DEV-1"),
            login_response("@alice:example.com", "DEV-2"),
        ]);
        let base = temp_dir("overlap");
        let state = Arc::new(BackendState::default());
        // Seed a first session so there is something to restore and replace.
        let first = run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device 1")
            .await
            .expect("the seed login");
        assert_eq!(first.device_id, "DEV-1");
        let dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();

        // Two lifecycle operations at once: whichever runs first, the other
        // waits for the lifecycle lock — they never share the store.
        let login_state = state.clone();
        let login_base = base.clone();
        let login_url = mock.url.clone();
        let login = tokio::spawn(async move {
            run_login(
                &login_state,
                &login_base,
                &login_url,
                "@alice:example.com",
                "pw",
                "device 2",
            )
            .await
        });
        let restore_state = state.clone();
        let restore_base = base.clone();
        let restore_url = mock.url.clone();
        let restore = tokio::spawn(async move {
            run_restore(&restore_state, &restore_base, &restore_url, "@alice:example.com").await
        });
        let login_info = tokio::time::timeout(Duration::from_secs(60), login)
            .await
            .expect("the login finishes")
            .expect("the login task was not cancelled")
            .expect("the login succeeds");
        let restore_info = tokio::time::timeout(Duration::from_secs(60), restore)
            .await
            .expect("the restore finishes")
            .expect("the restore task was not cancelled")
            .expect("the restore succeeds");

        // Exactly one active session, and its store was not deleted.
        let inner = state.inner.lock().unwrap();
        assert!(inner.client.is_some(), "one active client");
        assert!(inner.sync_feed.is_some(), "one active feed");
        assert!(inner.sync_task.is_some(), "one active sync task");
        let active = inner.store_dir.clone().expect("the active store directory");
        let active_user = inner.client.as_ref().unwrap().user_id().map(|id| id.to_string());
        drop(inner);
        assert_eq!(active, dir);
        assert!(dir.join("session.json").exists(), "the active store survived");
        // Whichever operation ran last, the active client is the same account
        // and the session.json on disk is a valid session of it.
        assert_eq!(active_user.as_deref(), Some("@alice:example.com"));
        let session = read_session(&dir).expect("a readable session.json");
        assert_eq!(session.user_id, "@alice:example.com");
        assert!(
            session.device_id == login_info.device_id || session.device_id == restore_info.device_id,
            "the last operation's session is the one on disk: {:?}",
            session.device_id
        );
    }
}
