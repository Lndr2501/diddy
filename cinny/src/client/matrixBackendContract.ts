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

import type {
  BackendPresenceUpdate,
  BackendRoomEphemeral,
  BackendVerificationFlow,
} from './backendSyncLoop';

/** Which client implementation drives the session. */
export type BackendKind = 'js' | 'rust';

/** Lifecycle of one backend session, as reported to the UI. */
export type BackendSessionState =
  | 'signed_out'
  | 'starting'
  | 'syncing'
  | 'error'
  | 'stopped'
  | 'reauth_required';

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
  /** Single sign-on: login types of the server and `m.login.token` login. */
  sso: boolean;
  /** Key backup and secret-storage recovery for a new device. */
  recovery: boolean;
  /** Interactive verification of the own devices (emoji), `backend_verification_*`. */
  verification: boolean;
  /** Paged history with cursors and the invite list (#297). */
  history: boolean;
};

/**
 * Typed failure codes of the backend boundary. `not_installed`: the Tauri
 * helper/sidecar is missing; `not_started`: installed but no session yet;
 * `main_window_only`: the command ran outside the main window; `stale_session`: the
 * call was made for a session that another login, restore or logout replaced; `auth_failed`:
 * the token died or the login was rejected; `forbidden`: the homeserver denied
 * a data operation; `store_unusable`: the persisted
 * session cannot be read or written; `network`: the homeserver or the
 * sidecar could not be reached; `timeout`: a call did not answer in time;
 * `unsupported`: the homeserver lacks what the call needs (e.g. MSC4140 delayed events, or an
 * encrypted room for a delayed message); `unknown`: anything else.
 */
export type BackendErrorCode =
  | 'not_installed'
  | 'not_started'
  | 'main_window_only'
  | 'stale_session'
  | 'auth_failed'
  | 'forbidden'
  | 'network'
  | 'logout_unconfirmed'
  | 'store_unusable'
  | 'timeout'
  | 'unsupported'
  | 'unknown';

/** A backend failure the UI can act on: which code, the original message and whether retrying helps. */
export type BackendError = {
  code: BackendErrorCode;
  message: string;
  retryable: boolean;
  status?: number;
  errcode?: string;
  /** `M_MAX_DELAY_EXCEEDED` (MSC4140): the longest delay the homeserver accepts, in milliseconds. */
  maxDelayMs?: number;
};

/**
 * Every event a backend sends to the UI: session state changes, sync deltas,
 * classified errors and shutdown.
 */
export type MatrixBackendEvent =
  | { type: 'state'; state: BackendSessionState }
  | {
      type: 'sync';
      nextBatch?: string;
      roomIds: string[];
      /** Rooms with new timeline events. Ephemeral and state-only updates do not count. */
      activityRoomIds?: string[];
      accountData?: string[];
      /** Rooms that got an invite / that were left in this sync (sidecar). */
      invitedRoomIds?: string[];
      leftRoomIds?: string[];
      /** Typing and read receipt updates in this sync (sidecar). */
      ephemeral?: BackendRoomEphemeral[];
    }
  /** Some deltas were lost. Refresh from the sidecar's current snapshot. */
  | { type: 'sync_gap' }
  /** New room keys arrived: undecryptable messages in these rooms may decrypt now. */
  | { type: 'room_keys'; roomIds: string[] }
  /** Recovery unlocked the backup, so failed decryptions can now request room keys. */
  | { type: 'recovery_unlocked' }
  | { type: 'recovery_enabled' }
  /** To-device messages for the call bridge (sender and device from Olm when encrypted). */
  | {
      type: 'to_device';
      messages: Array<{
        type: string;
        sender: string;
        senderDevice: string | null;
        encrypted: boolean;
        content: Record<string, unknown>;
      }>;
    }
  /** MatrixRTC / Element Call room events of a sync. */
  | { type: 'rtc'; events: Array<{ roomId: string; event: Record<string, unknown> }> }
  /** Presence events of a sync (sidecar). */
  | { type: 'presence'; users: BackendPresenceUpdate[] }
  /** Changed interactive verification flows (sidecar). */
  | { type: 'verification'; flows: BackendVerificationFlow[] }
  | { type: 'error'; error: BackendError }
  | { type: 'stopped'; reason?: string };

type ErrorPattern = { pattern: RegExp; code: BackendErrorCode; retryable: boolean };

