//! The automated acceptance test of the documented Mac acceptance
//! (docs/rust-backend.md, "Abnahme auf einem Mac — automatisiert").
//!
//! The reviewer's checklist — account A logs in and reads an encrypted
//! message, account B logs in, the app restarts, A is restored and the earlier
//! message is still readable, B logs out, A is still restorable — needs a real
//! homeserver, the real macOS Keychain and a real process restart. It runs as
//! a test on a GitHub `macos-latest` runner against a real Synapse homeserver
//! (`.github/workflows/backend-acceptance.yml`); it also runs on any other OS
//! against a local Synapse — there the secrets live in the mode-0600
//! `secrets.json` fallback, which the test asserts instead of the Keychain.
//!
//! "App restart" is a real new process: the acceptance is split into three
//! phases, each a separate `cargo test` invocation sharing
//! `DIDDY_ACCEPTANCE_BASE` (the persistent store base) plus a small JSON state
//! file (`acceptance-state.json`) in it:
//!
//! - **phase 1**: A logs in (new device), an encrypted room
//!   (`m.room.encryption`, `m.megolm.v1.aes-sha2`) is created through the SDK
//!   client of the running session, the test waits until the sync loop has
//!   synced the room, sends "Abnahme \<git sha or local\>" through the send
//!   core and reads it back through the room-messages core (plaintext,
//!   `utd: false`). Then B logs in (account switch) and A's store directory
//!   and its files must survive; the secrets must be in the Keychain on macOS
//!   (no `secrets.json` next to the store, the entry readable — that is what
//!   catches a silent fallback to the file) and in a mode-0600 `secrets.json`
//!   elsewhere.
//! - **phase 2** (new process = restart): A is restored by full user id and
//!   the phase-1 message must still be readable (plaintext, `utd: false`) —
//!   the E2EE keys survived the restart. Then B is restored and logged out;
//!   B's directory (and on macOS B's Keychain entry) is gone, A's is intact.
//! - **phase 3** (new process): A is restored again, the message is read again
//!   (plaintext, `utd: false`), and A is logged out — the cleanup: directory
//!   and Keychain entry gone, a later restore fails cleanly.
//!
//! Every phase prints `ACCEPTANCE STEP n <name>: OK` or
//! `ACCEPTANCE STEP n <name>: FAILED <detail>` lines, so the CI log is the
//! record of the acceptance. Waits are polls with timeouts (30 s), never fixed
//! sleeps. The test is `#[ignore]`d by default; the workflow runs it three
//! times, e.g.:
//!
//! ```sh
//! DIDDY_ACCEPTANCE_PHASE=1 cargo test --locked --lib backend_acceptance \
//!     -- --ignored --nocapture --test-threads=1
//! ```
//!
//! Environment (all required unless noted):
//! - `DIDDY_ACCEPTANCE_HS` — the homeserver URL, e.g. `http://127.0.0.1:8008`,
//! - `DIDDY_ACCEPTANCE_A_USER` / `DIDDY_ACCEPTANCE_A_PASS` — account A
//!   (localpart or full user id),
//! - `DIDDY_ACCEPTANCE_B_USER` / `DIDDY_ACCEPTANCE_B_PASS` — account B,
//! - `DIDDY_ACCEPTANCE_BASE` — the persistent store base directory; it must
//!   survive between the three phases,
//! - `DIDDY_ACCEPTANCE_PHASE` — `1`, `2` or `3`,
//! - `GITHUB_SHA` — optional; stamped into the message text (`local` if unset).
//!
//! What this proves and what it does not: the test drives the same cores the
//! sidecar commands use ([`super::run_login`], [`super::run_restore`],
//! [`super::run_logout`], [`super::room_messages_core`],
//! [`super::send_message_core`]) against a real homeserver and the real secret
//! storage — but there is no GUI and no user clicking; the commands are not
//! wired into the UI yet (that is stage 2). See docs/rust-backend.md.

use std::time::Instant;

use super::*;
use matrix_sdk::ruma::{
    api::client::room::create_room::v3::{self as create_room_api, RoomPreset},
    events::{room::encryption::RoomEncryptionEventContent, InitialStateEvent},
};

/// The acceptance configuration from the environment (see the module docs).
struct AcceptanceEnv {
    homeserver: String,
    a_user: String,
    a_pass: String,
    b_user: String,
    b_pass: String,
    base: PathBuf,
    phase: u32,
    sha: String,
}

fn env_config() -> AcceptanceEnv {
    let var = |name: &str| {
        std::env::var(name).unwrap_or_else(|_| {
            panic!(
                "the acceptance test needs the environment variable {name}; \
             see the header of rust-core/src/backend_acceptance.rs and \
             .github/workflows/backend-acceptance.yml"
            )
        })
    };
    let phase = var("DIDDY_ACCEPTANCE_PHASE");
    AcceptanceEnv {
        homeserver: var("DIDDY_ACCEPTANCE_HS"),
        a_user: var("DIDDY_ACCEPTANCE_A_USER"),
        a_pass: var("DIDDY_ACCEPTANCE_A_PASS"),
        b_user: var("DIDDY_ACCEPTANCE_B_USER"),
        b_pass: var("DIDDY_ACCEPTANCE_B_PASS"),
        base: PathBuf::from(var("DIDDY_ACCEPTANCE_BASE")),
        phase: phase
            .parse()
            .unwrap_or_else(|_| panic!("DIDDY_ACCEPTANCE_PHASE must be 1 to 9, got {phase:?}")),
        // The message text carries the git sha, so a CI log records which
        // commit was accepted; a local run stamps "local".
        sha: std::env::var("GITHUB_SHA").unwrap_or_else(|_| "local".to_owned()),
    }
}

// --- the CI log record ---------------------------------------------------------

/// Marks one acceptance step as passed; the CI log is the record.
fn pass(step: u32, name: &str, detail: &str) {
    println!("ACCEPTANCE STEP {step} {name}: OK — {detail}");
}

/// Marks one acceptance step as failed, prints the line and aborts the test.
fn fail(step: u32, name: &str, detail: &str) -> ! {
    println!("ACCEPTANCE STEP {step} {name}: FAILED — {detail}");
    panic!("acceptance step {step} {name} failed: {detail}");
}

/// Unwraps a Result into an acceptance step: the error becomes the FAILED
/// line of that step.
fn must<T>(step: u32, name: &str, result: Result<T, impl std::fmt::Display>) -> T {
    match result {
        Ok(value) => value,
        Err(error) => fail(step, name, &error.to_string()),
    }
}

/// Checks one condition of an acceptance step; silent on success, the FAILED
/// line on failure. The step's `pass` line comes after its checks.
fn check(step: u32, name: &str, condition: bool, detail: &str) {
    if !condition {
        fail(step, name, detail);
    }
}

/// The name of the platform's secret storage, for the log lines.
fn secrets_storage_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "Keychain"
    } else {
        "secrets.json (mode 0600)"
    }
}

// --- the shared state file -------------------------------------------------------

/// The small JSON state file the phases share: everything phase 2 and 3 need
/// to know about what phase 1 did. It lives in `DIDDY_ACCEPTANCE_BASE`, next
/// to the `backend/` store directories.
#[derive(Deserialize, Serialize)]
struct AcceptanceState {
    homeserver: String,
    a_user_id: String,
    a_device_id: String,
    b_user_id: String,
    b_device_id: String,
    room_id: String,
    event_id: String,
    message: String,
}

fn state_file_path(base: &Path) -> PathBuf {
    base.join("acceptance-state.json")
}

fn write_state_file(base: &Path, state: &AcceptanceState) -> Result<(), String> {
    let path = state_file_path(base);
    let json = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| format!("write {}: {e}", path.display()))
}

fn read_state_file(base: &Path, phase: u32) -> Result<AcceptanceState, String> {
    let path = state_file_path(base);
    let text = std::fs::read_to_string(&path).map_err(|e| {
        format!(
            "{}: {e} — phase {phase} needs the phase-1 state file; run phase 1 first",
            path.display()
        )
    })?;
    serde_json::from_str(&text).map_err(|e| format!("parse {}: {e}", path.display()))
}

/// The recovery key of phase 3, for phase 4. A side file next to the state
/// file (mode 0600 where the platform has modes); test accounts only.
fn recovery_file_path(base: &Path) -> PathBuf {
    base.join("acceptance-recovery.key")
}

fn write_recovery_file(base: &Path, key: &str) -> Result<(), String> {
    let path = recovery_file_path(base);
    std::fs::write(&path, key).map_err(|e| format!("write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod {}: {e}", path.display()))?;
    }
    Ok(())
}

fn read_recovery_file(base: &Path) -> Result<String, String> {
    let path = recovery_file_path(base);
    std::fs::read_to_string(&path)
        .map_err(|e| format!("{}: {e} — phase 4 needs the recovery key of phase 3", path.display()))
}

