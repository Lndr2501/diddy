/**
 * Pure data helpers for the global quick-switcher / search modal (`Search.tsx`) on the native
 * Rust backend. No React, DOM or `matrix-js-sdk` runtime imports, so it can be unit-tested in
 * plain Node (`cinny/tests/nativeSearchModal.test.cjs`).
 */
import type { BackendRoom } from './rustBackend';
import {
  compareRoomActivity,
  getAllAncestors,
  roomDisplayName,
} from './nativeRoomListStore';

export type NativeSearchFilter = 'rooms' | 'spaces' | 'directs';

/** Parses a leading `#`, `*`, or `@` filter prefix from the modal query. */
export const parseNativeSearchQuery = (
  raw: string
): { filter: NativeSearchFilter | undefined; term: string } => {
  const trimmed = raw.trim();
  const prefix = trimmed[0];
  if (prefix === '#') return { filter: 'rooms', term: trimmed.slice(1) };
  if (prefix === '*') return { filter: 'spaces', term: trimmed.slice(1) };
  if (prefix === '@') return { filter: 'directs', term: trimmed.slice(1) };
  return { filter: undefined, term: trimmed };
};

/**
 * Inverts `m.direct` (`userId -> roomId[]`) into a `roomId -> userId` lookup so the quick
 * switcher can match and display the peer's Matrix localpart and server name for DM rooms.
 */
export const buildDmUserByRoom = (
  mDirectContent: Readonly<Record<string, readonly string[]>>
): Map<string, string> => {
  const map = new Map<string, string>();
  Object.entries(mDirectContent).forEach(([userId, roomIds]) => {
    if (!Array.isArray(roomIds)) return;
    roomIds.forEach((roomId) => {
      if (typeof roomId === 'string' && !map.has(roomId)) {
        map.set(roomId, userId);
      }
    });
  });
  return map;
};

/** Partitions joined rooms into non-direct rooms, DMs, and spaces for the search modal. */
export const partitionNativeSearchRooms = (
  roomsById: Readonly<Record<string, BackendRoom>>,
  directRoomIds: ReadonlySet<string>,
  spaceIds: readonly string[],
  directIds: readonly string[]
): { rooms: string[]; directs: string[]; spaces: string[] } => {
  const rooms = Object.values(roomsById)
    .filter((room) => !room.isSpace && !directRoomIds.has(room.roomId))
    .map((room) => room.roomId);
  return {
    rooms,
    directs: [...directIds],
    spaces: [...spaceIds],
  };
};

/** Returns the target room IDs searched for a given prefix filter. */
export const selectNativeSearchTargets = (
  filter: NativeSearchFilter | undefined,
  rooms: readonly string[],
  directs: readonly string[],
  spaces: readonly string[]
): string[] => {
  if (filter === 'rooms') return [...rooms];
  if (filter === 'spaces') return [...spaces];
  if (filter === 'directs') return [...directs];
  return [...rooms, ...directs, ...spaces];
};

/** Returns the default recent/active list shown before the user types a search term. */
export const selectTopActiveNativeRooms = (
  filter: NativeSearchFilter | undefined,
  rooms: readonly string[],
  directs: readonly string[],
  spaces: readonly string[],
  activityTsByRoom: Readonly<Record<string, number>>,
  roomsById: Readonly<Record<string, BackendRoom>>,
  limit = 20
): string[] => {
  if (filter === 'spaces') return [...spaces];
  const byActivity = (a: string, b: string) =>
    compareRoomActivity(a, b, activityTsByRoom, roomsById);
  if (filter === 'directs') return [...directs].sort(byActivity).slice(0, limit);
  if (filter === 'rooms') return [...rooms].sort(byActivity).slice(0, limit);
  return [...rooms, ...directs].sort(byActivity).slice(0, limit);
};

/** Builds the searchable strings for one room (room name, alias, and DM peer localpart/userId). */
export const nativeSearchStringsForRoom = (
  roomId: string,
  roomsById: Readonly<Record<string, BackendRoom>>,
  dmUserByRoom: ReadonlyMap<string, string>
): string | string[] => {
  const room = roomsById[roomId];
  const name = room ? roomDisplayName(room) : roomId;
  const dmUserId = dmUserByRoom.get(roomId);
  const extras: string[] = [];
  if (dmUserId) {
    const colon = dmUserId.indexOf(':');
    const localpart = dmUserId.startsWith('@') && colon > 1 ? dmUserId.slice(1, colon) : undefined;
    if (localpart) extras.push(localpart);
    extras.push(dmUserId);
  }
  if (room?.canonicalAlias && room.canonicalAlias !== name) {
    extras.push(room.canonicalAlias);
  }
  return extras.length > 0 ? [name, ...extras] : name;
};

/** Resolves the top-level (orphan) space and direct parent space for display in a search result row. */
export const resolveNativeSearchParents = (
  roomId: string,
  roomToParents: ReadonlyMap<string, ReadonlySet<string>>,
  orphanSpaceIds: readonly string[]
): { orphanParent?: string; directParent?: string } => {
  const ancestors = getAllAncestors(roomToParents, roomId);
  const orphanParent = orphanSpaceIds.find((spaceId) => ancestors.has(spaceId));
  const exactParents = roomToParents.get(roomId);
  const directParent = exactParents ? Array.from(exactParents)[0] : undefined;
  return { orphanParent, directParent };
};
