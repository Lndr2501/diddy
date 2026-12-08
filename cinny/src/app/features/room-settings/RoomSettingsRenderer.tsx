import React from 'react';
import { RoomSettings } from './RoomSettings';
import { NativeRoomSettings } from './NativeRoomSettings';
import { Modal500 } from '../../components/Modal500';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useCloseRoomSettings, useRoomSettingsState } from '../../state/hooks/roomSettings';
import { useAllJoinedRoomsSet, useGetRoom } from '../../hooks/useGetRoom';
import { RoomSettingsState } from '../../state/roomSettings';
import { RoomProvider } from '../../hooks/useRoom';
import { SpaceProvider } from '../../hooks/useSpace';

type RenderSettingsProps = {
  state: RoomSettingsState;
};
function RenderSettings({ state }: RenderSettingsProps) {
  const { roomId, spaceId, page } = state;
  const closeSettings = useCloseRoomSettings();
  const allJoinedRooms = useAllJoinedRoomsSet();
  const getRoom = useGetRoom(allJoinedRooms);
  const room = getRoom(roomId);
  const space = spaceId ? getRoom(spaceId) : undefined;

  if (!room) return null;

  return (
    <Modal500 requestClose={closeSettings}>
      <SpaceProvider value={space ?? null}>
        <RoomProvider value={room}>
          <RoomSettings initialPage={page} requestClose={closeSettings} />
        </RoomProvider>
      </SpaceProvider>
    </Modal500>
  );
}

export function RoomSettingsRenderer() {
  const state = useRoomSettingsState();
  const nativeSession = useNativeSession();
  const closeSettings = useCloseRoomSettings();

  if (!state) return null;
  if (nativeSession) {
    return (
      <Modal500 requestClose={closeSettings}>
        <NativeRoomSettings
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