// --- store and secrets assertions --------------------------------------------------

/// The store files every session must have: `session.json` and the encrypted
/// sqlite store. A directory that lost either is not an intact session.
fn assert_store_files(dir: &Path, who: &str) -> Result<(), String> {
    if !dir.exists() {
        return Err(format!("{who}: the store directory {} is gone", dir.display()));
    }
    if !dir.join("session.json").exists() {
        return Err(format!("{who}: {} has no session.json", dir.display()));
    }
    let has_store = std::fs::read_dir(dir)
        .map_err(|e| format!("{who}: could not read {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .any(|entry| entry.file_name().to_string_lossy().starts_with("diddy-sdk.db"));
    if !has_store {
        return Err(format!("{who}: {} holds no diddy-sdk.db store file", dir.display()));
    }
    Ok(())
}

/// The secrets of a session are in the platform's secure storage:
///
/// - macOS: the Keychain — no `secrets.json` may exist next to the store (that
///   file only appears when the Keychain write silently failed and fell back,
///   which is exactly what this check catches), and the Keychain entry keyed
///   by the store directory name must be readable and hold the session
///   secrets.
/// - every other target: the `secrets.json` file with mode 0600.
fn assert_secrets_stored(dir: &Path, who: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let fallback = dir.join(SECRETS_FILE);
        if fallback.exists() {
            return Err(format!(
                "{who}: {} exists — the Keychain write silently fell back to the file",
                fallback.display()
            ));
        }
        let name = dir
            .file_name()
            .ok_or_else(|| format!("{who}: the store directory {} has no name", dir.display()))?;
        let entry = keyring::Entry::new(KEYRING_SERVICE, &name.to_string_lossy())
            .map_err(|e| format!("{who}: keychain entry {name:?}: {e}"))?;
        let json = entry
            .get_password()
            .map_err(|e| format!("{who}: keychain entry {name:?} is unreadable: {e}"))?;
        let secrets: SessionSecrets =
            serde_json::from_str(&json).map_err(|e| format!("{who}: the keychain secrets are unparsable: {e}"))?;
        if secrets.access_token.is_empty() || secrets.store_passphrase.is_empty() {
            return Err(format!("{who}: the Keychain entry holds empty secrets"));
        }
        return Ok(());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let path = dir.join(SECRETS_FILE);
        let metadata = std::fs::metadata(&path).map_err(|e| format!("{who}: {}: {e}", path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = metadata.permissions().mode() & 0o777;
            if mode != 0o600 {
                return Err(format!("{who}: {} has mode {mode:04o}, expected 0600", path.display()));
            }
        }
        let secrets: SessionSecrets = serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
            .map_err(|e| format!("{who}: the secrets file is unparsable: {e}"))?;
        if secrets.access_token.is_empty() || secrets.store_passphrase.is_empty() {
            return Err(format!("{who}: the secrets file holds empty secrets"));
        }
        return Ok(());
    }
}

/// After a logout the secrets are gone with the store: the Keychain entry on
/// macOS (a leftover entry would hand the next session a token that matches
/// nothing on disk), the `secrets.json` file elsewhere (it lived inside the
/// removed directory, so the directory check covers it).
fn assert_secrets_gone(dir: &Path, who: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let name = dir
            .file_name()
            .ok_or_else(|| format!("{who}: the store directory {} has no name", dir.display()))?;
        let entry = keyring::Entry::new(KEYRING_SERVICE, &name.to_string_lossy())
            .map_err(|e| format!("{who}: keychain entry {name:?}: {e}"))?;
        match entry.get_password() {
            Ok(_) => {
                return Err(format!(
                    "{who}: the Keychain entry {name:?} still exists after the logout"
                ))
            }
            Err(_) => return Ok(()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if dir.join(SECRETS_FILE).exists() {
            return Err(format!("{who}: the secrets file survived the logout"));
        }
        return Ok(());
    }
}

// --- waiting ------------------------------------------------------------------------

/// Polls the room-messages core until `event_id` shows up as the decrypted
/// plaintext `expected_body` and not UTD. The SDK can only decrypt once it
/// holds the room key, and the read is a fresh `/messages` call, so a first
/// failure is retried until the timeout — a poll, never a fixed sleep.
async fn wait_for_message(
    state: &BackendState,
    room_id: &str,
    event_id: &str,
    expected_body: &str,
    timeout: Duration,
) -> Result<MessageSummary, String> {
    let deadline = Instant::now() + timeout;
    #[allow(unused_assignments)]
    let mut last = "no read attempted yet".to_owned();
    loop {
        match room_messages_core(state, room_id, Some(50)).await {
            Ok(messages) => {
                if let Some(message) = messages.iter().find(|m| m.event_id == event_id) {
                    if message.body.as_deref() == Some(expected_body) && !message.utd {
                        return Ok(message.clone());
                    }
                    last = format!(
                        "the event is there but its body is {:?} and utd is {}",
                        message.body, message.utd
                    );
                } else {
                    last = format!("the event is not among the {} messages read back", messages.len());
                }
            }
            Err(error) => last = format!("the room-messages core failed: {error}"),
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "no plaintext, non-UTD read-back within {} s ({last})",
                timeout.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Polls until the running sync loop has echoed the room back (`is_synced`),
/// so the room is fully usable for sending. A poll, never a fixed sleep.
async fn wait_room_synced(room: &matrix_sdk::Room, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    while !room.is_synced() {
        if Instant::now() >= deadline {
            return Err(format!(
                "the room was not echoed back by the sync loop within {} s",
                timeout.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Ok(())
}

// --- the three phases ----------------------------------------------------------------

/// Phase 1 — account A logs in on a new device, an encrypted room is created
/// through the SDK client of the running session and synced, the acceptance
/// message is sent and read back through the same cores the sidecar commands
/// use; account B then logs in (account switch) and A's store must survive.
async fn phase_1(env: &AcceptanceEnv) {
    let base = &env.base;
    std::fs::create_dir_all(base).unwrap_or_else(|e| {
        fail(
            1,
            "create the base directory",
            &format!("could not create {}: {e}", base.display()),
        )
    });
    let state = BackendState::default();

    // Step 1 — A logs in on a new device; the login persists the session.
    let info_a = must(
        1,
        "login A",
        run_login(
            &state,
            base,
            &env.homeserver,
            &env.a_user,
            &env.a_pass,
            "diddy acceptance A",
        )
        .await,
    );
    let a_dir = must(
        1,
        "A's store directory",
        store_dir_at(base, &env.homeserver, &info_a.user_id),
    );
    must(1, "A's store files", assert_store_files(&a_dir, "A"));
    pass(
        1,
        "login A",
        &format!(
            "A logged in as {} on the new device {}; the store {} holds session.json and the encrypted store",
            info_a.user_id,
            info_a.device_id,
            a_dir.display()
        ),
    );

    // Step 2 — the encrypted room, created through the SDK client of the
    // running session, and the wait until the sync loop has synced it.
    let client = must(2, "the running session client", client_of(&state));
    let encryption = RoomEncryptionEventContent::with_recommended_defaults();
    let algorithm = serde_json::to_value(&encryption).ok().and_then(|value| {
        value
            .get("algorithm")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    });
    check(
        2,
        "the room encryption algorithm",
        algorithm.as_deref() == Some("m.megolm.v1.aes-sha2"),
        &format!("the room encryption is m.megolm.v1.aes-sha2 (the initial state carries {algorithm:?})"),
    );
    let mut request = create_room_api::Request::new();
    request.name = Some("Diddy acceptance".to_owned());
    request.preset = Some(RoomPreset::TrustedPrivateChat);
    request.initial_state = vec![InitialStateEvent::with_empty_state_key(encryption).to_raw_any()];
    let room = must(
        2,
        "create the encrypted room",
        client.create_room(request).await.map_err(|e| e.to_string()),
    );
    let room_id = room.room_id().to_string();
    let room = must(
        2,
        "the created room in the client",
        client
            .get_room(room.room_id())
            .ok_or_else(|| "the client does not know the room it just created".to_string()),
    );
    must(
        2,
        "the room is synced",
        wait_room_synced(&room, Duration::from_secs(30)).await,
    );
    let encryption_state = must(
        2,
        "the room encryption state",
        room.latest_encryption_state().await.map_err(|e| e.to_string()),
    );
    check(
        2,
        "the room is encrypted",
        matches!(encryption_state, EncryptionState::Encrypted),
        &format!("the client sees the room as encrypted ({encryption_state:?})"),
    );
    pass(
        2,
        "create the encrypted room",
        &format!("the encrypted room {room_id} is created (m.megolm.v1.aes-sha2) and synced"),
    );

    // Step 3 — the acceptance message, sent through the send core.
    let message = format!("Abnahme {}", env.sha);
    let event_id = must(
        3,
        "send the message",
        send_message_core(&state, &room_id, &message).await,
    );
    pass(
        3,
        "send the message",
        &format!("\"{message}\" was sent as {event_id} through the send core"),
    );

    // Step 4 — read it back through the room-messages core.
    let found = must(
        4,
        "read the message back",
        wait_for_message(&state, &room_id, &event_id, &message, Duration::from_secs(30)).await,
    );
    check(
        4,
        "read the message back",
        found.body.as_deref() == Some(message.as_str()) && !found.utd,
        &format!(
            "the read-back is the plaintext message (body {:?}, utd {})",
            found.body, found.utd
        ),
    );
    pass(
        4,
        "read the message back",
        &format!(
            "the message reads back as plaintext \"{}\" with utd false (sender {})",
            found.body.as_deref().unwrap_or(""),
            found.sender
        ),
    );

    // Step 5 — B logs in: the account switch in the same process.
    let info_b = must(
        5,
        "login B",
        run_login(
            &state,
            base,
            &env.homeserver,
            &env.b_user,
            &env.b_pass,
            "diddy acceptance B",
        )
        .await,
    );
    pass(
        5,
        "login B",
        &format!("B logged in as {} on the device {}", info_b.user_id, info_b.device_id),
    );

    // Step 6 — A's store survived the switch, and both sessions' secrets are
    // in the platform's secure storage.
    let b_dir = must(
        6,
        "B's store directory",
        store_dir_at(base, &env.homeserver, &info_b.user_id),
    );
    must(6, "B's store files", assert_store_files(&b_dir, "B"));
    must(6, "A's store after B's login", assert_store_files(&a_dir, "A"));
    must(6, "A's secrets", assert_secrets_stored(&a_dir, "A"));
    must(6, "B's secrets", assert_secrets_stored(&b_dir, "B"));
    pass(
        6,
        "account switch keeps A",
        &format!(
            "A's store {} survived B's login; the secrets of both accounts are in the {}",
            a_dir.display(),
            secrets_storage_name()
        ),
    );

    // Step 7 — the state file for the restart phases.
    let shared = AcceptanceState {
        homeserver: must(7, "normalise the homeserver", normalize_homeserver(&env.homeserver)),
        a_user_id: info_a.user_id.clone(),
        a_device_id: info_a.device_id.clone(),
        b_user_id: info_b.user_id.clone(),
        b_device_id: info_b.device_id.clone(),
        room_id,
        event_id,
        message,
    };
    must(7, "write the state file", write_state_file(base, &shared));
    pass(
        7,
        "write the state file",
        &format!(
            "the state file {} records room {}, event {} and both accounts for the restart phases",
            state_file_path(base).display(),
            shared.room_id,
            shared.event_id
        ),
    );
}

/// Phase 2 — a new process, which is the app restart: A is restored by full
/// user id and the phase-1 message must still be readable (the E2EE keys
/// survived); B is restored and logged out, and only B's store goes away.
async fn phase_2(env: &AcceptanceEnv) {
    let base = &env.base;
    let state = BackendState::default();

    // Step 1 — restore A in this new process.
    let shared = must(1, "read the phase-1 state file", read_state_file(base, 2));
    let info_a = must(
        1,
        "restore A",
        run_restore(&state, base, &shared.homeserver, &shared.a_user_id).await,
    );
    check(
        1,
        "restore A",
        info_a.user_id == shared.a_user_id && info_a.device_id == shared.a_device_id,
        &format!(
            "A was restored as {} on device {} — phase 1 had {} on {}",
            info_a.user_id, info_a.device_id, shared.a_user_id, shared.a_device_id
        ),
    );
    pass(
        1,
        "restore A",
        &format!(
            "A was restored in this new process as {} on the same device {} as in phase 1",
            info_a.user_id, info_a.device_id
        ),
    );

    // Step 2 — the phase-1 message is still readable.
    let found = must(
        2,
        "read the message after the restart",
        wait_for_message(
            &state,
            &shared.room_id,
            &shared.event_id,
            &shared.message,
            Duration::from_secs(30),
        )
        .await,
    );
    check(
        2,
        "read the message after the restart",
        found.body.as_deref() == Some(shared.message.as_str()) && !found.utd,
        &format!(
            "the read-back is the plaintext message (body {:?}, utd {})",
            found.body, found.utd
        ),
    );
    pass(
        2,
        "read the message after the restart",
        &format!(
            "the phase-1 message \"{}\" is still readable with utd false — the E2EE keys survived the restart",
            shared.message
        ),
    );

    // Step 3 — restore B, then log B out.
    let info_b = must(
        3,
        "restore B",
        run_restore(&state, base, &shared.homeserver, &shared.b_user_id).await,
    );
    let b_dir = must(
        3,
        "B's store directory",
        store_dir_at(base, &shared.homeserver, &shared.b_user_id),
    );
    must(3, "B's store files", assert_store_files(&b_dir, "B"));
    must(3, "logout B", run_logout(&state, LifecycleHooks::default()).await);
    pass(
        3,
        "restore and logout B",
        &format!("B was restored as {} and logged out", info_b.user_id),
    );

    // Step 4 — B's directory is gone ...
    check(
        4,
        "B's store is gone",
        !b_dir.exists(),
        &format!("B's store {} is gone after the logout", b_dir.display()),
    );
    must(4, "B's secrets are gone", assert_secrets_gone(&b_dir, "B"));
    pass(
        4,
        "B's store is gone",
        &format!("B's store directory {} is gone", b_dir.display()),
    );

    // Step 5 — ... and A's survived.
    let a_dir = must(
        5,
        "A's store directory",
        store_dir_at(base, &shared.homeserver, &shared.a_user_id),
    );
    must(5, "A's store after B's logout", assert_store_files(&a_dir, "A"));
    must(5, "A's secrets after B's logout", assert_secrets_stored(&a_dir, "A"));
    pass(
        5,
        "A's store survived",
        &format!(
            "A's store {} survived B's logout; the secrets are still in the {}",
            a_dir.display(),
            secrets_storage_name()
        ),
    );
}

/// Phase 3 — a second restart: A is restored again, the message is read again,
/// and A is logged out — the cleanup: directory and Keychain entry gone, a
/// later restore fails cleanly.
async fn phase_3(env: &AcceptanceEnv) {
    let base = &env.base;
    let state = BackendState::default();

    // Step 1 — restore A again.
    let shared = must(1, "read the phase-1 state file", read_state_file(base, 3));
    let info_a = must(
        1,
        "restore A again",
        run_restore(&state, base, &shared.homeserver, &shared.a_user_id).await,
    );
    check(
        1,
        "restore A again",
        info_a.user_id == shared.a_user_id && info_a.device_id == shared.a_device_id,
        &format!(
            "A was restored as {} on device {} — phase 1 had {} on {}",
            info_a.user_id, info_a.device_id, shared.a_user_id, shared.a_device_id
        ),
    );
    pass(
        1,
        "restore A again",
        &format!(
            "A was restored again in this new process as {} on device {}",
            info_a.user_id, info_a.device_id
        ),
    );

    // Step 2 — the message is still readable.
    let found = must(
        2,
        "read the message again",
        wait_for_message(
            &state,
            &shared.room_id,
            &shared.event_id,
            &shared.message,
            Duration::from_secs(30),
        )
        .await,
    );
    check(
        2,
        "read the message again",
        found.body.as_deref() == Some(shared.message.as_str()) && !found.utd,
        &format!(
            "the read-back is the plaintext message (body {:?}, utd {})",
            found.body, found.utd
        ),
    );
    pass(
        2,
        "read the message again",
        &format!("the message \"{}\" is still readable with utd false", shared.message),
    );

    // Step 3 — recovery for a later device (#296): cross-signing with the password, then secret
    // storage plus key backup; the recovery key goes to a side file for phase 4.
    let mut bootstrap = must(3, "start cross-signing", backend_bootstrap_cross_signing(&state, None).await);
    if let Some(session) = bootstrap["uia"]["session"].as_str() {
        let auth = crate::devices::DeviceAuth { password: env.a_pass.clone(), session: Some(session.to_owned()) };
        bootstrap = must(3, "finish cross-signing", backend_bootstrap_cross_signing(&state, Some(auth)).await);
    }
    check(3, "set up cross-signing", bootstrap["bootstrapped"] == true, "cross-signing must finish");

    let recovery_key = must(3, "enable recovery", backend_enable_recovery(&state, None).await);
    must(3, "save the recovery key", write_recovery_file(base, &recovery_key));
    let status = must(3, "encryption state", backend_encryption_state(&state).await);
    check(
        3,
        "enable recovery",
        status.recovery == "enabled" && status.cross_signing,
        &format!(
            "recovery {} and cross-signing {} after enabling",
            status.recovery, status.cross_signing
        ),
    );
    pass(
        3,
        "enable recovery",
        &format!(
            "recovery {}, backup {}, cross-signing set up",
            status.recovery, status.backup
        ),
    );

    // Step 4 — log A out: the directory and the secrets go away.
    let a_dir = must(
        4,
        "A's store directory",
        store_dir_at(base, &shared.homeserver, &shared.a_user_id),
    );
    must(4, "logout A", run_logout(&state, LifecycleHooks::default()).await);
    check(
        4,
        "logout A",
        !a_dir.exists(),
        &format!("A's store {} is gone after the logout", a_dir.display()),
    );
    must(4, "A's secrets after the logout", assert_secrets_gone(&a_dir, "A"));
    pass(
        4,
        "logout A",
        &format!(
            "A logged out: the store {} and the {} entry are gone",
            a_dir.display(),
            secrets_storage_name()
        ),
    );

    // Step 5 — a later restore of A fails cleanly.
    let error = run_restore(&state, base, &shared.homeserver, &shared.a_user_id)
        .await
        .expect_err("the logged-out account has no saved session any more");
    check(
        5,
        "restore after logout fails cleanly",
        error.contains("no saved session"),
        &format!("the restore after the logout fails cleanly (got: {error})"),
    );
    pass(
        5,
        "restore after logout fails cleanly",
        &format!("a later restore of A fails cleanly ({error})"),
    );
}

/// Phase 4 — a new device for A after the logout (#296): a fresh login cannot
/// read the phase-1 message, a wrong recovery key is refused, the recovery key
/// of phase 3 unlocks the key backup and the message becomes readable. A is
/// logged out again at the end.
async fn phase_4(env: &AcceptanceEnv) {
    let base = &env.base;
    let state = BackendState::default();
    let shared = must(1, "read the phase-1 state file", read_state_file(base, 4));
    let key = must(1, "read the recovery key", read_recovery_file(base));

    // Step 1 — A logs in on a new device.
    let info = must(
        1,
        "A logs in on a new device",
        run_login(
            &state,
            base,
            &shared.homeserver,
            &env.a_user,
            &env.a_pass,
            "Diddy acceptance new device",
        )
        .await,
    );
    check(
        1,
        "A logs in on a new device",
        info.device_id != shared.a_device_id,
        &format!(
            "the new device {} differs from phase 1's {}",
            info.device_id, shared.a_device_id
        ),
    );
    pass(1, "A logs in on a new device", &format!("device {}", info.device_id));

    // Step 2 — a wrong key is refused and changes nothing.
    let wrong = backend_recover(
        &state,
        "EsTC wron gkey 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000",
    )
    .await;
    check(
        2,
        "a wrong recovery key",
        wrong.is_err(),
        "a wrong recovery key must be refused",
    );
    let wrong_error = wrong.unwrap_err();
    check(
        2,
        "a wrong recovery key",
        !wrong_error.to_string().contains("wron gkey"),
        "the refused key is not echoed in the error",
    );
    pass(2, "a wrong recovery key", "refused without echoing the key");

    // Step 3 — the recovery key of phase 3 unlocks the backup.
    must(3, "recover with the key", backend_recover(&state, &key).await);
    let status = must(3, "encryption state", backend_encryption_state(&state).await);
    check(
        3,
        "recover with the key",
        status.recovery == "enabled",
        &format!("recovery is {} after recovering", status.recovery),
    );
    pass(
        3,
        "recover with the key",
        &format!("recovery {}, backup {}", status.recovery, status.backup),
    );

    // Step 4 — the message encrypted before the new device existed is readable.
    let found = must(
        4,
        "read the old message on the new device",
        wait_for_message(
            &state,
            &shared.room_id,
            &shared.event_id,
            &shared.message,
            Duration::from_secs(60),
        )
        .await,
    );
    pass(
        4,
        "read the old message on the new device",
        &format!(
            "\"{}\" decrypted from the key backup (utd {})",
            shared.message, found.utd
        ),
    );

    // Step 5 — clean up: log A out.
    must(5, "logout A", run_logout(&state, LifecycleHooks::default()).await);
    pass(5, "logout A", "the new device is logged out");
}

/// Polls `check` every 300 ms until it yields a value or `timeout` passes.
async fn poll<T, F, Fut>(timeout: Duration, mut check: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<Option<T>, String>>,
{
    let deadline = Instant::now() + timeout;
    let mut last = String::from("not checked yet");
    loop {
        match check().await {
            Ok(Some(value)) => return Ok(value),
            Ok(None) => {}
            Err(error) => last = error,
        }
        if Instant::now() >= deadline {
            return Err(format!("not within {} s ({last})", timeout.as_secs()));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

/// Phase 5 — rooms, live sync and history (#297), two sessions at once: A
/// creates an encrypted room and invites B, B sees the invite and joins, A
/// sends 25 messages (one twice with the same transaction id), B pages the
/// history back in pages of 10 without duplicates, and an edit, a reaction
/// and a redaction come through as relations / `redacted`.
async fn phase_5(env: &AcceptanceEnv) {
    let base = &env.base;
    let a = BackendState::default();
    let b = BackendState::default();
    let hs = &env.homeserver;

    // Step 1 — both accounts are logged in at the same time.
    let info_a = must(
        1,
        "login A",
        run_login(&a, base, hs, &env.a_user, &env.a_pass, "acceptance A").await,
    );
    let info_b = must(
        1,
        "login B",
        run_login(&b, base, hs, &env.b_user, &env.b_pass, "acceptance B").await,
    );
    pass(1, "two sessions", &format!("{} and {}", info_a.user_id, info_b.user_id));

    // Step 2 — A creates an encrypted room and invites B; B's invite list shows it.
    let client_a = must(2, "A's client", client_of(&a));
    let mut request = create_room_api::Request::new();
    request.name = Some("Diddy acceptance history".to_owned());
    request.preset = Some(RoomPreset::TrustedPrivateChat);
    request.invite = vec![must(
        2,
        "B's user id",
        info_b
            .user_id
            .parse()
            .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string()),
    )];
    request.initial_state =
        vec![
            InitialStateEvent::with_empty_state_key(RoomEncryptionEventContent::with_recommended_defaults())
                .to_raw_any(),
        ];
    let room = must(
        2,
        "create the room",
        client_a.create_room(request).await.map_err(|e| e.to_string()),
    );
    let room_id = room.room_id().to_string();
    let invite = must(
        2,
        "B sees the invite",
        poll(Duration::from_secs(30), || async {
            Ok(backend_invites(&b).await?.into_iter().find(|i| i.room_id == room_id))
        })
        .await,
    );
    check(
        2,
        "B sees the invite",
        invite.inviter.as_deref() == Some(info_a.user_id.as_str()),
        &format!("the invite names A as inviter ({:?})", invite.inviter),
    );
    pass(
        2,
        "invite",
        &format!("B is invited to {room_id} by {:?}", invite.inviter),
    );

    // Step 3 — B joins; both see the room as joined.
    must(3, "B joins", backend_join(&b, &room_id).await.map(|_| ()));
    must(
        3,
        "B's room list has the room",
        poll(Duration::from_secs(30), || async {
            Ok(backend_rooms(&b)
                .await?
                .into_iter()
                .find(|r| r.room_id == room_id && r.encrypted))
        })
        .await,
    );
    // A must see B joined before sending, so the room key is shared with B's device.
    let room_a = must(3, "A's room", room_of(&a, &room_id));
    must(
        3,
        "A sees B joined",
        poll(Duration::from_secs(30), || async {
            Ok((room_a.joined_members_count() >= 2).then_some(()))
        })
        .await,
    );
    pass(3, "join", "B joined the encrypted room");

    // Step 4 — 25 messages; one send repeated with the same transaction id is one event.
    let mut sent = Vec::new();
    for n in 0..25 {
        let txn = format!("acceptance-{}-{n}", env.sha);
        let event = must(
            4,
            "send",
            backend_send_message(&a, &room_id, &format!("history {n}"), Some(&txn)).await,
        );
        sent.push(event);
    }
    let again = must(
        4,
        "resend with the same transaction id",
        backend_send_message(&a, &room_id, "history 24", Some(&format!("acceptance-{}-24", env.sha))).await,
    );
    check(
        4,
        "resend with the same transaction id",
        again == sent[24],
        &format!("the retry answered {again}, the first send {}", sent[24]),
    );
    pass(
        4,
        "send with transaction ids",
        "25 messages; the retry kept the same event id",
    );

    // Step 5 — B pages back in pages of 10: every message once, in order, decrypted.
    let mut from: Option<String> = None;
    let mut seen: Vec<String> = Vec::new();
    for _ in 0..20 {
        let page = must(
            5,
            "history page",
            poll(Duration::from_secs(30), || {
                let from = from.clone();
                let room_id = room_id.clone();
                let b = &b;
                async move {
                    let page = backend_room_history(b, &room_id, from.as_deref(), Some(10)).await?;
                    // Wait until the keys reached B: no undecryptable message among ours.
                    let pending = page.messages.iter().any(|m| m.utd);
                    Ok((!pending).then_some(page))
                }
            })
            .await,
        );
        let mut older: Vec<String> = page
            .messages
            .iter()
            .filter(|m| m.event_type == "m.room.message")
            .filter_map(|m| m.body.clone())
            .filter(|body| body.starts_with("history "))
            .collect();
        older.append(&mut seen);
        seen = older;
        match page.prev_batch {
            Some(token) => from = Some(token),
            None => break,
        }
        if seen.len() >= 25 && page.messages.is_empty() {
            break;
        }
    }
    let expected: Vec<String> = (0..25).map(|n| format!("history {n}")).collect();
    check(
        5,
        "history pages",
        seen == expected,
        &format!("B read {} messages back: {seen:?}", seen.len()),
    );
    pass(
        5,
        "history pages",
        "B paged back all 25 messages once, oldest first, decrypted",
    );

    // Step 6 — edit, reaction and redaction reach B through the data contract.
    use matrix_sdk::ruma::events::{
        reaction::ReactionEventContent, relation::Annotation, room::message::ReplacementMetadata,
    };
    let target: matrix_sdk::ruma::OwnedEventId = must(
        6,
        "target event id",
        sent[3]
            .parse()
            .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string()),
    );
    let edit = RoomMessageEventContent::text_plain("* history 3 edited")
        .make_replacement(ReplacementMetadata::new(target.clone(), None));
    must(
        6,
        "edit",
        room_a.send(edit).await.map(|_| ()).map_err(|e| e.to_string()),
    );
    must(
        6,
        "reaction",
        room_a
            .send(ReactionEventContent::new(Annotation::new(
                target.clone(),
                "👍".to_owned(),
            )))
            .await
            .map(|_| ())
            .map_err(|e| e.to_string()),
    );
    let doomed: matrix_sdk::ruma::OwnedEventId = must(
        6,
        "redacted event id",
        sent[5]
            .parse()
            .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string()),
    );
    must(
        6,
        "redact",
        room_a
            .redact(&doomed, None, None)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string()),
    );
    let target_id = sent[3].clone();
    let doomed_id = sent[5].clone();
    must(
        6,
        "B sees edit, reaction and redaction",
        poll(Duration::from_secs(30), || {
            let room_id = room_id.clone();
            let target_id = target_id.clone();
            let doomed_id = doomed_id.clone();
            let b = &b;
            async move {
                let page = backend_room_history(b, &room_id, None, Some(50)).await?;
                let rel = |rel_type: &str| {
                    page.messages.iter().any(|m| {
                        m.relation.as_ref().is_some_and(|r| {
                            r.rel_type.as_deref() == Some(rel_type) && r.event_id.as_deref() == Some(target_id.as_str())
                        })
                    })
                };
                let redacted = page.messages.iter().any(|m| m.event_id == doomed_id && m.redacted);
                Ok((rel("m.replace") && rel("m.annotation") && redacted).then_some(()))
            }
        })
        .await,
    );
    pass(
        6,
        "relations",
        "B sees the edit and the reaction as relations and the redacted message",
    );

    // Step 7 — clean up: both log out.
    must(7, "logout B", backend_logout(&b, false).await);
    must(7, "logout A", backend_logout(&a, false).await);
    pass(7, "logout", "both sessions logged out");
}

/// Uploads `data` in chunks through the transfer commands, like the page does.
async fn upload_in_chunks(state: &BackendState, data: &[u8], encrypt: bool) -> Result<serde_json::Value, String> {
    use base64::Engine;
    let info = backend_media_upload_begin(state, "application/octet-stream", data.len() as u64)?;
    let mut offset = 0usize;
    for chunk in data.chunks(crate::media::MAX_CHUNK_BYTES) {
        let encoded = base64::engine::general_purpose::STANDARD.encode(chunk);
        backend_media_upload_append(state, info.handle, offset as u64, &encoded)?;
        offset += chunk.len();
    }
    backend_media_upload_finish(state, info.handle, encrypt).await
}

/// Downloads a source through the transfer commands, chunk by chunk.
async fn download_in_chunks(state: &BackendState, source: serde_json::Value) -> Result<Vec<u8>, String> {
    use base64::Engine;
    let source = serde_json::from_value(source).map_err(|e| format!("source: {e}"))?;
    let info = backend_media_download(state, source, None).await?;
    let mut data = Vec::new();
    loop {
        let chunk = backend_media_read(
            state,
            info.handle,
            data.len() as u64,
            crate::media::MAX_CHUNK_BYTES as u64,
        )?;
        data.extend(
            base64::engine::general_purpose::STANDARD
                .decode(chunk.data)
                .map_err(|e| e.to_string())?,
        );
        if chunk.eof {
            break;
        }
    }
    backend_media_close(state, info.handle)?;
    Ok(data)
}

/// Phase 6 — media (#298): A uploads a 20 MiB file (over the 16 MiB line
/// limit) plainly and encrypted into an encrypted room shared with B, sends
/// the file events (a retry with the same transaction id posts nothing new),
/// and B downloads both from the events in its history, byte for byte. A
/// missing file answers 404, and A's transfer handle is unknown to B.
async fn phase_6(env: &AcceptanceEnv) {
    let base = &env.base;
    let a = BackendState::default();
    let b = BackendState::default();
    let hs = &env.homeserver;
    let info_a = must(
        1,
        "login A",
        run_login(&a, base, hs, &env.a_user, &env.a_pass, "media A").await,
    );
    let info_b = must(
        1,
        "login B",
        run_login(&b, base, hs, &env.b_user, &env.b_pass, "media B").await,
    );

    // An encrypted room with both.
    let client_a = must(1, "A's client", client_of(&a));
    let mut request = create_room_api::Request::new();
    request.name = Some("Diddy acceptance media".to_owned());
    request.preset = Some(RoomPreset::TrustedPrivateChat);
    request.invite = vec![info_b.user_id.parse().expect("B's user id")];
    request.initial_state =
        vec![
            InitialStateEvent::with_empty_state_key(RoomEncryptionEventContent::with_recommended_defaults())
                .to_raw_any(),
        ];
    let room = must(
        1,
        "create the room",
        client_a.create_room(request).await.map_err(|e| e.to_string()),
    );
    let room_id = room.room_id().to_string();
    must(
        1,
        "B joins",
        poll(Duration::from_secs(30), || async {
            Ok(backend_join(&b, &room_id).await.ok().map(|_| ()))
        })
        .await,
    );
    let room_a = must(1, "A's room", room_of(&a, &room_id));
    must(
        1,
        "A sees B",
        poll(Duration::from_secs(30), || async {
            Ok((room_a.joined_members_count() >= 2).then_some(()))
        })
        .await,
    );
    pass(
        1,
        "room",
        &format!("{} and {} share {room_id}", info_a.user_id, info_b.user_id),
    );

    // Step 2 — uploads over the line limit, plain and encrypted.
    let data: Vec<u8> = (0..20 * 1024 * 1024).map(|i: usize| (i * 31 % 251) as u8).collect();
    let plain = must(2, "plain upload", upload_in_chunks(&a, &data, false).await);
    let encrypted = must(2, "encrypted upload", upload_in_chunks(&a, &data, true).await);
    check(
        2,
        "uploads",
        plain.get("url").is_some() && encrypted.get("file").is_some(),
        &format!(
            "plain answered {plain}, encrypted answered a file object: {}",
            encrypted.get("file").is_some()
        ),
    );
    pass(
        2,
        "uploads",
        &format!(
            "{} bytes plain and encrypted, in {} byte chunks",
            data.len(),
            crate::media::MAX_CHUNK_BYTES
        ),
    );

    // Step 3 — the file events; the encrypted one sent twice with one transaction id.
    let plain_event = must(
        3,
        "send the plain file event",
        backend_send_event(
            &a,
            &room_id,
            "m.room.message",
            serde_json::json!({ "msgtype": "m.file", "body": "plain.bin", "url": plain["url"], "info": { "size": data.len() } }),
            Some("media-plain"),
        )
        .await,
    );
    let content = serde_json::json!({ "msgtype": "m.file", "body": "secret.bin", "file": encrypted["file"], "info": { "size": data.len() } });
    let first = must(
        3,
        "send the encrypted file event",
        backend_send_event(&a, &room_id, "m.room.message", content.clone(), Some("media-enc")).await,
    );
    let again = must(
        3,
        "retry it",
        backend_send_event(&a, &room_id, "m.room.message", content, Some("media-enc")).await,
    );
    check(
        3,
        "retry",
        first == again,
        &format!("the retry answered {again}, the send {first}"),
    );
    pass(3, "file events", "two file events; the retry kept the event id");

    // Step 4 — B finds both in its history and downloads them byte for byte.
    let sources = must(
        4,
        "B sees the file events",
        poll(Duration::from_secs(30), || {
            let room_id = room_id.clone();
            let (plain_event, first) = (plain_event.clone(), first.clone());
            let b = &b;
            async move {
                let page = backend_room_history(b, &room_id, None, Some(20)).await?;
                let media = |id: &str| {
                    page.messages
                        .iter()
                        .find(|m| m.event_id == id && !m.utd)
                        .and_then(|m| m.media.clone())
                };
                Ok(media(&plain_event).zip(media(&first)))
            }
        })
        .await,
    );
    let plain_back = must(4, "download plain", download_in_chunks(&b, sources.0).await);
    let encrypted_back = must(4, "download encrypted", download_in_chunks(&b, sources.1).await);
    check(
        4,
        "download",
        plain_back == data && encrypted_back == data,
        "both downloads equal the upload",
    );
    pass(4, "downloads", "B downloaded and decrypted both files, byte for byte");

    // Step 5 — a missing file is a clean 404; a handle of A is unknown to B.
    let missing = backend_media_download(
        &b,
        matrix_sdk::ruma::events::room::MediaSource::Plain(
            format!(
                "mxc://{}/doesnotexist",
                info_a.user_id.split(':').nth(1).unwrap_or("localhost")
            )
            .into(),
        ),
        None,
    )
    .await
    .expect_err("a missing file");
    check(
        5,
        "missing file",
        missing.contains("404") || missing.contains("M_NOT_FOUND"),
        &format!("got {missing}"),
    );
    let handle = must(5, "A's transfer", backend_media_upload_begin(&a, "text/plain", 1)).handle;
    let foreign = backend_media_close(&b, handle);
    check(5, "foreign handle", foreign.is_err(), "B cannot close A's transfer");
    must(5, "A closes its transfer", backend_media_close(&a, handle));
    pass(
        5,
        "errors",
        &format!("missing file: {missing}; A's handle is unknown to B"),
    );

    must(6, "logout B", backend_logout(&b, false).await);
    must(6, "logout A", backend_logout(&a, false).await);
    pass(6, "logout", "both sessions logged out");
}

/// Waits for a sync delta of `state` that `pick` accepts.
async fn wait_delta<T>(
    state: &BackendState,
    timeout: Duration,
    mut pick: impl FnMut(&serde_json::Value) -> Option<T>,
) -> Result<T, String> {
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("no matching sync delta within {} s", timeout.as_secs()));
        }
        let feed = inner_of(state)?.sync_feed.clone().ok_or("no sync feed")?;
        let delta = wait_sync(&feed, remaining.min(Duration::from_secs(5))).await?;
        if let Some(found) = pick(&delta) {
            return Ok(found);
        }
    }
}

/// Phase 7 — the call bridge (#299): A and B in an encrypted room; A reads
/// the room state, sends a MatrixRTC membership that B receives live, sends
/// the media key to B's device Olm-encrypted (B sees it as encrypted, from A's
/// verified device, and no key material of the SDK) and gets an OpenID token.
async fn phase_7(env: &AcceptanceEnv) {
    let base = &env.base;
    let a = BackendState::default();
    let b = BackendState::default();
    let hs = &env.homeserver;
    let info_a = must(
        1,
        "login A",
        run_login(&a, base, hs, &env.a_user, &env.a_pass, "call A").await,
    );
    let info_b = must(
        1,
        "login B",
        run_login(&b, base, hs, &env.b_user, &env.b_pass, "call B").await,
    );
    let client_a = must(1, "A's client", client_of(&a));
    let mut request = create_room_api::Request::new();
    request.name = Some("Diddy acceptance call".to_owned());
    request.preset = Some(RoomPreset::TrustedPrivateChat);
    request.invite = vec![info_b.user_id.parse().expect("B's user id")];
    request.initial_state =
        vec![
            InitialStateEvent::with_empty_state_key(RoomEncryptionEventContent::with_recommended_defaults())
                .to_raw_any(),
        ];
    let room = must(
        1,
        "create the room",
        client_a.create_room(request).await.map_err(|e| e.to_string()),
    );
    let room_id = room.room_id().to_string();
    must(
        1,
        "B joins",
        poll(Duration::from_secs(30), || async {
            Ok(backend_join(&b, &room_id).await.ok().map(|_| ()))
        })
        .await,
    );
    pass(1, "room", &format!("{room_id} with both"));

    // Step 2 — room state as the widget reads it.
    let members = must(
        2,
        "read member state",
        poll(Duration::from_secs(30), || async {
            let members = crate::rtc::backend_room_state(&a, &room_id, "m.room.member", None).await?;
            Ok((members.len() >= 2).then_some(members))
        })
        .await,
    );
    let create = must(
        2,
        "read create state",
        crate::rtc::backend_room_state(&a, &room_id, "m.room.create", Some("")).await,
    );
    check(
        2,
        "room state",
        create.len() == 1 && create[0]["room_id"] == room_id.as_str(),
        "the create event with its room id",
    );
    pass(
        2,
        "room state",
        &format!("{} member events and the create event", members.len()),
    );

    // Step 3 — A's call membership reaches B live.
    let state_key = format!("_{}_{}_m.call", info_a.user_id, info_a.device_id);
    let member_content = serde_json::json!({
        "application": "m.call", "call_id": "", "scope": "m.room", "device_id": info_a.device_id,
        "expires": 14_400_000, "focus_active": { "type": "livekit", "focus_selection": "oldest_membership" },
        "foci_preferred": [{ "type": "livekit", "livekit_service_url": "https://livekit.invalid" }]
    });
    must(
        3,
        "send the membership",
        crate::rtc::backend_send_state(
            &a,
            &room_id,
            "org.matrix.msc3401.call.member",
            &state_key,
            member_content,
        )
        .await,
    );
    let seen = must(
        3,
        "B receives the membership",
        wait_delta(&b, Duration::from_secs(30), |delta| {
            delta["rtcEvents"]
                .as_array()?
                .iter()
                .find(|e| {
                    e["roomId"] == room_id.as_str()
                        && e["event"]["type"] == "org.matrix.msc3401.call.member"
                        && e["event"]["state_key"] == state_key.as_str()
                })
                .cloned()
        })
        .await,
    );
    pass(3, "membership", &format!("B got {} live", seen["event"]["type"]));

    // Step 4 — the media key to B's device, Olm-encrypted.
    let mut messages = crate::rtc::ToDeviceMessages::new();
    messages.entry(info_b.user_id.clone()).or_default().insert(
        info_b.device_id.clone(),
        serde_json::json!({ "keys": { "index": 0, "key": "c2VjcmV0" }, "room_id": room_id, "member": { "claimed_device_id": info_a.device_id } }),
    );
    let sent = must(
        4,
        "send the key",
        crate::rtc::backend_send_to_device(&a, "io.element.call.encryption_keys", true, messages).await,
    );
    check(
        4,
        "send the key",
        sent["failures"].as_array().is_some_and(Vec::is_empty),
        &format!("failures: {sent}"),
    );
    let received = must(
        4,
        "B receives the key",
        wait_delta(&b, Duration::from_secs(30), |delta| {
            delta["toDevice"]
                .as_array()?
                .iter()
                .find(|m| m["type"] == "io.element.call.encryption_keys")
                .cloned()
        })
        .await,
    );
    check(
        4,
        "B receives the key",
        received["encrypted"] == true
            && received["sender"] == info_a.user_id.as_str()
            && received["senderDevice"] == info_a.device_id.as_str()
            && received["content"]["keys"]["key"] == "c2VjcmV0",
        &format!("received {received}"),
    );
    pass(4, "media key", "B got the key Olm-encrypted from A's device");

    // Step 5 — the OpenID token for the call focus.
    let token = must(5, "openid", crate::rtc::backend_openid_token(&a).await);
    check(
        5,
        "openid",
        token["access_token"].as_str().is_some_and(|t| !t.is_empty()) && token["matrix_server_name"].is_string(),
        "an OpenID token with the server name",
    );
    pass(5, "openid", &format!("token for {}", token["matrix_server_name"]));

    must(6, "logout B", backend_logout(&b, false).await);
    must(6, "logout A", backend_logout(&a, false).await);
    pass(6, "logout", "both sessions logged out");
}

/// The `verification` entries of a delta that belong to `flow_id`.
fn flow_updates<'a>(delta: &'a serde_json::Value, flow_id: &'a str) -> impl Iterator<Item = &'a serde_json::Value> {
    delta["verification"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |entry| entry["flowId"] == flow_id)
}

/// Phase 8 — presence, the local key backup and the interactive self-verification: A on two
/// devices (the first one unlocked with the recovery key of phase 3, so it holds the
/// cross-signing keys). The own presence is set and read back; the room keys of an encrypted
/// message move from device 1 to device 2 through export and import; device 2 asks to be
/// verified, device 1 accepts, device 2 starts the emoji flow, both see the same emojis and
/// confirm — and the server then shows device 2 as signed by A's identity.
async fn phase_8(env: &AcceptanceEnv) {
    use crate::user_presence::{backend_get_presence, backend_set_presence, Presence};
    use crate::verification::{
        backend_verification_accept, backend_verification_confirm_sas, backend_verification_request,
        backend_verification_start_sas,
    };

    let base = &env.base;
    let second = base.join("second-device");
    let hs = &env.homeserver;
    let key = must(1, "read the recovery key", read_recovery_file(base));
    let a1 = BackendState::default();
    let a2 = BackendState::default();
    let info1 = must(
        1,
        "A logs in (device 1)",
        run_login(&a1, base, hs, &env.a_user, &env.a_pass, "verify 1").await,
    );
    must(1, "device 1 unlocks recovery", backend_recover(&a1, &key).await);
    let info2 = must(
        1,
        "A logs in (device 2)",
        run_login(&a2, &second, hs, &env.a_user, &env.a_pass, "verify 2").await,
    );
    check(1, "two devices", info1.device_id != info2.device_id, "the devices differ");
    let before = must(1, "device 2 encryption state", backend_encryption_state(&a2).await);
    check(1, "device 2 starts unverified", !before.device_verified, "a new device is not verified");
    pass(1, "two devices", &format!("{} and {}", info1.device_id, info2.device_id));

    // Step 2 — the own presence, set and read back.
    let me: matrix_sdk::ruma::OwnedUserId = info1.user_id.parse().expect("A's user id");
    must(
        2,
        "set presence",
        backend_set_presence(&a1, Presence::Unavailable, Some("away".to_owned())).await,
    );
    let seen = must(
        2,
        "read the presence",
        poll(Duration::from_secs(30), || async {
            let answer = serde_json::to_value(backend_get_presence(&a1, me.clone()).await?).map_err(|e| e.to_string())?;
            Ok((answer["presence"] == "unavailable").then_some(answer))
        })
        .await,
    );
    check(2, "presence message", seen["statusMsg"] == "away", &format!("the status message came back: {seen}"));
    must(2, "back online", backend_set_presence(&a1, Presence::Online, None).await);
    pass(2, "presence", "unavailable with a status message, read back, then online again");

    // Step 3 — the room keys of an encrypted message reach device 2 through export and import.
    let client = must(3, "device 1 client", client_of(&a1));
    let mut request = create_room_api::Request::new();
    request.name = Some("Diddy acceptance keys".to_owned());
    request.preset = Some(RoomPreset::PrivateChat);
    request.initial_state =
        vec![
            InitialStateEvent::with_empty_state_key(RoomEncryptionEventContent::with_recommended_defaults())
                .to_raw_any(),
        ];
    let room = must(3, "create the room", client.create_room(request).await.map_err(|e| e.to_string()));
    let room_id = room.room_id().to_string();
    let room = must(3, "the room in the client", client.get_room(room.room_id()).ok_or("room unknown"));
    must(3, "the room is synced", wait_room_synced(&room, Duration::from_secs(30)).await);
    must(3, "send an encrypted message", send_message_core(&a1, &room_id, "Abnahme Schluessel").await);
    let exported = must(3, "export the keys", crate::room_keys::backend_export_room_keys(&a1, base).await);
    let list: serde_json::Value = must(3, "the export is JSON", serde_json::from_str(&exported));
    let session_id = list
        .as_array()
        .and_then(|keys| keys.iter().find(|key| key["room_id"] == room_id.as_str()))
        .and_then(|key| key["session_id"].as_str())
        .map(str::to_owned);
    check(3, "export holds the room's key", session_id.is_some(), "a key of the new room is exported");
    must(
        3,
        "import on device 2",
        crate::room_keys::backend_import_room_keys(&a2, &second, &exported).await,
    );
    let again = must(3, "export on device 2", crate::room_keys::backend_export_room_keys(&a2, &second).await);
    check(
        3,
        "device 2 holds the key",
        again.contains(session_id.as_deref().unwrap_or("-")),
        "the imported key is exported again",
    );
    must(
        3,
        "keys must not stay on disk",
        std::fs::read_dir(base)
            .and_then(|dir| {
                let leftovers = dir.flatten().filter(|e| e.file_name().to_string_lossy().starts_with("room-keys-")).count();
                if leftovers == 0 { Ok(()) } else { Err(std::io::Error::other("a temporary key file is left")) }
            }),
    );
    pass(3, "room keys", "exported on device 1, imported on device 2, no temporary file left");

    // Step 4 — the interactive verification of device 2 from device 1.
    let flow = must(4, "device 2 asks", backend_verification_request(&a2, None).await);
    let timeout = Duration::from_secs(30);
    must(
        4,
        "device 1 sees the request",
        wait_delta(&a1, timeout, |delta| {
            flow_updates(delta, &flow)
                .find(|e| e["phase"] == "requested" && e["isSelf"] == true)
                .map(|_| ())
        })
        .await,
    );
    must(4, "device 1 accepts", backend_verification_accept(&a1, &flow).await);
    must(
        4,
        "device 2 sees ready",
        wait_delta(&a2, timeout, |delta| {
            flow_updates(delta, &flow).find(|e| e["phase"] == "ready").map(|_| ())
        })
        .await,
    );
    must(4, "device 2 starts the emoji flow", backend_verification_start_sas(&a2, &flow).await);
    let emojis = |state: &BackendState| {
        let flow = flow.clone();
        let feed = inner_of(state).ok().and_then(|inner| inner.sync_feed.clone());
        async move {
            let feed = feed.ok_or("no sync feed")?;
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("no emojis within 30 s".to_owned());
                }
                let delta = wait_sync(&feed, remaining.min(Duration::from_secs(5))).await?;
                let found = flow_updates(&delta, &flow)
                    .find(|e| e["phase"] == "started" && e["emojis"].is_array())
                    .map(|e| e["emojis"].clone());
                if let Some(found) = found {
                    return Ok::<_, String>(found);
                }
            }
        }
    };
    let on_1 = must(4, "device 1 sees emojis", emojis(&a1).await);
    let on_2 = must(4, "device 2 sees emojis", emojis(&a2).await);
    check(
        4,
        "same emojis",
        on_1 == on_2 && on_1.as_array().is_some_and(|list| list.len() == 7),
        &format!("both sides show the same seven emojis: {on_1} / {on_2}"),
    );
    must(4, "device 1 confirms", backend_verification_confirm_sas(&a1, &flow).await);
    must(4, "device 2 confirms", backend_verification_confirm_sas(&a2, &flow).await);
    for (who, state) in [("device 1", &a1), ("device 2", &a2)] {
        must(
            4,
            &format!("{who} is done"),
            wait_delta(state, timeout, |delta| {
                flow_updates(delta, &flow).find(|e| e["phase"] == "done").map(|_| ())
            })
            .await,
        );
    }
    let verified = must(
        4,
        "device 2 is signed",
        poll(Duration::from_secs(30), || async {
            Ok(backend_encryption_state(&a2).await?.device_verified.then_some(()))
        })
        .await,
    );
    let _ = verified;
    pass(4, "verification", "device 2 asked, device 1 accepted, same emojis, both done, device 2 verified");

    // Step 5 — a cancelled flow ends as cancelled on both sides.
    let flow = must(5, "device 2 asks again", backend_verification_request(&a2, None).await);
    must(
        5,
        "device 1 sees the second request",
        wait_delta(&a1, timeout, |delta| {
            flow_updates(delta, &flow).find(|e| e["phase"] == "requested").map(|_| ())
        })
        .await,
    );
    must(
        5,
        "device 1 cancels",
        crate::verification::backend_verification_cancel(&a1, &flow, false).await,
    );
    must(
        5,
        "device 2 sees the cancellation",
        wait_delta(&a2, timeout, |delta| {
            flow_updates(delta, &flow).find(|e| e["phase"] == "cancelled").map(|_| ())
        })
        .await,
    );
    pass(5, "cancel", "the other side saw the flow cancelled");

    must(6, "logout device 2", run_logout(&a2, LifecycleHooks::default()).await);
    must(6, "logout device 1", run_logout(&a1, LifecycleHooks::default()).await);
    pass(6, "logout", "both devices logged out");
}

/// Phase 9 — rooms, spaces and notifications (`room_tools.rs`) through the sidecar protocol: a space and a
/// room in it, the hierarchy, a single event and jump-to-time, local addresses and the directory, delayed
/// events (the CI Synapse enables MSC4140), the notification list and a room upgrade.
async fn phase_9(env: &AcceptanceEnv) {
    use serde_json::json;
    let backend = crate::protocol::Backend::new(env.base.join("room-tools"));
    must(
        1,
        "login A",
        backend
            .invoke(
                "backend_login",
                json!({ "homeserver": env.homeserver, "user": env.a_user, "password": env.a_pass, "deviceName": "tools A" }),
            )
            .await,
    );
    let call = |cmd: &'static str, args: serde_json::Value| backend.invoke(cmd, args);
    let space = must(
        1,
        "create the space",
        call(
            "backend_create_room",
            json!({ "options": { "name": "Diddy acceptance space", "creation_content": { "type": "m.space" }, "preset": "public_chat" } }),
        )
        .await,
    );
    let room = must(
        1,
        "create the room",
        call(
            "backend_create_room",
            json!({ "options": { "name": "Diddy acceptance tools", "preset": "public_chat" } }),
        )
        .await,
    );
    let (space, room) = (space.as_str().unwrap_or_default().to_owned(), room.as_str().unwrap_or_default().to_owned());
    must(
        1,
        "link the room into the space",
        call(
            "backend_send_state",
            json!({ "roomId": space, "eventType": "m.space.child", "stateKey": room,
                "content": { "via": ["localhost"] } }),
        )
        .await,
    );
    pass(1, "setup", &format!("space {space} with room {room}"));

    // Step 2 — the hierarchy lists the space first and the child with its state event.
    let hierarchy = must(
        2,
        "hierarchy",
        poll(Duration::from_secs(30), || async {
            let page = call("backend_space_hierarchy", json!({ "roomId": space })).await.map_err(|e| e.to_string())?;
            Ok((page["rooms"].as_array().is_some_and(|rooms| rooms.len() == 2)).then_some(page))
        })
        .await,
    );
    check(
        2,
        "hierarchy",
        hierarchy["rooms"][0]["roomId"] == space.as_str()
            && hierarchy["rooms"][0]["roomType"] == "m.space"
            && hierarchy["rooms"][0]["childrenState"][0]["stateKey"] == room.as_str()
            && hierarchy["rooms"][1]["roomId"] == room.as_str()
            && hierarchy["nextBatch"].is_null(),
        &format!("hierarchy: {hierarchy}"),
    );
    pass(2, "hierarchy", "the space, then its room, with the child state event");

    // Step 3 — a single event and jump to time.
    let sent_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let event_id = must(
        3,
        "send a message",
        call("backend_send_message", json!({ "roomId": room, "body": "Abnahme room tools" })).await,
    );
    let fetched = must(
        3,
        "room event",
        poll(Duration::from_secs(30), || async {
            let event = call("backend_room_event", json!({ "roomId": room, "eventId": event_id })).await.map_err(|e| e.to_string())?;
            Ok((!event.is_null()).then_some(event))
        })
        .await,
    );
    check(3, "room event", fetched["body"] == "Abnahme room tools", &format!("event: {fetched}"));
    let found = must(
        3,
        "timestamp to event",
        call("backend_timestamp_to_event", json!({ "roomId": room, "ts": sent_at.saturating_sub(60_000), "dir": "f" })).await,
    );
    check(3, "timestamp to event", found["eventId"].is_string() && found["ts"].is_u64(), &format!("found: {found}"));
    let gone = call("backend_room_event", json!({ "roomId": room, "eventId": "$doesnotexist:localhost" })).await;
    check(3, "missing event", matches!(&gone, Ok(value) if value.is_null()) || gone.is_err(), "a missing event is null or an error");
    pass(3, "events", "room event decrypted, jump to time found an event");

    // Step 4 — addresses, directory and visibility.
    let local = format!("#diddy-tools-{}:localhost", std::process::id());
    must(4, "set alias", call("backend_set_room_alias", json!({ "roomId": room, "alias": local })).await);
    let taken = call("backend_set_room_alias", json!({ "roomId": space, "alias": local })).await;
    check(4, "alias in use", taken.as_ref().err().is_some_and(|e| e.to_string().contains("M_ROOM_IN_USE")), "a taken alias is refused");
    let aliases = must(4, "aliases", call("backend_room_aliases", json!({ "roomId": room })).await);
    check(4, "aliases", aliases["aliases"].as_array().is_some_and(|l| l.iter().any(|a| a == local.as_str())), &format!("{aliases}"));
    must(4, "publish", call("backend_set_room_visibility", json!({ "roomId": room, "visibility": "public" })).await);
    let visible = must(4, "visibility", call("backend_get_room_visibility", json!({ "roomId": room })).await);
    check(4, "visibility", visible["visibility"] == "public", &format!("{visible}"));
    must(4, "unpublish", call("backend_set_room_visibility", json!({ "roomId": room, "visibility": "private" })).await);
    let visible = must(4, "visibility", call("backend_get_room_visibility", json!({ "roomId": room })).await);
    check(4, "visibility", visible["visibility"] == "private", &format!("{visible}"));
    must(4, "delete alias", call("backend_delete_room_alias", json!({ "alias": local })).await);
    pass(4, "addresses", "alias set, refused when taken, listed, deleted; directory listing toggled");

    // Step 5 — delayed events: scheduled, listed, cancelled; never in plain text for an encrypted room.
    let delayed = must(
        5,
        "schedule",
        call(
            "backend_send_delayed_event",
            json!({ "roomId": room, "eventType": "m.room.message", "delayMs": 3_600_000,
                "content": { "msgtype": "m.text", "body": "Abnahme delayed" } }),
        )
        .await,
    );
    let delay_id = delayed["delayId"].as_str().unwrap_or_default().to_owned();
    let list = must(5, "list", call("backend_delayed_events_list", json!({})).await);
    check(
        5,
        "list",
        list["events"].as_array().is_some_and(|events| events.iter().any(|e| e["delayId"] == delay_id.as_str() && e["roomId"] == room.as_str())),
        &format!("{list}"),
    );
    must(5, "cancel", call("backend_update_delayed_event", json!({ "delayId": delay_id, "action": "cancel" })).await);
    let list = must(5, "list after cancel", call("backend_delayed_events_list", json!({})).await);
    check(
        5,
        "list after cancel",
        !list["events"].as_array().is_some_and(|events| events.iter().any(|e| e["delayId"] == delay_id.as_str())),
        &format!("{list}"),
    );
    pass(5, "delayed events", "scheduled, listed and cancelled on the server");

    // Step 6 — the notification list answers (the account has no unread notification worth asserting).
    let notifications = must(6, "notifications", call("backend_notifications", json!({ "limit": 5 })).await);
    check(6, "notifications", notifications["notifications"].is_array(), &format!("{notifications}"));
    pass(6, "notifications", &format!("{} entries", notifications["notifications"].as_array().map_or(0, Vec::len)));

    // Step 7 — a room upgrade leaves a tombstone that names the replacement.
    let upgraded = must(
        7,
        "upgrade",
        call("backend_upgrade_room", json!({ "roomId": room, "newVersion": "10" })).await,
    );
    check(7, "upgrade", upgraded["replacementRoom"].is_string(), &format!("{upgraded}"));
    pass(7, "upgrade", &format!("replacement {}", upgraded["replacementRoom"]));

    must(8, "logout", call("backend_logout", json!({})).await);
    pass(8, "logout", "A logged out");
}

/// The automated acceptance (docs/rust-backend.md, "Abnahme auf einem Mac —
/// automatisiert"): one phase per `cargo test` process — that is what makes
/// "the app restarts" a real restart. `DIDDY_ACCEPTANCE_PHASE` selects the
/// phase; the workflow `.github/workflows/backend-acceptance.yml` runs the
/// three phases against a real Synapse on a macOS runner.
#[tokio::test]
#[ignore = "needs a homeserver and the acceptance environment; run via .github/workflows/backend-acceptance.yml"]
async fn acceptance() {
    let env = env_config();
    println!(
        "ACCEPTANCE PHASE {}: homeserver {}, base {}, message text \"Abnahme {}\"",
        env.phase,
        env.homeserver,
        env.base.display(),
        env.sha
    );
    match env.phase {
        1 => phase_1(&env).await,
        2 => phase_2(&env).await,
        3 => phase_3(&env).await,
        4 => phase_4(&env).await,
        5 => phase_5(&env).await,
        6 => phase_6(&env).await,
        7 => phase_7(&env).await,
        8 => phase_8(&env).await,
        9 => phase_9(&env).await,
        other => panic!("DIDDY_ACCEPTANCE_PHASE must be 1 to 9, got {other}"),
    }
}
