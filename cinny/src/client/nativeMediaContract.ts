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
 * Hard NDJSON line cap of the Rust backend bridge (16 MiB).
 */
export const MAX_NDJSON_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Maximum raw bytes that fit into one NDJSON line after 4/3 base64 inflation
 * while leaving 64 KiB of headroom for JSON framing fields.
 */
export const MAX_NDJSON_RAW_BYTES = Math.floor(((MAX_NDJSON_LINE_BYTES - 64 * 1024) * 3) / 4);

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
 * Matrix media IDs are opaque and arrive base64url-ish, so only unreserved
 * path-safe characters without dots survive: this rejects bare `.` / `..` path
 * collapsing, percent-encoding (`%2f`, `%5c`, `%25`, …), whitespace and control
 * characters.
 */
const MEDIA_ID = /^[A-Za-z0-9_-]+$/;

const IPV6_LITERAL_CHARS = /^[0-9A-Fa-f:.]+$/;

const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const MAX_LABELS = 128;

const isValidPort = (port: string): boolean => {
  if (!/^\d{1,5}$/.test(port)) return false;
  const portNumber = Number(port);
  return portNumber >= 1 && portNumber <= 65535;
};

const isBracketedIpv6Host = (host: string): boolean => {
  const closeBracket = host.indexOf(']');
  if (closeBracket <= 1) return false;
  const inner = host.slice(1, closeBracket);
  if (!IPV6_LITERAL_CHARS.test(inner) || !inner.includes(':')) return false;
  const after = host.slice(closeBracket + 1);
  if (after.length > 0) {
    if (!after.startsWith(':') || !isValidPort(after.slice(1))) return false;
  }
  try {
    const parsed = new URL(`http://[${inner}]`);
    return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']');
  } catch {
    return false;
  }
};

/**
 * `serverName` has to be a Matrix server name — a DNS hostname, IPv4 literal or
 * bracketed IPv6 literal, each with an optional `:port` — because the renderer
 * and backend turn it into `https://<serverName>/_matrix/media/v3/download/…`.
 * Anything else (a path, a query, a stray colon) would either break that URL or
 * let one mxc URI impersonate another.
 */
