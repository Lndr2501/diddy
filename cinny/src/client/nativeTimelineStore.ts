/**
 * Native timeline state and the room-switch guard for the Rust backend chat
 * integration (docs/rust-backend.md, issue #297).
 *
 * The UI facade over `rustBackend.ts` keeps the whole chat in one plain
 * object: the room list, the messages loaded per room and the room that is
 * open. Every function here is pure — it takes the current state and returns
 * a new one without touching its inputs — so the timeline can be reasoned
 * about and unit-tested (cinny/tests/nativeTimelineStore.test.cjs) without
 * matrix-js-sdk, React or the Tauri shell.
 *
 * The room-switch guard is the part worth reading twice.
 * `backend_room_messages` answers asynchronously, so a page requested for
 * room A can still be in flight after the user opened room B; merging it
 * blindly would show A's messages inside B's timeline. `switchActiveRoom`
 * bumps `requestEpoch` on every switch, and `applyRoomMessages` drops every
 * response older than that epoch — plus every response for a room that is
 * not the open one.
 */
import type { BackendMessage, BackendRoom, BackendSyncDelta } from './rustBackend';

/** Default page size of `backend_room_messages` (matches `rust-core/src/backend.rs`). */
export const DEFAULT_ROOM_MESSAGES_LIMIT = 30;

/** Minimum page size accepted by `backend_room_messages` (matches Rust clamp). */
export const MIN_ROOM_MESSAGES_LIMIT = 1;

/** Maximum page size accepted by `backend_room_messages` (matches Rust clamp). */
export const MAX_ROOM_MESSAGES_LIMIT = 100;

/**
 * Clamps a requested message page size to the exact `[1, 100]` range enforced by
 * `rust-core/src/backend.rs` (`limit.unwrap_or(30).clamp(1, 100)`).
 */
export const clampRoomMessagesLimit = (limit?: number): number => {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_ROOM_MESSAGES_LIMIT;
  }
  const truncated = Math.trunc(limit);
  if (truncated < MIN_ROOM_MESSAGES_LIMIT) return MIN_ROOM_MESSAGES_LIMIT;
  if (truncated > MAX_ROOM_MESSAGES_LIMIT) return MAX_ROOM_MESSAGES_LIMIT;
  return truncated;
};

const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

const cloneRecordWith = <T>(
  record: Record<string, T>,
  key: string,
  value: T
): Record<string, T> => {
  const copy = Object.assign(Object.create(null), record) as Record<string, T>;
  copy[key] = value;
  return copy;
};

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/** The complete chat state of the native backend integration. */
export type NativeTimelineState = {
  /** The room whose timeline is on screen; `null` until one is opened. */
  activeRoomId: string | null;
  /**
   * Bumped by `switchActiveRoom`. A message response for the active room must
   * match this exact epoch — see `applyRoomMessages`.
   */
  requestEpoch: number;
  /** Every room the backend reported, keyed by room id (null-prototype map). */
  rooms: Record<string, BackendRoom>;
  /** Messages loaded per room, chronological (oldest first, null-prototype map). */
  messagesByRoom: Record<string, BackendMessage[]>;
  /** Whether a room still has older messages to page in (null-prototype map). */
  hasMoreByRoom: Record<string, boolean>;
  /** `next_batch` of the newest sync delta, handed on by the sync handler. */
  nextBatch: string | null;
};

/** The empty state: no room open, nothing loaded, epoch 0. */
export const createNativeTimelineState = (): NativeTimelineState => ({
  activeRoomId: null,
  requestEpoch: 0,
  rooms: emptyRecord<BackendRoom>(),
  messagesByRoom: emptyRecord<BackendMessage[]>(),
  hasMoreByRoom: emptyRecord<boolean>(),
  nextBatch: null,
});

type Timestamped = {
  message: BackendMessage;
  /** 0 for `existing`, 1 for `incoming` — breaks timestamp ties. */
  source: number;
  /** Position inside its own list — keeps equal timestamps stable. */
  index: number;
};

const normalizeTimestampMs = (value: number | null): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

const byArrival = (left: Timestamped, right: Timestamped): number => {
  if (left.source !== right.source) return left.source - right.source;
  return left.index - right.index;
};

