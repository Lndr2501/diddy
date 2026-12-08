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

/** The complete chat state of the native backend integration. */
export type NativeTimelineState = {
  /** The room whose timeline is on screen; `null` until one is opened. */
  activeRoomId: string | null;
  /**
   * Bumped by `switchActiveRoom`. A message response is stale when it carries
   * an epoch below this one — see `applyRoomMessages`.
   */
  requestEpoch: number;
  /** Every room the backend reported, keyed by room id. */
  rooms: Record<string, BackendRoom>;
  /** Messages loaded per room, chronological (oldest first). */
  messagesByRoom: Record<string, BackendMessage[]>;
  /** Whether a room still has older messages to page in. */
  hasMoreByRoom: Record<string, boolean>;
  /** `next_batch` of the newest sync delta, handed on by the sync handler. */
  nextBatch: string | null;
};

/** The empty state: no room open, nothing loaded, epoch 0. */
export const createNativeTimelineState = (): NativeTimelineState => ({
  activeRoomId: null,
  requestEpoch: 0,
  rooms: {},
  messagesByRoom: {},
  hasMoreByRoom: {},
  nextBatch: null,
});

type Timestamped = {
  message: BackendMessage;
  /** 0 for `existing`, 1 for `incoming` — breaks timestamp ties. */
  source: number;
  /** Position inside its own list — keeps equal timestamps stable. */
  index: number;
};

const byArrival = (left: Timestamped, right: Timestamped): number => {
  if (left.source !== right.source) return left.source - right.source;
  return left.index - right.index;
};

const byTimeThenArrival = (left: Timestamped, right: Timestamped): number => {
  const leftTime = left.message.timestampMs;
  const rightTime = right.message.timestampMs;
  if (leftTime === null || rightTime === null) {
    // Without a timestamp an event cannot be placed: it stays at the end.
    if (leftTime === null && rightTime === null) return byArrival(left, right);
    return leftTime === null ? 1 : -1;
  }
  if (leftTime !== rightTime) return leftTime - rightTime;
  return byArrival(left, right);
};

/**
 * Merges both lists into one chronological list, oldest first, deduplicated
 * by `eventId`: when an event is in both lists the incoming copy replaces the
 * existing one, which is how an event arrives decrypted (`utd: false`) after
 * it was first shown undecryptable (`utd: true`). Equal timestamps keep a
 * stable order — the existing list first, then the incoming one — and events
 * without a timestamp stay at the end, in the order they were given.
 *
 * Neither input list nor any of its messages is modified.
 */
export const mergeChronologicalMessages = (
  existing: readonly BackendMessage[],
  incoming: readonly BackendMessage[]
): BackendMessage[] => {
  const byEventId = new Map<string, Timestamped>();
  existing.forEach((message, index) => {
    // An event id already loaded keeps its first copy until the backend
    // answers with the same event again.
    if (!byEventId.has(message.eventId)) {
      byEventId.set(message.eventId, { message, source: 0, index });
    }
  });
  incoming.forEach((message, index) => {
    byEventId.set(message.eventId, { message, source: 1, index });
  });
  return [...byEventId.values()].sort(byTimeThenArrival).map((entry) => entry.message);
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
  const roomsById: Record<string, BackendRoom> = {};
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
  /** The `limit` that was requested, to tell a full page from the end. */
  requestedLimit: number;
  /**
   * Whether this response belongs to the room that is open (the default).
   * `false` marks a background prefetch, which fills the cache of another
   * room and is merged even when its epoch is already behind.
   */
  requireActive?: boolean;
};

/**
 * Merges one message response into the timeline.
 *
 * Ignored — the state comes back unchanged — when the response is stale: it
 * was requested before the last room switch (`epoch < requestEpoch`) and is
 * either an update of the open room or an update that has to match it
 * (`requireActive !== false`). A response for a room that is not open is
 * ignored as well, unless it is marked as a background prefetch.
 *
 * Otherwise the messages are merged (see `mergeChronologicalMessages`) and
 * `hasMoreByRoom` is set from the page size: a full page means there is
 * probably more history to load.
 */
export const applyRoomMessages = (
  state: NativeTimelineState,
  update: RoomMessagesUpdate
): NativeTimelineState => {
  const requiresActive = update.requireActive !== false;
  const isStale =
    update.epoch < state.requestEpoch && (requiresActive || update.roomId === state.activeRoomId);
  if (isStale) return state;
  if (requiresActive && update.roomId !== state.activeRoomId) return state;

  const loaded = state.messagesByRoom[update.roomId] ?? [];
  return {
    ...state,
    messagesByRoom: {
      ...state.messagesByRoom,
      [update.roomId]: mergeChronologicalMessages(loaded, update.messages),
    },
    hasMoreByRoom: {
      ...state.hasMoreByRoom,
      [update.roomId]: update.messages.length >= update.requestedLimit,
    },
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
 * (the sync delta beat the confirmation) the placeholder is dropped instead,
 * so the message stays exactly once.
 */
export const reconcileLocalEcho = (
  messages: readonly BackendMessage[],
  localEventId: string,
  confirmedEventId: string
): BackendMessage[] => {
  // Nothing to reconcile: the placeholder already carries the confirmed id.
  if (localEventId === confirmedEventId) return [...messages];
  const confirmedArrived = messages.some((message) => message.eventId === confirmedEventId);
  const reconciled: BackendMessage[] = [];
  messages.forEach((message) => {
    if (message.eventId !== localEventId) {
      reconciled.push(message);
      return;
    }
    if (!confirmedArrived) reconciled.push({ ...message, eventId: confirmedEventId });
  });
  return reconciled;
};
