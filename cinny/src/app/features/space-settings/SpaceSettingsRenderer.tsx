import React from 'react';
import { SpaceSettings } from './SpaceSettings';
import { NativeSpaceSettings } from './NativeSpaceSettings';
import { Modal500 } from '../../components/Modal500';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useCloseSpaceSettings, useSpaceSettingsState } from '../../state/hooks/spaceSettings';
import { useAllJoinedRoomsSet, useGetRoom } from '../../hooks/useGetRoom';
import { SpaceSettingsState } from '../../state/spaceSettings';
import { RoomProvider } from '../../hooks/useRoom';
import { SpaceProvider } from '../../hooks/useSpace';

type RenderSettingsProps = {
  state: SpaceSettingsState;
};
function RenderSettings({ state }: RenderSettingsProps) {
  const { roomId, spaceId, page } = state;
  const closeSettings = useCloseSpaceSettings();
  const allJoinedRooms = useAllJoinedRoomsSet();
  const getRoom = useGetRoom(allJoinedRooms);
  const room = getRoom(roomId);
  const space = spaceId && spaceId !== roomId ? getRoom(spaceId) : undefined;

  if (!room) return null;

  return (
    <Modal500 requestClose={closeSettings}>
      <SpaceProvider value={space ?? null}>
        <RoomProvider value={room}>
          <SpaceSettings initialPage={page} requestClose={closeSettings} />
        </RoomProvider>
      </SpaceProvider>
    </Modal500>
  );
}

export function SpaceSettingsRenderer() {
  const state = useSpaceSettingsState();
  const nativeSession = useNativeSession();
  const closeSettings = useCloseSpaceSettings();

  if (!state) return null;
  if (nativeSession) {
    return (
      <Modal500 requestClose={closeSettings}>
        <NativeSpaceSettings
          roomId={state.roomId}
          session={nativeSession}
          initialPage={state.page}
          requestClose={closeSettings}
        />
      </Modal500>
    );
  }
  return <RenderSettings state={state} />;
}
