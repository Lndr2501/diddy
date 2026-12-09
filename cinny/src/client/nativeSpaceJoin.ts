/**
 * Pure TypeScript logic for "Join All Rooms" and "Auto-Join Rooms" in the Space Lobby menu on the
 * native desktop session. Mirrors `app/utils/spaceJoin.ts` (JS shell), but reads the complete room
 * tree through the sidecar command `backend_space_hierarchy` and joins through the room list store
 * (`backend_join`).
 *
 * The auto-join switch uses the same localStorage key and value format as the JS shell, so a
 * user's choice is the same in both shells.
 */
import { asNativeError } from './nativeBackendError';
import type { BackendHierarchyRoom, BackendSpaceHierarchyPage } from './rustBackend';

export type NativeSpaceJoinSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

/** The one room-list operation joining needs (`NativeRoomListStore.joinRoom`). */
export type NativeSpaceJoiner = {
  joinRoom(roomId: string, via?: string[]): Promise<string>;
};

export type NativeSpaceRoomsSnapshot = {
  /** Every room below the space (sub-spaces included), without the space itself. */
  rooms: BackendHierarchyRoom[];
  /** Servers to join each room through, from the parent's `m.space.child` content. */
  via: Map<string, string[]>;
};

export type NativeJoinSummary = {
  joined: string[];
  failed: string[];
};

// Rooms a space member may join without an invite.
const JOINABLE_RULES = new Set(['public', 'restricted', 'knock_restricted']);
const SPACE_TYPE = 'm.space';
const MAX_HIERARCHY_PAGES = 40;
const HIERARCHY_PAGE_LIMIT = 50;

/** Same event name as the JS shell, so both switches refresh their lists. */
export const NATIVE_AUTO_JOIN_CHANGE_EVENT = 'cinny-auto-join-change';

export type NativeAutoJoinStore = Record<string, string[]>;

/** Loads the complete room tree of a space (all pages, all depths). Throws the sidecar error. */
export const fetchAllNativeSpaceRooms = async (
  session: NativeSpaceJoinSession,
  spaceId: string
): Promise<NativeSpaceRoomsSnapshot> => {
  const rooms: BackendHierarchyRoom[] = [];
  let from: string | undefined;
  for (let page = 0; page < MAX_HIERARCHY_PAGES; page += 1) {
    let result: BackendSpaceHierarchyPage;
    try {
      // eslint-disable-next-line no-await-in-loop
      result = await session.call<BackendSpaceHierarchyPage>('backend_space_hierarchy', {
        roomId: spaceId,
        limit: HIERARCHY_PAGE_LIMIT,
        ...(from ? { from } : {}),
      });
    } catch (err) {
      throw asNativeError(err);
    }
    rooms.push(...(result.rooms ?? []));
    if (!result.nextBatch || result.nextBatch === from) break;
    from = result.nextBatch;
  }

  const via = new Map<string, string[]>();
  rooms.forEach((room) =>
    room.childrenState?.forEach((child) => {
      const servers = child.content?.via;
      if (Array.isArray(servers) && servers.length > 0) via.set(child.stateKey, servers);
    })
  );
  return { rooms: rooms.filter((room) => room.roomId !== spaceId), via };
};

/** Rooms of the snapshot that can be joined and are not joined yet. */
export const getNativeJoinableRooms = (
  rooms: readonly BackendHierarchyRoom[],
  isJoined: (roomId: string) => boolean
): BackendHierarchyRoom[] =>
  rooms.filter((room) => JOINABLE_RULES.has(room.joinRule ?? '') && !isJoined(room.roomId));

/** Joins the rooms one by one (sub-spaces first), then retries the failures once. */
export const joinNativeRooms = async (
  joiner: NativeSpaceJoiner,
  rooms: readonly BackendHierarchyRoom[],
  via: ReadonlyMap<string, string[]>
): Promise<NativeJoinSummary> => {
  const ordered = [...rooms].sort(
    (a, b) => Number(b.roomType === SPACE_TYPE) - Number(a.roomType === SPACE_TYPE)
  );
  const joined: string[] = [];

  const attempt = async (room: BackendHierarchyRoom): Promise<boolean> => {
    try {
      await joiner.joinRoom(room.roomId, via.get(room.roomId) ?? []);
      joined.push(room.roomId);
      return true;
    } catch {
      return false;
    }
  };

  const failedFirstPass: BackendHierarchyRoom[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await attempt(ordered[i]))) failedFirstPass.push(ordered[i]);
  }

  // A room can become joinable once its sub-space was joined: give failures a second chance.
  const failed: string[] = [];
  for (let i = 0; i < failedFirstPass.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await attempt(failedFirstPass[i]))) failed.push(failedFirstPass[i].roomId);
  }
  return { joined, failed };
};

