import { useMatch, useParams } from 'react-router-dom';
import { getCanonicalAliasRoomId, isRoomAlias } from '../../utils/matrix';
import { useMatrixClientOptional } from '../useMatrixClient';
import { useNativeSession } from '../useMatrixSession';
import { useNativeRoomListState } from '../useNativeRoomList';
import { resolveRoomIdFromAlias } from '../../../client/nativeRoomListStore';
import { getSpaceLobbyPath, getSpaceSearchPath } from '../../pages/pathUtils';

export const useSelectedSpace = (): string | undefined => {
  const nativeSession = useNativeSession();
  const nativeState = useNativeRoomListState();
  const mx = useMatrixClientOptional();

  const { spaceIdOrAlias } = useParams();
  if (!spaceIdOrAlias) return undefined;
  if (isRoomAlias(spaceIdOrAlias)) {
    if (nativeSession) {
      return nativeState
        ? resolveRoomIdFromAlias(nativeState.roomsById, spaceIdOrAlias)
        : undefined;
    }
    return mx ? getCanonicalAliasRoomId(mx, spaceIdOrAlias) : undefined;
  }

  return spaceIdOrAlias;
};

export const useSpaceLobbySelected = (spaceIdOrAlias: string): boolean => {
  const match = useMatch({
    path: decodeURIComponent(getSpaceLobbyPath(spaceIdOrAlias)),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};

export const useSpaceSearchSelected = (spaceIdOrAlias: string): boolean => {
  const match = useMatch({
    path: decodeURIComponent(getSpaceSearchPath(spaceIdOrAlias)),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};
