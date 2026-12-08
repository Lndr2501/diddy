import { useMemo } from 'react';
import { useMatrixClientOptional } from './useMatrixClient';
import { useNativeSession } from './useMatrixSession';
import { useNativeRoomListState } from './useNativeRoomList';
import { resolveRoomIdFromAlias } from '../../client/nativeRoomListStore';

import { getCanonicalAliasRoomId, isRoomAlias } from '../utils/matrix';

export const useJoinedRoomId = (allRooms: string[], roomIdOrAlias: string): string | undefined => {
  const nativeSession = useNativeSession();
  const nativeState = useNativeRoomListState();
  const mx = useMatrixClientOptional();

  const joinedRoomId = useMemo(() => {
    let roomId: string | undefined = roomIdOrAlias;
    if (isRoomAlias(roomIdOrAlias)) {
      if (nativeSession) {
        roomId = nativeState
          ? resolveRoomIdFromAlias(nativeState.roomsById, roomIdOrAlias)
          : undefined;
      } else {
        roomId = mx ? getCanonicalAliasRoomId(mx, roomIdOrAlias) : undefined;
      }
    }

    if (roomId && allRooms.includes(roomId)) return roomId;
    return undefined;
  }, [nativeSession, nativeState, mx, allRooms, roomIdOrAlias]);

  return joinedRoomId;
};