// First match wins; explicit backend/sidecar prefixes take precedence over free-form patterns so
// a room-level `send: ... M_FORBIDDEN` is not misclassified as an expired session, and a hostname
// containing "network" is not misclassified as a network failure.
const ERROR_PATTERNS: ErrorPattern[] = [
  {
    // `Command … not found` is the Tauri shell's answer for a sidecar-only command.
    pattern: /^(?:Rust backend helper is not installed|unknown command:|Command \w+ not found)/i,
    code: 'not_installed',
    retryable: false,
  },
  {
    pattern: /^Rust backend is only available in the main window$/i,
    code: 'main_window_only',
    retryable: false,
  },
  { pattern: /^backend not started$/i, code: 'not_started', retryable: false },
  { pattern: /^stale session\b/i, code: 'stale_session', retryable: false },
  { pattern: /^stored session unusable/i, code: 'store_unusable', retryable: false },
  {
    pattern: /^(?!login:)(?:[a-z ]+: )*(?:\[\d{3} \/ M_FORBIDDEN\]|M_FORBIDDEN\b)/i,
    code: 'forbidden',
    retryable: false,
  },
  {
    pattern: /^Rust backend did not (?:start|answer .+) in time$|\btimed out\b/i,
    code: 'timeout',
    retryable: true,
  },
  {
    pattern:
      /^(?:M_UNKNOWN_TOKEN|M_MISSING_TOKEN|authentication_required)\b|\b(?:M_UNKNOWN_TOKEN|M_MISSING_TOKEN)\b|^login:.*\bM_FORBIDDEN\b/i,
    code: 'auth_failed',
    retryable: false,
  },
  {
    pattern:
      /^Rust backend (?:is not reachable|stopped\b|could not start\b)|\b(?:ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT)\b|\bfetch failed\b|\bnetwork error\b/i,
    code: 'network',
    retryable: true,
  },
];

/** Reads own data properties without invoking getters or inherited props. */
const errorField = (error: unknown, key: string): unknown => {
  if (error === null || typeof error !== 'object') return undefined;
  const desc = Object.getOwnPropertyDescriptor(error, key);
  return desc && 'value' in desc ? desc.value : undefined;
};

const BACKEND_CODES = new Set<string>([
  ...ERROR_PATTERNS.map(({ code }) => code),
  'logout_unconfirmed',
  'unsupported',
  'unknown',
]);

/** Maps sidecar envelopes and legacy text to the renderer's error contract. */
export const classifyBackendError = (err: unknown): BackendError => {
  const raw = typeof err === 'string' ? err : errorField(err, 'message');
  const message = typeof raw === 'string' ? raw : '';
  const code = errorField(err, 'code');
  const retryable = errorField(err, 'retryable');
  if (typeof code === 'string' && BACKEND_CODES.has(code) && typeof retryable === 'boolean') {
    const status = errorField(err, 'status');
    const errcode = errorField(err, 'errcode');
    const maxDelayMs = errorField(err, 'maxDelayMs');
    return {
      code: code as BackendErrorCode,
      message,
      retryable,
      ...(typeof status === 'number' ? { status } : {}),
      ...(typeof errcode === 'string' ? { errcode } : {}),
      ...(typeof maxDelayMs === 'number' ? { maxDelayMs } : {}),
    };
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
  try {
    if (!deps.canInvoke()) return { available: false, reason: 'not_installed' };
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

/**
 * Builds the canonical key a stored session is filed under, matching `normalize_homeserver` and
 * `canonical_user_id` in `rust-core/src/backend.rs`:
 * - bare hostnames default to `https://`; scheme and host are lowercased; default ports `:80` /
 *   `:443`, paths, queries, fragments and userinfo are dropped; non-default ports are kept;
 * - full Matrix user ID `@localpart:server` splits at the first `:` so ports (`:8448`) and IPv6
 *   literals (`@[2001:db8::1]:8448`) in the server name are preserved, keeping localpart case
 *   verbatim and lowercasing the server part.
 */
export const canonicalSessionKey = (homeserver: string, userId: string): string => {
  const rawServer = homeserver.trim();
  const rawUser = userId.trim();
  if (!rawServer) throw new Error('Invalid homeserver URL: empty');
  const withScheme = rawServer.includes('://') ? rawServer : `https://${rawServer}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid homeserver URL: ${rawServer}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Homeserver must be an http(s) URL: ${rawServer}`);
  }
  if (!parsed.hostname) throw new Error(`Homeserver has no host: ${rawServer}`);
  // The URL parser already lowercases the host and drops the default port.
  const scheme = parsed.protocol.slice(0, -1);
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port ? `:${parsed.port}` : '';
  const normalizedHomeserver = `${scheme}://${host}${port}`;

  const hasControlChar = Array.from(rawUser).some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x20 || code === 0x7f;
  });
  if (!rawUser.startsWith('@') || hasControlChar || /\s/.test(rawUser)) {
    throw new Error(`Invalid Matrix user ID: ${rawUser}`);
  }
  const withoutAt = rawUser.slice(1);
  const colon = withoutAt.indexOf(':');
  if (colon <= 0 || colon === withoutAt.length - 1) {
    throw new Error(`Invalid Matrix user ID: ${rawUser}`);
  }
  const localpart = withoutAt.slice(0, colon);
  const server = withoutAt.slice(colon + 1);
  if (localpart.includes('@') || server.includes('@')) {
    throw new Error(`Invalid Matrix user ID: ${rawUser}`);
  }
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
  sso: false,
  recovery: false,
  verification: false,
  history: false,
});
