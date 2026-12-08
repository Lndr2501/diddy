/**
 * The pure contracts of Diddy's native Rust media path (#298).
 *
 * The Rust backend fetches, caches and streams media, and the renderer has to agree
 * with it on three things before a single byte moves: which `mxc://` URI is actually
 * well formed, which cache entry belongs to which account, and how a transfer is
 * framed into NDJSON lines. This module is exactly that agreement.
 *
 * It deliberately imports nothing — no `matrix-js-sdk`, no React, no DOM beyond the
 * platform `URL` — so it stays unit-testable without a browser (see
 * cinny/tests/nativeMediaContract.test.cjs) and can be mirrored on iOS and Android
 * without dragging the SDK along.
 */

/**
 * Raw bytes a media response may carry in one NDJSON line before it has to be
 * streamed. 4 MiB becomes ~5.33 MiB as base64 (4/3 inflation) plus JSON framing,
 * which stays safely under the 16 MiB NDJSON line limit of the backend bridge.
 */
export const DEFAULT_MAX_INLINE_BYTES = 4 * 1024 * 1024;

/** Bytes of a streamed media response carried per NDJSON line. */
export const DEFAULT_STREAM_CHUNK_BYTES = 512 * 1024;

/** The two halves of a well formed `mxc://serverName/mediaId` URI. */
export type ParsedMxcUri = {
  serverName: string;
  mediaId: string;
};

/** One thumbnail request: a size plus how the homeserver is meant to reach it. */
export type MediaThumbnailVariant = {
  width: number;
  height: number;
  method: 'crop' | 'scale';
};

/**
 * How a media transfer is framed. `inline` is the whole response in a single NDJSON
 * line, `stream` is `chunkCount` lines of at most `chunkBytes` raw bytes each.
 */
export type MediaTransferPlan = {
  mode: 'inline' | 'stream';
  chunkBytes: number;
  chunkCount: number;
};

export type MediaErrorCode =
  | 'unauthorized'
  | 'not_found'
  | 'too_large'
  | 'server_error'
  | 'unknown';

/** A media failure the UI can act on: what went wrong and whether to try again. */
export type MediaErrorInfo = {
  code: MediaErrorCode;
  retryable: boolean;
};

const MXC_PREFIX = 'mxc://';

/** A DNS label: letters, digits and inner hyphens, never a leading or trailing one. */
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/**
 * Matrix media IDs are opaque and arrive base64-ish, so only the characters that
 * cannot be confused with URI structure survive: this also rejects every
 * percent-encoding (`%2f`, `%5c`, `%25`, …), whitespace and control characters.
 */
const MEDIA_ID = /^[A-Za-z0-9._-]+$/;

const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const MAX_LABELS = 128;

/**
 * `serverName` has to be a hostname with an optional port, because the renderer turns
 * it into `https://<serverName>/_matrix/media/v3/download/…`. Anything else (a path,
 * a query, a stray colon) would either break that URL or let one mxc URI impersonate
 * another. IPv6 literals in brackets are not accepted: no homeserver in the wild
 * advertises one in an mxc URI.
 */
const isHostName = (host: string): boolean => {
  let name = host;
  const colon = host.lastIndexOf(':');
  if (colon !== -1) {
    const port = host.slice(colon + 1);
    name = host.slice(0, colon);
    if (!/^\d{1,5}$/.test(port)) return false;
    const portNumber = Number(port);
    if (portNumber < 1 || portNumber > 65535) return false;
  }
  if (name.length === 0 || name.length > MAX_HOST_LENGTH) return false;
  const labels = name.split('.');
  if (labels.length > MAX_LABELS) return false;
  // An IPv4 literal: four decimal labels, each a valid octet.
  if (labels.length === 4 && labels.every((label) => /^\d{1,3}$/.test(label))) {
    return labels.every((label) => Number(label) <= 255);
  }
  return (
    labels.length > 0 &&
    labels.every(
      (label) => label.length > 0 && label.length <= MAX_LABEL_LENGTH && HOST_LABEL.test(label)
    )
  );
};

/**
 * Splits an `mxc://serverName/mediaId` URI into its two halves.
 *
 * Returns `null` for anything the media path could not use: a wrong or uppercase
 * scheme (the spec is case-sensitive), a missing or extra `/`, an empty half, `..`,
 * a backslash, percent-encoding, whitespace or control characters, or a server name
 * that is not a hostname with an optional port. Callers must not build URLs from a
 * URI this accepted without checking first.
 */
export const parseMxcUri = (uri: string): ParsedMxcUri | null => {
  if (typeof uri !== 'string' || !uri.startsWith(MXC_PREFIX)) return null;
  const rest = uri.slice(MXC_PREFIX.length);
  const slash = rest.indexOf('/');
  // No `/` at all, or an empty serverName (`mxc:///mediaId`).
  if (slash < 1) return null;
  // More than one `/` after the serverName: an extra path segment.
  if (rest.indexOf('/', slash + 1) !== -1) return null;
  const serverName = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1);
  if (mediaId.length === 0) return null;
  // A bare `.` is legal in a media ID, a traversal is not.
  if (serverName.includes('..') || mediaId.includes('..')) return null;
  if (!MEDIA_ID.test(mediaId)) return null;
  if (!isHostName(serverName)) return null;
  return { serverName, mediaId };
};

