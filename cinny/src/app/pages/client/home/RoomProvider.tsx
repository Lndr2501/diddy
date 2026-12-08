import React, { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { IsDirectRoomProvider, RoomProvider } from '../../../hooks/useRoom';
import { useMatrixClientOptional } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useNativeRoomAdapter } from '../../../hooks/useNativeRoomList';
import { JoinBeforeNavigate } from '../../../features/join-before-navigate';
import { useHomeRooms } from './useHomeRooms';
import { useSearchParamsViaServers } from '../../../hooks/router/useSearchParamsViaServers';
import { favouriteRoomsAtom } from '../../../state/room/favouriteRooms';

export function HomeRouteRoomProvider({ children }: { children: ReactNode }) {
  const nativeSession = useNativeSession();
  const getNativeRoom = useNativeRoomAdapter();
  const mx = useMatrixClientOptional();
  const rooms = useHomeRooms();
  const favouriteRooms = useAtomValue(favouriteRoomsAtom);

  const { roomIdOrAlias, eventId } = useParams();
  const viaServers = useSearchParamsViaServers();
  const roomId = useSelectedRoom();
  const room = nativeSession ? getNativeRoom(roomId) : mx?.getRoom(roomId) ?? undefined;

  if (!room || (!rooms.includes(room.roomId) && !favouriteRooms.has(room.roomId))) {
    return (
      <JoinBeforeNavigate
        roomIdOrAlias={roomIdOrAlias!}
        eventId={eventId}
        viaServers={viaServers}
      />
    );
  }

  return (
    <RoomProvider key={room.roomId} value={room}>
      <IsDirectRoomProvider value={false}>{children}</IsDirectRoomProvider>
    </RoomProvider>
  );
}
