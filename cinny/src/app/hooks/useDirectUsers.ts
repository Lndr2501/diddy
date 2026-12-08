import { useMemo } from 'react';
import { AccountDataEvent, MDirectContent } from '../../types/matrix/accountData';
import { useAccountData } from './useAccountData';
import { useAllJoinedRoomsSet, useGetRoom } from './useGetRoom';
import { useNativeSession } from './useMatrixSession';
import { useNativeRoomListState } from './useNativeRoomList';

const useJsDirectUsers = (): string[] => {
  const directEvent = useAccountData(AccountDataEvent.Direct);
  const content = directEvent?.getContent<MDirectContent>();

  const allJoinedRooms = useAllJoinedRoomsSet();
  const getRoom = useGetRoom(allJoinedRooms);

  const users = useMemo(() => {
    if (typeof content !== 'object') return [];

    const u = Object.keys(content).filter((userId) => {
      const rooms = content[userId];
      if (!Array.isArray(rooms)) return false;
      const hasDM = rooms.some((roomId) => typeof roomId === 'string' && !!getRoom(roomId));
      return hasDM;
    });

    return u;
  }, [content, getRoom]);

  return users;
};

const useNativeDirectUsers = (): string[] => {
  const nativeState = useNativeRoomListState();
  return useMemo(() => {
    if (!nativeState) return [];
    const { mDirectContent, roomsById } = nativeState;
    return Object.keys(mDirectContent).filter((userId) =>
      mDirectContent[userId].some((roomId) => !!roomsById[roomId])
    );
  }, [nativeState]);
};

export const useDirectUsers = (): string[] => {
  const nativeSession = useNativeSession();
  // Mode is fixed for the lifetime of the router (JS vs native), so hook order never changes.
  if (nativeSession) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useNativeDirectUsers();
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useJsDirectUsers();
};
