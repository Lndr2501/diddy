import type { BackendError } from './matrixBackendContract';

/**
 * The `backend_wait_sync` wait loop of the Rust backend bridge
 * (src-tauri/src/backend.rs), split out of rustBackend.ts so it can be
 * unit-tested without the Tauri shell (cinny/tests/rustBackendSync.test.cjs).
 *
 * One wait call is kept in flight at all times. The backend answers it with
 * one of:
 * - a sync delta (rooms/invites/nextBatch, or `error` for a failed sync the
 *   loop recovers from) — handed to the handler;
 * - `{ idle: true }` — nothing arrived within the backend's 60 s ceiling;
 *   ignored, the loop simply waits again;
 * - `{ stopped: true }` — the backend logged out, the session was replaced or
 *   the token died server-side; the loop ends (start it again after a new
 *   login).
 * A rejected call (the backend is gone) ends the loop as well.
 */

/**
 * One answer from the Rust backend's `backend_wait_sync`: which rooms changed
 * and how many new events they got. `error` carries a failed sync the loop
 * recovers from, `idle` the backend's "nothing to deliver" answer to a
 * waiting call, `stopped` the backend stopped (logout, replaced session or
 * dead token).
 */
export type BackendToDeviceMessage = {
  type: string;
  sender: string;
  senderDevice: string | null;
  encrypted: boolean;
  content: Record<string, unknown>;
};

export type BackendReceiptType = 'm.read' | 'm.read.private';

export type BackendRoomEphemeral = {
  roomId: string;
  /** Replaces the room's typing list. An empty list clears it. */
  typingUserIds?: string[];
  receipts?: Array<{
    eventId: string;
    userId: string;
    receiptType: BackendReceiptType;
    ts?: number;
    /** Absent for unthreaded receipts. */
    threadId?: string;
  }>;
};

/** Matrix presence of one user (sidecar `presence` array of a sync delta, `backend_get_presence`). */
export type BackendPresenceState = 'online' | 'unavailable' | 'offline';

export type BackendPresenceUpdate = {
  /** Absent in the answer of `backend_get_presence`, which was asked for one user. */
  userId?: string;
  presence: BackendPresenceState;
  statusMsg: string | null;
  /** Milliseconds since the user was last active, when the server knows. */
  lastActiveAgo: number | null;
  currentlyActive: boolean | null;
};

export type BackendVerificationPhase = 'requested' | 'ready' | 'started' | 'done' | 'cancelled';

/**
 * One interactive verification flow (sidecar `verification` array of a delta). Only a change is
 * announced; `done` and `cancelled` are the last entry of a flow.
 */
export type BackendVerificationFlow = {
  flowId: string;
  userId: string;
  /** The device on the other end, once known. */
  deviceId?: string;
  /** Verifying one of the own devices (the only kind the sidecar offers). */
  isSelf: boolean;
  /** This device asked; otherwise the other side did and waits for `accept`. */
  initiatedByMe?: boolean;
  phase: BackendVerificationPhase;
  /** `[emoji, name]` pairs to compare, only while the short authentication string can be shown. */
  emojis?: Array<[string, string]>;
  cancelReason?: string;
};

export type BackendSyncDelta = {
  nextBatch?: string;
  invites?: number;
  rooms?: Array<{ roomId: string; newEvents: number; limited: boolean }>;
  error?: string;
  failure?: BackendError;
  gap?: boolean;
  idle?: boolean;
  stopped?: boolean;
  /** With `stopped`: the server soft-logged the session out; the same account can log in again. */
  softLogout?: boolean;
  /** Rooms that got invites / that were left in this sync (sidecar, #297). */
  invitedRoomIds?: string[];
  /** Global account data event types changed in this sync. */
  accountData?: string[];
  leftRoomIds?: string[];
  /** Rooms with newly received room keys: undecryptable messages there may decrypt now. */
  roomKeys?: string[];
  /** To-device messages for the call bridge; `sender`/`senderDevice` come from Olm when `encrypted`. */
  toDevice?: BackendToDeviceMessage[];
  /** MatrixRTC / Element Call room events of this sync. */
  rtcEvents?: Array<{ roomId: string; event: Record<string, unknown> }>;
  /** Rooms with typing or receipt updates in this sync. */
  ephemeral?: BackendRoomEphemeral[];
  /** Presence events of this sync. */
  presence?: BackendPresenceUpdate[];
  /** Changed verification flows. Such a delta carries nothing else. */
  verification?: BackendVerificationFlow[];
};

export type BackendSyncLoop = {
  /** One `backend_wait_sync` call; rejects when the backend is gone. */
  wait: () => Promise<BackendSyncDelta>;
  /** Every delta worth handing to the UI. */
  onDelta: (delta: BackendSyncDelta) => void;
  /** False once the loop should end (the unsubscribe function). */
  isActive: () => boolean;
};

/**
 * Runs the wait loop until an answer is `stopped`, the wait rejects or
 * `isActive` turns false. `idle` answers are ignored. Resolves when the loop
 * ends.
 */
export const runBackendSyncLoop = async (loop: BackendSyncLoop): Promise<void> => {
  while (loop.isActive()) {
    let delta: BackendSyncDelta;
    try {
      delta = await loop.wait();
    } catch {
      // The backend rejected the call (not started / gone): stop waiting.
      break;
    }
    if (!loop.isActive()) break;
    if (delta.stopped) break;
    // The backend had nothing to deliver within its ceiling: wait again.
    if (delta.idle) continue;
    loop.onDelta(delta);
  }
};
