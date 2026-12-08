//! Media over the sidecar (#298): authenticated MXC downloads (plain and
//! end-to-end encrypted, with thumbnails), uploads (plain or encrypted for an
//! encrypted room) and the bounded, cancellable transfer that carries their
//! bytes over the NDJSON protocol.
//!
//! A whole file never travels in one protocol line (16 MiB limit,
//! `protocol::Limits`): a download is fetched into a *transfer* and read out
//! in base64 chunks of at most [`MAX_CHUNK_BYTES`]; an upload is appended to a
//! transfer in chunks and sent when it is complete. Transfers are numbered
//! handles that belong to the session that made them: a login, restore,
//! logout or shutdown drops every transfer ([`MediaTransfers::clear`]), and a
//! handle of another session is refused — account A never reads bytes that
//! were fetched with account B's token. Decryption and its integrity check
//! (SHA-256 of the ciphertext) happen inside the SDK; the SDK's media cache
//! lives in the account's own encrypted store. No temporary file, no token in
//! a URL: the page gets bytes, never a link.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use base64::Engine;
use matrix_sdk::media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings};
use matrix_sdk::ruma::events::room::MediaSource;
use matrix_sdk::ruma::{api::client::media::get_content_thumbnail::v3::Method, UInt};
use serde::{Deserialize, Serialize};

/// Largest chunk one `backend_media_read` / `backend_media_upload_append`
/// carries (raw bytes; base64 makes it 4/3 larger, well below the line limit).
pub const MAX_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// Bytes all open transfers of the process may hold together.
pub const MAX_HELD_BYTES: u64 = 512 * 1024 * 1024;

/// Time a renderer can leave a transfer idle, including one whose IPC answer was lost.
const TRANSFER_IDLE: Duration = Duration::from_secs(60);

/// Open transfers of the process, keyed by handle.
#[derive(Clone, Default)]
pub struct MediaTransfers {
    inner: Arc<Mutex<Transfers>>,
}

#[derive(Default)]
struct Transfers {
    next: u64,
    held: u64,
    open: HashMap<u64, Transfer>,
}

struct Transfer {
    /// The session generation that opened it.
    session: u64,
    deadline: Instant,
    kind: TransferKind,
}

enum TransferKind {
    Download { data: Vec<u8> },
    Upload { mimetype: String, size: u64, data: Vec<u8> },
}

impl Transfer {
    fn reserved(&self) -> u64 {
        match &self.kind {
            TransferKind::Download { data } => data.len() as u64,
            TransferKind::Upload { size, .. } => *size,
        }
    }
}

/// What a download or an upload start answers.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferInfo {
    pub handle: u64,
    pub size: u64,
}

/// One chunk read from a download.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chunk {
    pub data: String,
    pub eof: bool,
}

/// The thumbnail a download asks for instead of the file.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailRequest {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub method: Option<String>,
}

impl MediaTransfers {
    fn lock(&self) -> std::sync::MutexGuard<'_, Transfers> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Drops every transfer (session change): their bytes belong to a session that is gone.
    pub fn clear(&self) {
        let mut transfers = self.lock();
        transfers.open.clear();
        transfers.held = 0;
    }

    fn expire(&self, now: Instant) {
        let mut transfers = self.lock();
        let mut reclaimed = 0;
        transfers.open.retain(|_, transfer| {
            if transfer.deadline > now {
                return true;
            }
            reclaimed += transfer.reserved();
            false
        });
        transfers.held -= reclaimed;
    }

