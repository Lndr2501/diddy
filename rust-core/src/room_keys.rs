//! Local Megolm key backup of the native session: `backend_export_room_keys`
//! (`{}` → `{keys}`) and `backend_import_room_keys` (`{keys}` → null).
//!
//! `keys` is the JSON list of exported room keys, the same text matrix-js-sdk's
//! `exportRoomKeysAsJson` / `importRoomKeysAsJson` read and write; the page
//! wraps it in its password-protected file. The SDK only exports to and imports
//! from an encrypted *file* (its crypto machine is not public), so each call
//! goes through one short-lived file in the sidecar's data directory, encrypted
//! with a random passphrase that never leaves this function; the file is
//! removed again whatever happens. The keys themselves are never logged and
//! never part of an error message.

use std::path::{Path, PathBuf};

use matrix_sdk::Client;
use matrix_sdk_crypto::{decrypt_room_key_export, encrypt_room_key_export, olm::ExportedRoomKey};
use rand::{rngs::OsRng, TryRngCore};

use crate::backend::{client_of, BackendState};

/// PBKDF2 rounds of the import's temporary file: its passphrase is random and
/// single-use, so the work factor only protects against nothing.
const IMPORT_ROUNDS: u32 = 1000;

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    OsRng
        .try_fill_bytes(&mut buf)
        .map_err(|_| "no random numbers available".to_string())?;
    Ok(buf.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Removes the temporary file when the call ends, however it ends.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn temp_file(dir: &Path) -> Result<(TempFile, String), String> {
    std::fs::create_dir_all(dir).map_err(|_| "could not prepare the key file".to_string())?;
    let path = dir.join(format!("room-keys-{}.tmp", random_hex(8)?));
    Ok((TempFile(path), random_hex(32)?))
}

/// Every room key this device holds, as the JSON list of exported keys.
pub(crate) async fn backend_export_room_keys(state: &BackendState, dir: &Path) -> Result<String, String> {
    let client = client_of(state)?;
    export_json(&client, dir).await
}

async fn export_json(client: &Client, dir: &Path) -> Result<String, String> {
    let (file, passphrase) = temp_file(dir)?;
    client
        .encryption()
        .export_room_keys(file.0.clone(), &passphrase, |_| true)
        .await
        .map_err(|_| "could not export the room keys".to_string())?;
    let path = file.0.clone();
    let json = tokio::task::spawn_blocking(move || {
        let _file = file;
        let input = std::fs::File::open(&path).map_err(|_| "could not read the exported room keys".to_string())?;
        let keys = decrypt_room_key_export(input, &passphrase)
            .map_err(|_| "could not read the exported room keys".to_string())?;
        serde_json::to_string(&keys).map_err(|_| "could not encode the room keys".to_string())
    })
    .await
    .map_err(|_| "room key export failed".to_string())??;
    Ok(json)
}

/// Imports a JSON list of exported room keys; keys the device already has in a
/// better version are kept as they are.
pub(crate) async fn backend_import_room_keys(state: &BackendState, dir: &Path, keys: &str) -> Result<(), String> {
    let client = client_of(state)?;
    let keys = parse_keys(keys)?;
    import_keys(&client, dir, &keys).await
}

/// The key list of an export; an error never quotes the text (it is secret).
fn parse_keys(json: &str) -> Result<Vec<ExportedRoomKey>, String> {
    serde_json::from_str(json).map_err(|_| "the room key file is not a list of exported room keys".to_string())
}

async fn import_keys(client: &Client, dir: &Path, keys: &[ExportedRoomKey]) -> Result<(), String> {
    let (file, passphrase) = temp_file(dir)?;
    let text = encrypt_room_key_export(keys, &passphrase, IMPORT_ROUNDS)
        .map_err(|_| "could not prepare the room keys".to_string())?;
    std::fs::write(&file.0, text).map_err(|_| "could not prepare the room keys".to_string())?;
    client
        .encryption()
        .import_room_keys(file.0.clone(), &passphrase)
        .await
        .map_err(|_| "could not import the room keys".to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_list_parses_and_secrets_stay_out_of_errors() {
        assert!(parse_keys("[]").unwrap().is_empty());
        let error = parse_keys("{\"session_key\": \"SECRET-KEY-MATERIAL\"").err().unwrap();
        assert!(!error.contains("SECRET"));
        let error = parse_keys("[{\"session_key\": \"SECRET-KEY-MATERIAL\"}]")
            .err()
            .unwrap();
        assert!(!error.contains("SECRET"));
    }

    #[test]
    fn the_temporary_file_goes_away() {
        let dir = std::env::temp_dir().join(format!("diddy-room-keys-{}", std::process::id()));
        let (file, passphrase) = temp_file(&dir).unwrap();
        assert_eq!(passphrase.len(), 64);
        std::fs::write(&file.0, "x").unwrap();
        let path = file.0.clone();
        drop(file);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