const byTimeThenArrival = (left: Timestamped, right: Timestamped): number => {
  const leftTime = normalizeTimestampMs(left.message.timestampMs);
  const rightTime = normalizeTimestampMs(right.message.timestampMs);
  if (leftTime === null || rightTime === null) {
    // Without a valid non-negative timestamp an event cannot be placed: it stays at the end.
    if (leftTime === null && rightTime === null) return byArrival(left, right);
    return leftTime === null ? 1 : -1;
  }
  if (leftTime !== rightTime) return leftTime - rightTime;
  return byArrival(left, right);
};

/**
 * History can still hold an older copy of an event after its redaction was
 * delivered. Strip its content as soon as the target and redaction meet.
 */
export const applyTimelineRedactions = (messages: readonly BackendMessage[]): BackendMessage[] => {
  const targets = new Set(
    messages.flatMap((message) =>
      message.eventType === 'm.room.redaction' && message.redacts ? [message.redacts] : []
    )
  );
  return messages.map((message) => {
    if (!message.redacted && !targets.has(message.eventId)) return message;
    return {
      ...message,
      redacted: true,
      utd: false,
      body: null,
      formattedBody: undefined,
      newContent: undefined,
      media: undefined,
    };
  });
};

/**
 * Merges both lists into one chronological list, oldest first, deduplicated
 * by `eventId`:
 * - A decrypted copy (`utd: false`) is never downgraded back to undecryptable
 *   (`utd: true`), regardless of arrival order or duplicates within either list.
 * - When an event already exists and gets replaced, it keeps its original
 *   `(source, index)` tie-break slot so equal-timestamp siblings do not reorder.
 * - Non-finite or negative timestamps are treated like `null` (matching Rust's
 *   `Option<u64>`) and stay at the end in arrival order.
 *
 * Neither input list nor any of its messages is modified.
 */
export const mergeChronologicalMessages = (
  existing: readonly BackendMessage[],
  incoming: readonly BackendMessage[]
): BackendMessage[] => {
  const byEventId = new Map<string, Timestamped>();
  existing.forEach((message, index) => {
    const prior = byEventId.get(message.eventId);
    if (!prior) {
      byEventId.set(message.eventId, { message, source: 0, index });
    } else if (prior.message.utd && !message.utd) {
      byEventId.set(message.eventId, { ...prior, message });
    }
  });
  incoming.forEach((message, index) => {
    const prior = byEventId.get(message.eventId);
    if (!prior) {
      byEventId.set(message.eventId, { message, source: 1, index });
      return;
    }
    if (prior.message.redacted && !message.redacted) return;
    if (!prior.message.utd && message.utd && !message.redacted) return;
    byEventId.set(message.eventId, { ...prior, message });
  });
  return applyTimelineRedactions(
    [...byEventId.values()].sort(byTimeThenArrival).map((entry) => entry.message)
  );
};

/**
 * Opens another room (or none, `null`). The epoch bump is what makes every
 * message response that was requested before this switch stale.
 */
export const switchActiveRoom = (
  state: NativeTimelineState,
  roomId: string | null
): NativeTimelineState => ({
  ...state,
  activeRoomId: roomId,
  requestEpoch: state.requestEpoch + 1,
});

/**
 * Replaces the room list with what the backend reported. Rooms that dropped
 * out disappear; loaded messages of a room are kept, so re-joining a room
 * does not lose its timeline.
 */
export const applyRoomList = (
  state: NativeTimelineState,
  rooms: readonly BackendRoom[]
): NativeTimelineState => {
  const roomsById = emptyRecord<BackendRoom>();
  rooms.forEach((room) => {
    roomsById[room.roomId] = room;
  });
  return { ...state, rooms: roomsById };
};

/** One answer of `backend_room_messages`, tagged with the request it belongs to. */
export type RoomMessagesUpdate = {
  roomId: string;
  /** The `requestEpoch` the request was sent with. */
  epoch: number;
  messages: readonly BackendMessage[];
  /**
   * The `limit` that was requested, clamped with `clampRoomMessagesLimit` to
   * match `rust-core/src/backend.rs` (`1..=100`, default `30`).
   */
  requestedLimit: number;
  /**
   * Whether this response belongs to the room that is open (the default).
   * `false` marks a background prefetch, which fills the cache of another
   * room and is merged even when its epoch differs.
   */
  requireActive?: boolean;
  /**
   * Whether this response updates `hasMoreByRoom[roomId]` (default `true` for
   * history pages). Pass `false` for short sync-tail refreshes so newly arrived
   * tail events do not falsely terminate backward pagination.
   */
  updatesHasMore?: boolean;
};