    pub(crate) async fn reap_idle(&self) {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            self.expire(Instant::now());
        }
    }

    fn insert(&self, session: u64, kind: TransferKind) -> Result<TransferInfo, String> {
        let transfer = Transfer { session, deadline: Instant::now() + TRANSFER_IDLE, kind };
        let reserved = transfer.reserved();
        let mut transfers = self.lock();
        if transfers.held + reserved > MAX_HELD_BYTES {
            return Err(format!(
                "media too large: {reserved} bytes would exceed the {MAX_HELD_BYTES} bytes open transfers may hold"
            ));
        }
        transfers.next += 1;
        let handle = transfers.next;
        transfers.held += reserved;
        transfers.open.insert(handle, transfer);
        Ok(TransferInfo { handle, size: reserved })
    }

    fn with<T>(
        &self,
        session: u64,
        handle: u64,
        f: impl FnOnce(&mut Transfer) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut transfers = self.lock();
        let transfer = transfers
            .open
            .get_mut(&handle)
            .ok_or_else(|| format!("unknown media transfer {handle}"))?;
        if transfer.session != session || transfer.deadline <= Instant::now() {
            return Err(format!("unknown media transfer {handle}"));
        }
        let result = f(transfer)?;
        transfer.deadline = Instant::now() + TRANSFER_IDLE;
        Ok(result)
    }

    fn take(&self, session: u64, handle: u64) -> Result<Transfer, String> {
        let mut transfers = self.lock();
        match transfers.open.get(&handle) {
            Some(transfer) if transfer.session == session && transfer.deadline > Instant::now() => {}
            _ => return Err(format!("unknown media transfer {handle}")),
        }
        let transfer = transfers.open.remove(&handle).expect("checked above");
        transfers.held = transfers.held.saturating_sub(transfer.reserved());
        Ok(transfer)
    }

    /// Keeps downloaded bytes for reading.
    pub fn open_download(&self, session: u64, data: Vec<u8>) -> Result<TransferInfo, String> {
        self.insert(session, TransferKind::Download { data })
    }

    /// Reads `length` bytes (at most [`MAX_CHUNK_BYTES`]) from `offset`.
    pub fn read(&self, session: u64, handle: u64, offset: u64, length: u64) -> Result<Chunk, String> {
        self.with(session, handle, |transfer| {
            let TransferKind::Download { data } = &transfer.kind else {
                return Err(format!("media transfer {handle} is an upload"));
            };
            let start = usize::try_from(offset).map_err(|_| "offset out of range".to_string())?;
            if start > data.len() {
                return Err(format!("offset {offset} is past the end ({} bytes)", data.len()));
            }
            let length = usize::try_from(length).unwrap_or(usize::MAX).min(MAX_CHUNK_BYTES);
            let end = start.saturating_add(length).min(data.len());
            Ok(Chunk {
                data: base64::engine::general_purpose::STANDARD.encode(&data[start..end]),
                eof: end == data.len(),
            })
        })
    }

    /// Reserves room for an upload of `size` bytes.
    pub fn open_upload(&self, session: u64, mimetype: &str, size: u64) -> Result<TransferInfo, String> {
        if mimetype.parse::<mime::Mime>().is_err() {
            return Err(format!("invalid mimetype {mimetype:?}"));
        }
        self.insert(
            session,
            TransferKind::Upload {
                mimetype: mimetype.to_owned(),
                size,
                data: Vec::new(),
            },
        )
    }

    /// Appends one chunk at `offset`. A chunk that was appended already (a
    /// retry after a lost answer) is accepted again without appending twice.
    pub fn append(&self, session: u64, handle: u64, offset: u64, chunk_b64: &str) -> Result<u64, String> {
        let chunk = base64::engine::general_purpose::STANDARD
            .decode(chunk_b64)
            .map_err(|_| "chunk is not base64".to_string())?;
        if chunk.len() > MAX_CHUNK_BYTES {
            return Err(format!("chunk larger than {MAX_CHUNK_BYTES} bytes"));
        }
        self.with(session, handle, |transfer| {
            let TransferKind::Upload { size, data, .. } = &mut transfer.kind else {
                return Err(format!("media transfer {handle} is a download"));
            };
            let have = data.len() as u64;
            let end = offset + chunk.len() as u64;
            if end == have && data[offset as usize..] == chunk[..] {
                return Ok(have);
            }
            if offset != have {
                return Err(format!("chunk at {offset}, expected {have}"));
            }
            if end > *size {
                return Err(format!("chunk ends at {end}, past the announced {size} bytes"));
            }
            data.extend_from_slice(&chunk);
            Ok(end)
        })
    }

    /// Takes a complete upload out of the registry.
    pub fn finish_upload(&self, session: u64, handle: u64) -> Result<(String, Vec<u8>), String> {
        let transfer = self.take(session, handle)?;
        match transfer.kind {
            TransferKind::Upload { mimetype, size, data } if data.len() as u64 == size => Ok((mimetype, data)),
            TransferKind::Upload { size, data, .. } => {
                Err(format!("upload incomplete: {} of {size} bytes", data.len()))
            }
            TransferKind::Download { .. } => Err(format!("media transfer {handle} is a download")),
        }
    }

    /// Ends a transfer early (cancelled download or upload).
    pub fn close(&self, session: u64, handle: u64) -> Result<(), String> {
        self.take(session, handle).map(|_| ())
    }

    #[cfg(test)]
    fn held(&self) -> u64 {
        self.lock().held
    }
}

