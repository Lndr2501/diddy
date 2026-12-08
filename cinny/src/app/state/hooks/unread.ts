import { useCallback, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { RoomToUnread, Unread } from '../../../types/matrix/room';
import { roomToUnreadAtom, unreadEqual } from '../room/roomToUnread';

export const compareUnreadEqual = (u1?: Unread, u2?: Unread): boolean => {
  // Both undefined (a read room or space) is equal: otherwise every read room re-renders on
  // each unread change anywhere in the account.
  if (u1 === u2) return true;
  if (!u1 || !u2) return false;
  return unreadEqual(u1, u2);
};

export const getRoomsUnread = (rooms: string[], roomToUnread: RoomToUnread): Unread | undefined => {
  const unread = rooms.reduce<Unread | undefined>((u, roomId) => {
    const roomUnread = roomToUnread.get(roomId);
    if (!roomUnread) return u;
    const newUnread: Unread = u ?? {
      total: 0,
      highlight: 0,
      from: new Set(),
    };
    newUnread.total += roomUnread.total;
    newUnread.highlight += roomUnread.highlight;
    newUnread.from?.add(roomId);
    return newUnread;
  }, undefined);
  return unread;
};

/** How the account-wide unread state is shown as one dot (favicon, bell, inbox tab). */
export type UnreadLevel = 'none' | 'unread' | 'highlight';

/** No dot without an unread message; red when any of them is a highlight, else yellow. */
export const getUnreadLevel = (roomToUnread: RoomToUnread): UnreadLevel => {
  let notification = false;
  let highlight = false;
  // eslint-disable-next-line no-restricted-syntax
  for (const unread of roomToUnread.values()) {
    if (unread.total > 0) notification = true;
    if (unread.highlight > 0) highlight = true;
    if (notification && highlight) return 'highlight';
  }
  return notification ? 'unread' : 'none';
};

export const hasUnreadHighlight = (roomToUnread: RoomToUnread): boolean => {
  // eslint-disable-next-line no-restricted-syntax
  for (const unread of roomToUnread.values()) {
    if (unread.highlight > 0) return true;
  }
  return false;
};

const unreadRoomIds = (roomToUnread: RoomToUnread): ReadonlySet<string> => new Set(roomToUnread.keys());
export const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && Array.from(a).every((id) => b.has(id));

/**
 * The rooms with anything unread. Changes only when a room becomes unread or read, not with every
 * new message (which changes the counts): the room lists only need to know which rooms to keep
 * in a closed category.
 */
export const useUnreadRoomIds = (roomToUnreadAtm: typeof roomToUnreadAtom): ReadonlySet<string> => {
  const idsAtom = useMemo(
    () => selectAtom(roomToUnreadAtm, unreadRoomIds, sameIds),
    [roomToUnreadAtm]
  );
  return useAtomValue(idsAtom);
};

/**
 * The strongest unread state over all rooms. Changes only when the dot changes, not with every
 * new message (which changes the counts).
 */
export const useUnreadLevel = (roomToUnreadAtm: typeof roomToUnreadAtom): UnreadLevel => {
  const levelAtom = useMemo(() => selectAtom(roomToUnreadAtm, getUnreadLevel), [roomToUnreadAtm]);
  return useAtomValue(levelAtom);
};

/** Whether any room has an unread mention or keyword (highlight). */
export const useHasUnreadHighlight = (roomToUnreadAtm: typeof roomToUnreadAtom): boolean => {
  const highlightAtom = useMemo(
    () => selectAtom(roomToUnreadAtm, hasUnreadHighlight),
    [roomToUnreadAtm]
  );
  return useAtomValue(highlightAtom);
};

export const useRoomsUnread = (
  rooms: string[],
  roomToUnreadAtm: typeof roomToUnreadAtom
): Unread | undefined => {
  const selector = useCallback(
    (roomToUnread: RoomToUnread) => getRoomsUnread(rooms, roomToUnread),
    [rooms]
  );
  const unreadAtom = useMemo(
    () => selectAtom(roomToUnreadAtm, selector, compareUnreadEqual),
    [roomToUnreadAtm, selector]
  );
  return useAtomValue(unreadAtom);
};

/**
 * Only whether the room has anything unread: a view that needs no counts does not re-render for
 * every new message (each one changes the counts).
 */
export const useRoomHasUnread = (
  roomId: string,
  roomToUnreadAtm: typeof roomToUnreadAtom
): boolean => {
  const hasUnreadAtom = useMemo(
    () => selectAtom(roomToUnreadAtm, (roomToUnread: RoomToUnread) => roomToUnread.has(roomId)),
    [roomToUnreadAtm, roomId]
  );
  return useAtomValue(hasUnreadAtom);
};

export const useRoomUnread = (
  roomId: string,
  roomToUnreadAtm: typeof roomToUnreadAtom
): Unread | undefined => {
  const unreadAtom = useMemo(
    () =>
      selectAtom(
        roomToUnreadAtm,
        (roomToUnread: RoomToUnread) => roomToUnread.get(roomId),
        compareUnreadEqual
      ),
    [roomToUnreadAtm, roomId]
  );
  return useAtomValue(unreadAtom);
};