const isPositiveInteger = (value: number): boolean => Number.isInteger(value) && value > 0;

/** Prefix of every cache key, so keys from another subsystem cannot collide. */
const CACHE_KEY_PREFIX = 'diddy-media:v1:';

/**
 * The cache key of one media object for one account (#298).
 *
 * Binding the key to `sessionKey` is the point: protected media is authorized per
 * account, so Account A must never be served Account B's cached bytes. The key also
 * separates the original from every thumbnail variant, and one variant from another,
 * so a cached 96x96 crop cannot stand in for a 640x480 one.
 *
 * The session key is length-prefixed, which keeps the key unambiguous even when it
 * contains the separators itself. Returns `null` for a blank session key, an invalid
 * URI or a malformed variant.
 */
export const accountMediaCacheKey = (
  sessionKey: string,
  mxcUri: string,
  variant?: MediaThumbnailVariant
): string | null => {
  if (typeof sessionKey !== 'string') return null;
  const account = sessionKey.trim();
  if (account.length === 0) return null;
  const parsed = parseMxcUri(mxcUri);
  if (!parsed) return null;
  let target: string;
  if (!variant) {
    target = 'original';
  } else {
    const { width, height, method } = variant;
    if (!isPositiveInteger(width) || !isPositiveInteger(height)) return null;
    if (method !== 'crop' && method !== 'scale') return null;
    target = `${method}:${width}x${height}`;
  }
  return `${CACHE_KEY_PREFIX}${account.length}:${account}:${parsed.serverName}/${parsed.mediaId}:${target}`;
};

const assertNonNegativeInteger = (value: number, name: string): void => {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
};

const assertPositiveInteger = (value: number, name: string): void => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
};

/**
 * Decides how a media response of `byteLength` raw bytes reaches the renderer: in one
 * inline NDJSON line, or streamed in `chunkCount` chunks of `chunkBytes`.
 *
 * The inline limit exists because base64 inflates the payload by 4/3 before JSON
 * framing adds more; past it the response is streamed so no single NDJSON line can
 * exceed the backend's limit. Throws on a size that is not a non-negative integer, or
 * on limits that are not positive integers.
 */
export const planMediaTransfer = (
  byteLength: number,
  maxInlineBytes: number = DEFAULT_MAX_INLINE_BYTES,
  chunkBytes: number = DEFAULT_STREAM_CHUNK_BYTES
): MediaTransferPlan => {
  assertNonNegativeInteger(byteLength, 'byteLength');
  assertPositiveInteger(maxInlineBytes, 'maxInlineBytes');
  assertPositiveInteger(chunkBytes, 'chunkBytes');
  if (byteLength <= maxInlineBytes) {
    return {
      mode: 'inline',
      chunkBytes: byteLength,
      chunkCount: byteLength === 0 ? 0 : 1,
    };
  }
  return { mode: 'stream', chunkBytes, chunkCount: Math.ceil(byteLength / chunkBytes) };
};

/** The protocols a renderer URL may use: object URLs and plain web URLs. */
const SAFE_PROTOCOLS = new Set(['blob:', 'http:', 'https:']);

const ACCESS_TOKEN = /access_token/i;

/**
 * Whether a media URL is safe to hand to the renderer (#298).
 *
 * Only `blob:`, `http:` and `https:` pass. That rules out `file:` (the backend's local
 * path leaking into the web page), `javascript:` and `data:` (payloads that bypass the
 * media cache entirely), and relative URLs (which resolve against the app, not the
 * homeserver). A URL is also rejected when its query or fragment carries an
 * `access_token`, because that token would otherwise end up in the webview history, in
 * DevTools and in every screenshot. Unparseable URLs are rejected.
 */
export const isSafeRendererMediaUrl = (url: string): boolean => {
  if (typeof url !== 'string' || url.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!SAFE_PROTOCOLS.has(parsed.protocol)) return false;
  return !ACCESS_TOKEN.test(parsed.search) && !ACCESS_TOKEN.test(parsed.hash);
};

/**
 * Maps an HTTP status from the media endpoint onto a code the UI can act on.
 *
 * Only the failures worth another attempt are retryable: a timeout, a rate limit and
 * a server-side error. A missing media, a rejected token and an oversized response are
 * final — retrying them returns the same answer.
 */
export const mapMediaHttpError = (status: number): MediaErrorInfo => {
  if (status === 401 || status === 403) return { code: 'unauthorized', retryable: false };
  if (status === 404) return { code: 'not_found', retryable: false };
  if (status === 413) return { code: 'too_large', retryable: false };
  if (status === 408 || status === 429) return { code: 'server_error', retryable: true };
  if (Number.isInteger(status) && status >= 500 && status <= 599) {
    return { code: 'server_error', retryable: true };
  }
  return { code: 'unknown', retryable: false };
};