/// The SDK request for a source, as the file or as a thumbnail.
pub fn request_for(
    source: MediaSource,
    thumbnail: Option<&ThumbnailRequest>,
) -> Result<MediaRequestParameters, String> {
    let format = match thumbnail {
        None => MediaFormat::File,
        Some(thumb) => {
            let method = match thumb.method.as_deref() {
                None | Some("scale") => Method::Scale,
                Some("crop") => Method::Crop,
                Some(other) => return Err(format!("unknown thumbnail method {other:?}")),
            };
            MediaFormat::Thumbnail(MediaThumbnailSettings::with_method(
                method,
                UInt::from(thumb.width),
                UInt::from(thumb.height),
            ))
        }
    };
    Ok(MediaRequestParameters { source, format })
}

#[cfg(test)]
mod tests {
    use super::*;

    const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

    #[test]
    fn a_download_is_read_in_chunks_until_eof() {
        let transfers = MediaTransfers::default();
        let data: Vec<u8> = (0..10u8).collect();
        let info = transfers.open_download(1, data.clone()).unwrap();
        assert_eq!(info.size, 10);
        let first = transfers.read(1, info.handle, 0, 4).unwrap();
        assert_eq!(B64.decode(first.data).unwrap(), &data[..4]);
        assert!(!first.eof);
        let rest = transfers.read(1, info.handle, 4, 100).unwrap();
        assert_eq!(B64.decode(rest.data).unwrap(), &data[4..]);
        assert!(rest.eof);
        assert!(transfers.read(1, info.handle, 11, 1).is_err());
        transfers.close(1, info.handle).unwrap();
        assert_eq!(transfers.held(), 0);
    }

    #[test]
    fn an_abandoned_download_expires_and_releases_capacity() {
        let transfers = MediaTransfers::default();
        let abandoned = transfers.open_download(1, vec![1; 42]).unwrap();
        let deadline = transfers.lock().open[&abandoned.handle].deadline;
        let active = transfers.open_upload(1, "image/png", 70).unwrap();
        transfers.lock().open.get_mut(&active.handle).unwrap().deadline = deadline + Duration::from_secs(1);

        transfers.expire(deadline);
        assert_eq!(transfers.held(), 70);
        assert!(transfers.read(1, abandoned.handle, 0, 42).is_err());
        assert!(transfers.close(1, active.handle).is_ok());
    }

    #[test]
    fn a_chunk_never_exceeds_the_limit() {
        let transfers = MediaTransfers::default();
        let info = transfers.open_download(1, vec![7; MAX_CHUNK_BYTES + 10]).unwrap();
        let chunk = transfers.read(1, info.handle, 0, u64::MAX).unwrap();
        assert_eq!(B64.decode(chunk.data).unwrap().len(), MAX_CHUNK_BYTES);
        assert!(!chunk.eof);
    }