const isHostName = (host: string): boolean => {
  if (host.startsWith('[')) {
    return isBracketedIpv6Host(host);
  }
  let name = host;
  const colon = host.lastIndexOf(':');
  if (colon !== -1) {
    const port = host.slice(colon + 1);
    name = host.slice(0, colon);
    if (!isValidPort(port)) return false;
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
 * scheme (the spec is case-sensitive), a missing or extra `/`, an empty half,
 * dots or traversal segments, a backslash, percent-encoding, whitespace or
 * control characters, or a server name that is not a hostname/IP literal with
 * an optional port. Callers must not build URLs from a URI this accepted without
 * checking first.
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
  if (!MEDIA_ID.test(mediaId)) return null;
  if (!isHostName(serverName)) return null;
  return { serverName, mediaId };
};

const isPositiveSafeInteger = (value: number): boolean =>
  Number.isSafeInteger(value) && value > 0;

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
 * The raw `sessionKey` is length-prefixed without trimming (trimming is only used
 * to reject blank keys), so distinct session keys such as `"session"` and
 * `" session "` never collide, and `serverName` case is preserved verbatim per
 * the Matrix specification. Returns `null` for a blank session key, an invalid
 * URI or a malformed variant.
 */
export const accountMediaCacheKey = (
  sessionKey: string,
  mxcUri: string,
  variant?: MediaThumbnailVariant
): string | null => {
  if (typeof sessionKey !== 'string' || sessionKey.trim().length === 0) return null;
  const parsed = parseMxcUri(mxcUri);
  if (!parsed) return null;
  let target: string;
  if (!variant) {
    target = 'original';
  } else {
    const { width, height, method } = variant;
    if (!isPositiveSafeInteger(width) || !isPositiveSafeInteger(height)) return null;
    if (method !== 'crop' && method !== 'scale') return null;
    target = `${method}:${width}x${height}`;
  }
  return `${CACHE_KEY_PREFIX}${sessionKey.length}:${sessionKey}:${parsed.serverName}/${parsed.mediaId}:${target}`;
};

const assertNonNegativeSafeInteger = (value: number, name: string): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, got ${String(value)}`);
  }
};

const assertPositiveFramedBytes = (value: number, name: string): void => {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_NDJSON_RAW_BYTES) {
    throw new RangeError(
      `${name} must be a positive safe integer <= ${MAX_NDJSON_RAW_BYTES}, got ${String(value)}`
    );
  }
};

/**
 * Decides how a media response of `byteLength` raw bytes reaches the renderer: in one
 * inline NDJSON line, or streamed in `chunkCount` chunks of `chunkBytes`.
 *
 * The inline and chunk limits exist because base64 inflates the payload by 4/3 before
 * JSON framing adds more; both limits are capped at `MAX_NDJSON_RAW_BYTES` so no
 * single NDJSON line can exceed the backend's 16 MiB line limit. For `byteLength === 0`,
 * the plan is `inline` with `chunkCount: 0` (zero payload chunks in an empty inline
 * response). Throws `RangeError` on unsafe/invalid sizes or limits above the line cap.
 */
export const planMediaTransfer = (
  byteLength: number,
  maxInlineBytes: number = DEFAULT_MAX_INLINE_BYTES,
  chunkBytes: number = DEFAULT_STREAM_CHUNK_BYTES
): MediaTransferPlan => {
  assertNonNegativeSafeInteger(byteLength, 'byteLength');
  assertPositiveFramedBytes(maxInlineBytes, 'maxInlineBytes');
  assertPositiveFramedBytes(chunkBytes, 'chunkBytes');
  if (byteLength <= maxInlineBytes) {
    return {
      mode: 'inline',
      chunkBytes: byteLength,
      chunkCount: byteLength === 0 ? 0 : 1,
    };
  }
  return { mode: 'stream', chunkBytes, chunkCount: Math.ceil(byteLength / chunkBytes) };
};

/** The web protocols allowed directly or as the origin of a `blob:` URL. */
const WEB_PROTOCOLS = new Set(['http:', 'https:']);

const ACCESS_TOKEN = /access_token/i;

/**
 * Checks whether a query/fragment string (raw or percent-encoded, up to 3 decoding
 * passes) contains an `access_token` or malformed percent-encoding that could hide one.
 */
const containsAccessTokenOrBadEncoding = (value: string): boolean => {
  if (value.length === 0) return false;
  let current = value;
  for (let pass = 0; pass < 3; pass += 1) {
    if (ACCESS_TOKEN.test(current)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded === current) break;
    current = decoded;
  }
  return ACCESS_TOKEN.test(current);
};

const isCleanHttpUrl = (parsed: URL): boolean => {
  if (!WEB_PROTOCOLS.has(parsed.protocol)) return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (containsAccessTokenOrBadEncoding(parsed.search)) return false;
  if (containsAccessTokenOrBadEncoding(parsed.hash)) return false;
  if (
    Array.from(parsed.searchParams.entries()).some(
      ([key, value]) =>
        containsAccessTokenOrBadEncoding(key) || containsAccessTokenOrBadEncoding(value)
    )
  ) {
    return false;
  }
  return true;
};

/**
 * Whether a media URL is safe to hand to the renderer (#298).
 *
 * Only `http:`, `https:` and `blob:` URLs whose inner origin is `http:` or `https:`
 * pass. That rules out `file:` (including `blob:file://…`), `blob:null/…`,
 * `javascript:`, `data:` and relative URLs. Credentials in HTTP(S) userinfo
 * (`user:pass@host`) and any raw or percent-encoded `access_token` in query or
 * fragment are also rejected so secrets never end up in webview history, DevTools
 * or screenshots. Unparseable URLs are rejected.
 */
export const isSafeRendererMediaUrl = (url: string): boolean => {
  if (typeof url !== 'string' || url.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'blob:') {
    if (
      containsAccessTokenOrBadEncoding(parsed.search) ||
      containsAccessTokenOrBadEncoding(parsed.hash)
    ) {
      return false;
    }
    const colon = url.indexOf(':');
    let inner: URL;
    try {
      inner = new URL(url.slice(colon + 1));
    } catch {
      return false;
    }
    return isCleanHttpUrl(inner);
  }
  return isCleanHttpUrl(parsed);
};

/**
 * Maps an HTTP status (and optional Matrix `errcode`) from the media endpoint onto
 * a code the UI can act on.
 *
 * Matrix media endpoints can return HTTP 502 with `errcode: 'M_TOO_LARGE'` when a
 * federated remote media object exceeds the homeserver's size limit; `M_TOO_LARGE`
 * is therefore treated as a final `too_large` failure regardless of HTTP status.
 * Only transient failures (timeout, rate limit, other 5xx) are retryable.
 */
export const mapMediaHttpError = (status: number, errcode?: string): MediaErrorInfo => {
  if (errcode === 'M_TOO_LARGE') return { code: 'too_large', retryable: false };
  if (status === 401 || status === 403) return { code: 'unauthorized', retryable: false };
  if (status === 404) return { code: 'not_found', retryable: false };
  if (status === 413) return { code: 'too_large', retryable: false };
  if (status === 408 || status === 429) return { code: 'server_error', retryable: true };
  if (Number.isInteger(status) && status >= 500 && status <= 599) {
    return { code: 'server_error', retryable: true };
  }
  return { code: 'unknown', retryable: false };
};