/** "Join All Rooms": joins every joinable room of the space tree that is not joined yet. */
export const joinAllNativeSpaceRooms = async (
  session: NativeSpaceJoinSession,
  joiner: NativeSpaceJoiner,
  spaceId: string,
  isJoined: (roomId: string) => boolean
): Promise<NativeJoinSummary & { alreadyJoined: boolean }> => {
  const { rooms, via } = await fetchAllNativeSpaceRooms(session, spaceId);
  const joinable = getNativeJoinableRooms(rooms, isJoined);
  if (joinable.length === 0) return { joined: [], failed: [], alreadyJoined: true };
  const summary = await joinNativeRooms(joiner, joinable, via);
  return { ...summary, alreadyJoined: false };
};

// ---------------------------------------------------------------------------------------------
// Auto-join storage. Per space we remember which child rooms we have already seen.
// ---------------------------------------------------------------------------------------------

export const nativeAutoJoinStorageKey = (userId: string): string => `autoJoinSpaces:${userId}`;

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export const readNativeAutoJoinStore = (
  userId: string,
  storage: StorageLike | undefined
): NativeAutoJoinStore => {
  try {
    const raw = storage?.getItem(nativeAutoJoinStorageKey(userId));
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? (parsed as NativeAutoJoinStore) : {};
  } catch {
    return {};
  }
};

/** Writes the store and notifies listeners in this window (the storage event covers other tabs). */
export const writeNativeAutoJoinStore = (
  userId: string,
  store: NativeAutoJoinStore,
  storage: StorageLike | undefined
): void => {
  storage?.setItem(nativeAutoJoinStorageKey(userId), JSON.stringify(store));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(NATIVE_AUTO_JOIN_CHANGE_EVENT));
  }
};

/** The store with `spaceId` switched on (empty memory, so every existing room counts as new) or off. */
export const setNativeAutoJoinStore = (
  store: NativeAutoJoinStore,
  spaceId: string,
  enabled: boolean
): NativeAutoJoinStore => {
  const next: NativeAutoJoinStore = { ...store };
  if (enabled) {
    if (!next[spaceId]) next[spaceId] = [];
  } else {
    delete next[spaceId];
  }
  return next;
};

/**
 * Background run for one space with auto-join on: joins the rooms that are new since the last run.
 * Rooms that failed are not remembered, so they are retried on the next run. A no-op when auto-join
 * is off for `spaceId`.
 */
export const runNativeSpaceAutoJoin = async (
  session: NativeSpaceJoinSession,
  joiner: NativeSpaceJoiner,
  options: {
    userId: string;
    spaceId: string;
    isJoined: (roomId: string) => boolean;
    storage: StorageLike | undefined;
  }
): Promise<void> => {
  const { userId, spaceId, isJoined, storage } = options;
  const known = readNativeAutoJoinStore(userId, storage)[spaceId];
  if (!known) return;

  const { rooms, via } = await fetchAllNativeSpaceRooms(session, spaceId);
  const knownSet = new Set(known);
  const fresh = rooms.filter((room) => !knownSet.has(room.roomId));
  const { failed } = await joinNativeRooms(joiner, getNativeJoinableRooms(fresh, isJoined), via);

  // The user may have switched auto-join off while this ran: then nothing is written.
  const latest = readNativeAutoJoinStore(userId, storage);
  if (!latest[spaceId]) return;

  const failedSet = new Set(failed);
  const next = rooms.map((room) => room.roomId).filter((id) => !failedSet.has(id));
  const unchanged = next.length === known.length && next.every((id) => knownSet.has(id));
  // Only write on change: every write notifies listeners, which would trigger another run.
  if (!unchanged) {
    latest[spaceId] = next;
    writeNativeAutoJoinStore(userId, latest, storage);
  }
};