/**
 * Merges one message response into the timeline.
 *
 * Ignored — the state comes back unchanged — when the response carries an epoch
 * that does not match `state.requestEpoch` (stale or future) and is either an
 * update of the open room or an update that requires the open room
 * (`requireActive !== false`). A response for a room that is not open is ignored
 * as well, unless it is marked as a background prefetch (`requireActive: false`).
 *
 * Otherwise the messages are merged (see `mergeChronologicalMessages`). When
 * `updatesHasMore !== false`, `hasMoreByRoom[roomId]` is updated against the
 * Rust-clamped limit (`clampRoomMessagesLimit(requestedLimit)`).
 */
export const applyRoomMessages = (
  state: NativeTimelineState,
  update: RoomMessagesUpdate
): NativeTimelineState => {
  const requiresActive = update.requireActive !== false;
  const targetsActiveRoom = update.roomId === state.activeRoomId;
  if ((requiresActive || targetsActiveRoom) && update.epoch !== state.requestEpoch) {
    return state;
  }
  if (requiresActive && !targetsActiveRoom) return state;

  const loaded = hasOwn(state.messagesByRoom, update.roomId)
    ? state.messagesByRoom[update.roomId]
    : [];
  const nextMessagesByRoom = cloneRecordWith(
    state.messagesByRoom,
    update.roomId,
    mergeChronologicalMessages(loaded, update.messages)
  );
  const nextHasMoreByRoom =
    update.updatesHasMore === false
      ? state.hasMoreByRoom
      : cloneRecordWith(
          state.hasMoreByRoom,
          update.roomId,
          update.messages.length >= clampRoomMessagesLimit(update.requestedLimit)
        );
  return {
    ...state,
    messagesByRoom: nextMessagesByRoom,
    hasMoreByRoom: nextHasMoreByRoom,
  };
};

/**
 * The rooms a sync delta says to reload, in the order the backend sent them
 * and once per room: every room with new events, plus every room the backend
 * truncated (`limited`), whose timeline has to be refetched from disk.
 */
export const roomsNeedingRefresh = (delta: BackendSyncDelta): string[] => {
  const roomIds: string[] = [];
  const seen = new Set<string>();
  (delta.rooms ?? []).forEach((room) => {
    if (room.newEvents <= 0 && !room.limited) return;
    if (seen.has(room.roomId)) return;
    seen.add(room.roomId);
    roomIds.push(room.roomId);
  });
  return roomIds;
};

/**
 * Replaces the placeholder of a locally sent message with the event id the
 * backend confirmed. When the confirmed event already reached the timeline
 * (the sync delta beat the confirmation) the placeholder is dropped instead.
 * Any duplicate copies of `localEventId` or `confirmedEventId` (including when
 * both ids are identical) collapse to a single entry, preferring the confirmed
 * decrypted copy. Neither input array nor any item is mutated.
 */
export const reconcileLocalEcho = (
  messages: readonly BackendMessage[],
  localEventId: string,
  confirmedEventId: string
): BackendMessage[] => {
  let preferredConfirmed: BackendMessage | null = null;
  messages.forEach((message) => {
    if (message.eventId !== confirmedEventId) return;
    if (!preferredConfirmed || (preferredConfirmed.utd && !message.utd)) {
      preferredConfirmed = message;
    }
  });

  const reconciled: BackendMessage[] = [];
  let emittedConfirmed = false;

  messages.forEach((message) => {
    const isConfirmed = message.eventId === confirmedEventId;
    const isLocal = message.eventId === localEventId;
    if (!isConfirmed && !isLocal) {
      reconciled.push(message);
      return;
    }
    if (emittedConfirmed) return;
    if (preferredConfirmed) {
      if (isConfirmed) {
        reconciled.push(preferredConfirmed);
        emittedConfirmed = true;
      }
      return;
    }
    reconciled.push({ ...message, eventId: confirmedEventId });
    emittedConfirmed = true;
  });

  return reconciled;
};
