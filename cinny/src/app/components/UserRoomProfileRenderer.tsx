import React, { useCallback } from 'react';
import { useSetAtom } from 'jotai';
import { Overlay, OverlayBackdrop, OverlayCenter, PopOut } from 'folds';
import FocusTrap from 'focus-trap-react';
import { useUserRoomProfileState } from '../state/hooks/userRoomProfile';
import { UserRoomProfile } from './user-profile';
import { userRoomProfileAtom, UserRoomProfileState } from '../state/userRoomProfile';
import { useAllJoinedRoomsSet, useGetRoom } from '../hooks/useGetRoom';
import { stopPropagation } from '../utils/keyboard';
import { SpaceProvider } from '../hooks/useSpace';
import { RoomProvider } from '../hooks/useRoom';
import * as sheetCss from './sheet/Sheet.css';
import { useMatrixClient } from '../hooks/useMatrixClient';
import { useNativeSession } from '../hooks/useMatrixSession';
import { NativeUserRoomProfile } from './user-profile/NativeUserRoomProfile';
import type { NativeSession } from '../../client/nativeSession';
import { useDiddyProfile } from '../plugins/diddy/profiles';
import { ProfileCardShell } from './user-profile/ProfileCardView';
import { useTranslation } from 'react-i18next';

function UserRoomProfileContextMenu({ state }: { state: UserRoomProfileState }) {
  const { t } = useTranslation();
  const { roomId, spaceId, userId, cords, position } = state;
  const allJoinedRooms = useAllJoinedRoomsSet();
  const getRoom = useGetRoom(allJoinedRooms);
  const room = getRoom(roomId);
  const space = spaceId ? getRoom(spaceId) : undefined;

  const setUserRoomProfile = useSetAtom(userRoomProfileAtom);
  // the frame (#87) sticks out over the card, so it goes around the clipping popover / dialog
  const mx = useMatrixClient();
  const frame = useDiddyProfile(mx, userId)?.frame;
  // Only close what is still open: switching from the small popover to the big profile unmounts
  // the popover, and its focus trap reports that as a close.
  const close = useCallback(
    () => setUserRoomProfile((current) => (current === state ? undefined : current)),
    [setUserRoomProfile, state]
  );

  if (!room) return null;

  const profile = (
    <SpaceProvider value={space ?? null}>
      <RoomProvider value={room}>
        <UserRoomProfile userId={userId} large={state.large} />
      </RoomProvider>
    </SpaceProvider>
  );

  if (state.large) {
    return (
      <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
        <OverlayCenter>
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: close,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
            }}
          >
            <ProfileCardShell
              frame={frame}
              large
              menuProps={{
                role: 'dialog',
                'aria-label': t('common.userRoomProfileRenderer.profile'),
              }}
            >
              {profile}
            </ProfileCardShell>
          </FocusTrap>
        </OverlayCenter>
      </Overlay>
    );
  }

  return (
    <PopOut
      anchor={cords}
      position={position ?? 'Top'}
      align="Start"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <ProfileCardShell frame={frame}>{profile}</ProfileCardShell>
        </FocusTrap>
      }
    />
  );
}

function NativeUserRoomProfileContextMenu({
  state,
  session,
}: {
  state: UserRoomProfileState;
  session: NativeSession;
}) {
  const { t } = useTranslation();
  const { roomId, userId, cords, position } = state;
  const setUserRoomProfile = useSetAtom(userRoomProfileAtom);
  const close = useCallback(
    () => setUserRoomProfile((current) => (current === state ? undefined : current)),
    [setUserRoomProfile, state]
  );

  const profile = (
    <NativeUserRoomProfile roomId={roomId} userId={userId} session={session} large={state.large} />
  );

  if (state.large) {
    return (
      <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
        <OverlayCenter>
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: close,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
            }}
          >
            <ProfileCardShell
              frame={undefined}
              large
              menuProps={{
                role: 'dialog',
                'aria-label': t('common.userRoomProfileRenderer.profile'),
              }}
            >
              {profile}
            </ProfileCardShell>
          </FocusTrap>
        </OverlayCenter>
      </Overlay>
    );
  }

  return (
    <PopOut
      anchor={cords}
      position={position ?? 'Top'}
      align="Start"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <ProfileCardShell frame={undefined}>{profile}</ProfileCardShell>
        </FocusTrap>
      }
    />
  );
}

export function UserRoomProfileRenderer() {
  const state = useUserRoomProfileState();
  const nativeSession = useNativeSession();

  if (!state) return null;
  if (nativeSession) {
    return <NativeUserRoomProfileContextMenu state={state} session={nativeSession} />;
  }
  return <UserRoomProfileContextMenu state={state} />;
}
