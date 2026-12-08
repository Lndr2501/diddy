import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useNativeRoomListState } from '../../../hooks/useNativeRoomList';
import { mDirectAtom } from '../../../state/mDirectList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { useOrphanRooms } from '../../../state/hooks/roomList';

const useJsHomeRooms = (): string[] => {
  const mx = useMatrixClient();
  const mDirects = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  return useOrphanRooms(mx, allRoomsAtom, mDirects, roomToParents);
};

const useNativeHomeRooms = (): string[] => {
  const nativeState = useNativeRoomListState();
  return useMemo(() => (nativeState ? [...nativeState.homeRoomIds] : []), [nativeState]);
};

export const useHomeRooms = () => {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useNativeHomeRooms();
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useJsHomeRooms();
};
