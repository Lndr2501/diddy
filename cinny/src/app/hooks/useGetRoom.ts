import { Room } from 'matrix-js-sdk';
import { useAtomValue } from 'jotai';
import { useCallback, useMemo } from 'react';
import { allRoomsAtom } from '../state/room-list/roomList';
import { useMatrixClientOptional } from './useMatrixClient';
import { useNativeSession } from './useMatrixSession';
import { useNativeRoomAdapter } from './useNativeRoomList';

export const useAllJoinedRoomsSet = () => {
  const allRooms = useAtomValue(allRoomsAtom);
  const allJoinedRooms = useMemo(() => new Set(allRooms), [allRooms]);

  return allJoinedRooms;
};

export type GetRoomCallback = (roomId: string) => Room | undefined;
export const useGetRoom = (rooms: Set<string>): GetRoomCallback => {
  const nativeSession = useNativeSession();
  const getNativeRoom = useNativeRoomAdapter();
  const mx = useMatrixClientOptional();

  const getRoom: GetRoomCallback = useCallback(
    (rId: string) => {
      if (rooms.has(rId)) {
        if (nativeSession) return getNativeRoom(rId);
        return mx?.getRoom(rId) ?? undefined;
      }
      return undefined;
    },
    [nativeSession, getNativeRoom, mx, rooms]
  );

  return getRoom;
};
