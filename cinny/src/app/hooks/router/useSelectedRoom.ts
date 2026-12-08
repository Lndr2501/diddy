import { useParams } from 'react-router-dom';
import { getCanonicalAliasRoomId, isRoomAlias } from '../../utils/matrix';
import { useMatrixClientOptional } from '../useMatrixClient';
import { useNativeSession } from '../useMatrixSession';
import { useNativeRoomListState } from '../useNativeRoomList';
import { resolveRoomIdFromAlias } from '../../../client/nativeRoomListStore';

export const useSelectedRoom = (): string | undefined => {
  const nativeSession = useNativeSession();
  const nativeState = useNativeRoomListState();
  const mx = useMatrixClientOptional();

  const { roomIdOrAlias } = useParams();
  if (!roomIdOrAlias) return undefined;
  if (isRoomAlias(roomIdOrAlias)) {
    if (nativeSession) {
      return nativeState ? resolveRoomIdFromAlias(nativeState.roomsById, roomIdOrAlias) : undefined;
    }
    return mx ? getCanonicalAliasRoomId(mx, roomIdOrAlias) : undefined;
  }

  return roomIdOrAlias;
};
