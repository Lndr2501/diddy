import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useNativeRoomListState } from '../../../hooks/useNativeRoomList';
import { mDirectAtom } from '../../../state/mDirectList';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { useDirects } from '../../../state/hooks/roomList';

const useJsDirectRooms = (): string[] => {
  const mx = useMatrixClient();
  const mDirects = useAtomValue(mDirectAtom);
  return useDirects(mx, allRoomsAtom, mDirects);
};

const useNativeDirectRooms = (): string[] => {
  const nativeState = useNativeRoomListState();
  return useMemo(() => (nativeState ? [...nativeState.directIds] : []), [nativeState]);
};

export const useDirectRooms = () => {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useNativeDirectRooms();
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useJsDirectRooms();
};
