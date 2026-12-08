/**
 * Media on the native session (issue #298): downloads and uploads through the
 * sidecar's bounded transfer commands, chunk by chunk, so files of any size
 * (also over the 16 MiB protocol line) work and can be cancelled. Bytes come
 * back as a `Blob`; the page never gets a URL that carries a token. Tested
 * against a fake session in cinny/tests/nativeMedia.test.cjs.
 *
 * - Download: `backend_media_download` fetches (and for an encrypted `file`
 *   decrypts and checks) the file in the sidecar, `backend_media_read` hands it
 *   out in chunks, `backend_media_close` frees it — also on abort or failure.
 * - Upload: `begin` reserves room, `append` sends chunks at their offset (a
 *   repeated chunk is accepted once), `finish` uploads plain (`url`) or
 *   encrypted for an encrypted room (`file`). The message itself goes out with
 *   `backend_send_event` under a transaction id, so retrying the send never
 *   posts twice.
 * - Errors map to `MediaErrorInfo` (`mapMediaHttpError`): 401/403, 404, 413 and
 *   M_TOO_LARGE are final, timeouts, 429 and 5xx retryable.
 */
import {
  DEFAULT_STREAM_CHUNK_BYTES,
  MediaErrorInfo,
  mapMediaHttpError,
} from './nativeMediaContract';
import type { BackendMediaSource, BackendThumbnail, BackendTransfer } from './rustBackend';

export type MediaSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export type TransferOptions = {
  signal?: AbortSignal;
  /** Bytes done and total, after every chunk. */
  onProgress?: (done: number, total: number) => void;
  chunkBytes?: number;
};

/** A media failure with the UI's code; `aborted` when the caller cancelled. */
export class NativeMediaError extends Error {
  readonly info: MediaErrorInfo | { code: 'aborted'; retryable: false };

  constructor(message: string, info: NativeMediaError['info']) {
    super(message);
    this.name = 'NativeMediaError';
    this.info = info;
  }
}

const messageOf = (err: unknown): string => {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : String(err);
};

/**
 * Reads the HTTP status and errcode from an SDK error text
 * (`the server returned an error: [404 / M_NOT_FOUND] …`).
 */
export const mediaErrorOf = (err: unknown): NativeMediaError => {
  if (err instanceof NativeMediaError) return err;
  const message = messageOf(err);
  const http =
    /\[(\d{3})\s*\/\s*([A-Z_]+)\]/.exec(message) ?? /\b(\d{3})\b.*?\b(M_[A-Z_]+)\b/.exec(message);
  if (http) return new NativeMediaError(message, mapMediaHttpError(Number(http[1]), http[2]));
  if (/^media too large|M_TOO_LARGE/.test(message)) {
    return new NativeMediaError(message, { code: 'too_large', retryable: false });
  }
  if (/timed out|did not answer|network|connection/i.test(message)) {
    return new NativeMediaError(message, { code: 'server_error', retryable: true });
  }
  return new NativeMediaError(message, { code: 'unknown', retryable: false });
};

const abortedError = () => new NativeMediaError('aborted', { code: 'aborted', retryable: false });

const throwIfAborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw abortedError();
};

const fromBase64 = (data: string): Uint8Array => {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  // Chunks of 32 KiB keep `String.fromCharCode` below the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

/** Downloads a file (or a thumbnail) of an event as a Blob. */
export const downloadNativeMedia = async (
  session: MediaSession,
  source: BackendMediaSource,
  mimetype: string,
  options: TransferOptions & { thumbnail?: BackendThumbnail } = {}
): Promise<Blob> => {
  const { signal, onProgress, thumbnail } = options;
  const chunkBytes = options.chunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES;
  throwIfAborted(signal);
  let transfer: BackendTransfer;
  try {
    transfer = await session.call<BackendTransfer>('backend_media_download', {
      source,
      ...(thumbnail ? { thumbnail } : {}),
    });
  } catch (err) {
    throw mediaErrorOf(err);
  }
  const parts: Uint8Array[] = [];
  let offset = 0;
  try {
    for (;;) {
      throwIfAborted(signal);
      // eslint-disable-next-line no-await-in-loop -- chunks are read in order, one at a time
      const chunk = await session.call<{ data: string; eof: boolean }>('backend_media_read', {
        handle: transfer.handle,
        offset,
        length: chunkBytes,
      });
      const bytes = fromBase64(chunk.data);
      parts.push(bytes);
      offset += bytes.length;
      onProgress?.(offset, transfer.size);
      if (chunk.eof) break;
      if (bytes.length === 0) throw new Error('media read made no progress');
    }
  } catch (err) {
    throw err instanceof NativeMediaError ? err : mediaErrorOf(err);
  } finally {
    session.call('backend_media_close', { handle: transfer.handle }).catch(() => undefined);
  }
  return new Blob(parts as BlobPart[], { type: mimetype });
};

/**
 * Uploads a file; resolves to the source for the event (`url`, or `file` when
 * `encrypt` is set for an encrypted room). Retries a failed chunk once at the
 * same offset; the sidecar accepts a repeated chunk without doubling it.
 */
export const uploadNativeMedia = async (
  session: MediaSession,
  file: Blob,
  options: TransferOptions & { encrypt: boolean }
): Promise<BackendMediaSource> => {
  const { signal, onProgress, encrypt } = options;
  const chunkBytes = options.chunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES;
  throwIfAborted(signal);
  let transfer: BackendTransfer;
  try {
    transfer = await session.call<BackendTransfer>('backend_media_upload_begin', {
      mimetype: file.type || 'application/octet-stream',
      size: file.size,
    });
  } catch (err) {
    throw mediaErrorOf(err);
  }
  let finished = false;
  try {
    for (let offset = 0; offset < file.size; offset += chunkBytes) {
      throwIfAborted(signal);
      // eslint-disable-next-line no-await-in-loop -- chunks go in order, one at a time
      const bytes = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
      const args = { handle: transfer.handle, offset, data: toBase64(bytes) };
      try {
        // eslint-disable-next-line no-await-in-loop
        await session.call('backend_media_upload_append', args);
      } catch (err) {
        if (!mediaErrorOf(err).info.retryable) throw err;
        // eslint-disable-next-line no-await-in-loop
        await session.call('backend_media_upload_append', args);
      }
      onProgress?.(Math.min(offset + chunkBytes, file.size), file.size);
    }
    throwIfAborted(signal);
    const source = await session.call<BackendMediaSource>('backend_media_upload_finish', {
      handle: transfer.handle,
      encrypt,
    });
    finished = true;
    return source;
  } catch (err) {
    throw err instanceof NativeMediaError ? err : mediaErrorOf(err);
  } finally {
    // `finish` takes the transfer itself; anything else (abort, failure) frees it here.
    if (!finished)
      session.call('backend_media_close', { handle: transfer.handle }).catch(() => undefined);
  }
};
