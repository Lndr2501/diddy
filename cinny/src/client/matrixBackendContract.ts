/**
 * The client-side contract of Diddy's native Rust backend (issue #295),
 * shared by the JS-SDK path and the Rust sidecar path. Pure TypeScript:
 * no `matrix-js-sdk`, no React, no Tauri imports, so it can be unit-tested
 * on any machine (cinny/tests/matrixBackendContract.test.cjs).
 *
 * - `MatrixBackendEvent` is the discriminated union both backends report to
 *   the UI (state changes, sync deltas, errors, shutdown);
 * - `classifyBackendError` maps the raw rejections of the Tauri commands and
 *   the sidecar to typed, UI-ready `BackendError`s (retryable or not);
 * - `probeRustBackendSupport` answers "is the Rust backend usable here?"
 *   without starting a session;
 * - `canonicalSessionKey` builds the stable identity key a stored session is
 *   filed under (homeserver URL + Matrix user ID, normalized).
 */

/** Which client implementation drives the session. */
export type BackendKind = 'js' | 'rust';

/** Lifecycle of one backend session, as reported to the UI. */
export type BackendSessionState = 'signed_out' | 'starting' | 'syncing' | 'error' | 'stopped';

/**
 * What a backend can do. The UI hides every capability that is false instead
 * of failing at runtime.
 */
export type BackendCapabilities = {
  kind: BackendKind;
  login: boolean;
  restore: boolean;
  sync: boolean;
  rooms: boolean;
  messages: boolean;
  media: boolean;
  calls: boolean;
};

/**
 * Typed failure codes of the backend boundary. `not_installed`: the Tauri
 * helper/sidecar is missing; `not_started`: installed but no session yet;
 * `main_window_only`: the command ran outside the main window; `auth_failed`:
 * the token died or the login was rejected; `store_unusable`: the persisted
 * session cannot be read or written; `network`: the homeserver or the
 * sidecar could not be reached; `timeout`: a call did not answer in time;
 * `unknown`: anything else.
 */
export type BackendErrorCode =
  | 'not_installed'
  | 'not_started'
  | 'main_window_only'
  | 'auth_failed'
  | 'network'
  | 'store_unusable'
  | 'timeout'
  | 'unknown';

/** A backend failure the UI can act on: which code, the original message and whether retrying helps. */
export type BackendError = {
  code: BackendErrorCode;
  message: string;
  retryable: boolean;
};

/**
 * Every event a backend sends to the UI: session state changes, sync deltas,
 * classified errors and shutdown.
 */
export type MatrixBackendEvent =
  | { type: 'state'; state: BackendSessionState }
  | { type: 'sync'; nextBatch?: string; roomIds: string[] }
  | { type: 'error'; error: BackendError }
  | { type: 'stopped'; reason?: string };

type ErrorPattern = { pattern: RegExp; code: BackendErrorCode; retryable: boolean };

// First match wins; the order encodes the classification priority.
const ERROR_PATTERNS: ErrorPattern[] = [
  { pattern: /helper is not installed|unknown command/i, code: 'not_installed', retryable: false },
  { pattern: /only available in the main window/i, code: 'main_window_only', retryable: false },
  { pattern: /backend not started/i, code: 'not_started', retryable: false },
  { pattern: /M_UNKNOWN_TOKEN|M_MISSING_TOKEN|M_FORBIDDEN|authentication_required/i, code: 'auth_failed', retryable: false },
  { pattern: /stored session unusable/i, code: 'store_unusable', retryable: false },
  { pattern: /did not answer .* in time|timed out/i, code: 'timeout', retryable: true },
  { pattern: /not reachable|stopped|network|ECONNREFUSED|ENOTFOUND|fetch failed/i, code: 'network', retryable: true },
];

/**
 * Maps a raw rejection (`Error`, a plain string or anything else) to a typed
 * `BackendError`. The original message is kept for logs and diagnostics.
 */
export const classifyBackendError = (err: unknown): BackendError => {
  let message = '';
  if (typeof err === 'string') {
    message = err;
  } else if (err !== null && typeof err === 'object') {
    const candidate = (err as { message?: unknown }).message;
    if (typeof candidate === 'string') message = candidate;
  }
  const match = ERROR_PATTERNS.find(({ pattern }) => pattern.test(message));
  if (match) return { code: match.code, message, retryable: match.retryable };
  return { code: 'unknown', message, retryable: false };
};

/** The outcome of a Rust backend capability probe. */
export type RustBackendProbe = {
  /** True when the sidecar can host a session (installed and answering). */
  available: boolean;
  /** Why it cannot; only set when `available` is false. */
  reason?: BackendErrorCode;
};

/**
 * Probes whether the Rust backend is usable on this machine without starting
 * a session: the invoke bridge must exist and a `whoami` round-trip must
 * succeed or answer `backend not started` (installed and answering, just no
 * active session yet — that still counts as available).
 */
export const probeRustBackendSupport = async (deps: {
  canInvoke: () => boolean;
  whoami: () => Promise<unknown>;
}): Promise<RustBackendProbe> => {
  if (!deps.canInvoke()) return { available: false, reason: 'not_installed' };
  try {
    await deps.whoami();
    return { available: true };
  } catch (err) {
    const classified = classifyBackendError(err);
    // Not started means the sidecar is installed and answering; only the
    // session is missing, which `login` creates.
    if (classified.code === 'not_started') return { available: true };
    return { available: false, reason: classified.code };
  }
};

const USER_ID_PATTERN = /^@([^:@\s]+):([^:@\s]+)$/;

/**
 * Builds the canonical key a stored session is filed under: the normalized
 * homeserver URL (lowercased scheme and host, no default port `:80`/`:443`,
 * no trailing slash) and the Matrix user ID (`@localpart:server`, localpart
 * case preserved, server lowercased), joined by a newline. Throws on an
 * unparsable homeserver or a malformed user ID.
 */
export const canonicalSessionKey = (homeserver: string, userId: string): string => {
  const rawServer = homeserver.trim();
  const rawUser = userId.trim();
  let parsed: URL;
  try {
    parsed = new URL(rawServer);
  } catch {
    throw new Error(`Invalid homeserver URL: ${rawServer}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Homeserver must be an http(s) URL: ${rawServer}`);
  }
  if (!parsed.hostname) throw new Error(`Homeserver has no host: ${rawServer}`);
  if (parsed.pathname.replace(/\/+$/, '') !== '') {
    throw new Error(`Homeserver must not carry a path: ${rawServer}`);
  }
  // The URL parser already lowercases the host and drops the default port.
  const scheme = parsed.protocol.slice(0, -1);
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port ? `:${parsed.port}` : '';
  const normalizedHomeserver = `${scheme}://${host}${port}`;

  const match = USER_ID_PATTERN.exec(rawUser);
  if (!match) throw new Error(`Invalid Matrix user ID: ${rawUser}`);
  const [, localpart, server] = match;
  const canonicalUserId = `@${localpart}:${server.toLowerCase()}`;
  return `${normalizedHomeserver}\n${canonicalUserId}`;
};

/**
 * What the Rust backend covers in stage 1 (issue #295): login, session
 * restore, sync, room list and messages. Media and calls stay on the
 * JS-SDK path until the sidecar implements them.
 */
export const RUST_STAGE1_CAPABILITIES: Readonly<BackendCapabilities> = Object.freeze({
  kind: 'rust',
  login: true,
  restore: true,
  sync: true,
  rooms: true,
  messages: true,
  media: false,
  calls: false,
});