    #[test]
    fn another_session_cannot_use_a_handle_and_clear_drops_everything() {
        let transfers = MediaTransfers::default();
        let info = transfers.open_download(1, vec![1, 2, 3]).unwrap();
        assert!(transfers
            .read(2, info.handle, 0, 3)
            .unwrap_err()
            .contains("unknown media transfer"));
        assert!(transfers.close(2, info.handle).is_err());
        transfers.clear();
        assert!(transfers.read(1, info.handle, 0, 3).is_err());
        assert_eq!(transfers.held(), 0);
    }

    #[test]
    fn uploads_append_in_order_accept_a_repeated_chunk_and_finish_when_complete() {
        let transfers = MediaTransfers::default();
        let info = transfers.open_upload(5, "image/png", 6).unwrap();
        assert_eq!(transfers.append(5, info.handle, 0, &B64.encode([1, 2, 3])).unwrap(), 3);
        // The answer was lost and the page sends the same chunk again: no second copy.
        assert_eq!(transfers.append(5, info.handle, 0, &B64.encode([1, 2, 3])).unwrap(), 3);
        assert!(
            transfers.append(5, info.handle, 5, &B64.encode([9])).is_err(),
            "a gap is refused"
        );
        assert!(transfers
            .finish_upload(5, info.handle)
            .unwrap_err()
            .contains("incomplete"));
        let info = transfers.open_upload(5, "image/png", 6).unwrap();
        transfers.append(5, info.handle, 0, &B64.encode([1, 2, 3])).unwrap();
        transfers.append(5, info.handle, 3, &B64.encode([4, 5, 6])).unwrap();
        assert!(transfers
            .append(5, info.handle, 6, &B64.encode([7]))
            .unwrap_err()
            .contains("past the announced"));
        let (mimetype, data) = transfers.finish_upload(5, info.handle).unwrap();
        assert_eq!((mimetype.as_str(), data), ("image/png", vec![1, 2, 3, 4, 5, 6]));
        assert_eq!(transfers.held(), 0);
        assert!(transfers.open_upload(5, "not a mime", 1).is_err());
    }

    #[test]
    fn open_transfers_have_a_memory_cap() {
        let transfers = MediaTransfers::default();
        let big = transfers
            .open_upload(1, "application/octet-stream", MAX_HELD_BYTES)
            .unwrap();
        let error = transfers.open_upload(1, "text/plain", 1).unwrap_err();
        assert!(error.starts_with("media too large"), "{error}");
        transfers.close(1, big.handle).unwrap();
        transfers.open_upload(1, "text/plain", 1).unwrap();
    }

    #[test]
    fn thumbnail_requests_map_to_the_sdk_format() {
        let source = MediaSource::Plain("mxc://hs/abc".into());
        let file = request_for(source.clone(), None).unwrap();
        assert!(matches!(file.format, MediaFormat::File));
        let thumb = request_for(
            source.clone(),
            Some(&ThumbnailRequest {
                width: 96,
                height: 64,
                method: Some("crop".into()),
            }),
        )
        .unwrap();
        match thumb.format {
            MediaFormat::Thumbnail(settings) => {
                assert_eq!(settings.method, Method::Crop);
                assert_eq!(u64::from(settings.width), 96);
            }
            MediaFormat::File => panic!("expected a thumbnail"),
        }
        assert!(request_for(
            source,
            Some(&ThumbnailRequest {
                width: 1,
                height: 1,
                method: Some("zoom".into())
            })
        )
        .is_err());
        // The page passes the event's `url` or `file` object as the source.
        let encrypted: MediaSource = serde_json::from_value(serde_json::json!({ "file": {
            "url": "mxc://hs/enc", "key": { "kty": "oct", "key_ops": ["encrypt","decrypt"], "alg": "A256CTR",
            "k": "qcHVMSgYg-71CauWBezXI5qkaRb0LuIy-Wx5kIaHMIA", "ext": true },
            "iv": "X85+XgHN+HEAAAAAAAAAAA", "hashes": { "sha256": "5qG4fFnbbVdlAB1Q72JDKwCagV6Dbkx9uds4rSak37c" }, "v": "v2" } }))
        .unwrap();
        assert!(matches!(encrypted, MediaSource::Encrypted(_)));
    }
}
