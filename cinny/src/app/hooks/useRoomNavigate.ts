import { useCallback } from 'react';
import { NavigateOptions, useNavigate } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { getCanonicalAliasOrRoomId } from '../utils/matrix';
import {
  getDirectRoomPath,
  getHomeRoomPath,
  getSpacePath,
  getSpaceRoomPath,
} from '../pages/pathUtils';
import { useMatrixClientOptional } from './useMatrixClient';
import { useNativeSession } from './useMatrixSession';
import { getOrphanParents, guessPerfectParent } from '../utils/room';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { mDirectAtom } from '../state/mDirectList';
import { useSelectedSpace } from './router/useSelectedSpace';
import { settingsAtom } from '../state/settings';
import { useSetting } from '../state/hooks/settings';

export const useRoomNavigate = () => {
  const navigate = useNavigate();
  const nativeSession = useNativeSession();
  const mx = useMatrixClientOptional();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const mDirects = useAtomValue(mDirectAtom);
  const spaceSelectedId = useSelectedSpace();
  const [developerTools] = useSetting(settingsAtom, 'developerTools');

  const resolveIdOrAlias = useCallback(
    (roomId: string): string => {
      // Native room routes (NativeRoomRoute.tsx) take the room id directly.
      if (nativeSession) return roomId;
      return mx ? getCanonicalAliasOrRoomId(mx, roomId) : roomId;
    },
    [nativeSession, mx]
  );

  const navigateSpace = useCallback(
    (roomId: string) => {
      const roomIdOrAlias = resolveIdOrAlias(roomId);
      navigate(getSpacePath(roomIdOrAlias));
    },
    [resolveIdOrAlias, navigate]
  );

  const navigateRoom = useCallback(
    (roomId: string, eventId?: string, opts?: NavigateOptions) => {
      const roomIdOrAlias = resolveIdOrAlias(roomId);
      const openSpaceTimeline = developerTools && spaceSelectedId === roomId;

      const orphanParents = openSpaceTimeline ? [roomId] : getOrphanParents(roomToParents, roomId);
      if (orphanParents.length > 0) {
        let parentSpace: string;
        if (spaceSelectedId && orphanParents.includes(spaceSelectedId)) {
          parentSpace = spaceSelectedId;
        } else if (!nativeSession && mx) {
          parentSpace = guessPerfectParent(mx, roomId, orphanParents) ?? orphanParents[0];
        } else {
          parentSpace = orphanParents[0];
        }

        const pSpaceIdOrAlias = resolveIdOrAlias(parentSpace);

        navigate(
          getSpaceRoomPath(pSpaceIdOrAlias, openSpaceTimeline ? roomId : roomIdOrAlias, eventId),
          opts
        );
        return;
      }

      if (mDirects.has(roomId)) {
        navigate(getDirectRoomPath(roomIdOrAlias, eventId), opts);
        return;
      }

      navigate(getHomeRoomPath(roomIdOrAlias, eventId), opts);
    },
    [
      resolveIdOrAlias,
      nativeSession,
      mx,
      navigate,
      spaceSelectedId,
      roomToParents,
      mDirects,
      developerTools,
    ]
  );

  return {
    navigateSpace,
    navigateRoom,
  };
};
