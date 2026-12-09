import React from 'react';
import { useParams } from 'react-router-dom';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useNativeRoomListState } from '../../../hooks/useNativeRoomList';
import { resolveRouteRoomId } from '../../../../client/nativeRoomListStore';
import { NativeRoomView } from './NativeRoomView';

/**
 * The room route on the native session: reads the room id from the URL and shows its chat. `null`
 * on the matrix-js-sdk path, where the existing `Room` is rendered instead. A `#alias:server` in
 * the URL is resolved to the joined room that has it as canonical alias; nothing shows until the
 * room list knows that room.
 */
export function NativeRoomRoute() {
  const session = useNativeSession();
  const listState = useNativeRoomListState();
  const { roomIdOrAlias, eventId, spaceIdOrAlias } = useParams();
  if (!session || !roomIdOrAlias) return null;
  const routed = decodeURIComponent(roomIdOrAlias);
  const roomId = routed.startsWith('#')
    ? listState && resolveRouteRoomId(listState.roomsById, routed)
    : routed;
  if (!roomId) return null;
  const spaceRouted = spaceIdOrAlias ? decodeURIComponent(spaceIdOrAlias) : undefined;
  let parentSpaceId: string | undefined;
  if (spaceRouted) {
    parentSpaceId = spaceRouted.startsWith('#')
      ? listState && resolveRouteRoomId(listState.roomsById, spaceRouted)
      : spaceRouted;
  }
  const focusEventId = eventId ? decodeURIComponent(eventId) : undefined;
  return (
    <NativeRoomView
      key={roomId}
      session={session}
      roomId={roomId}
      focusEventId={focusEventId}
      parentSpaceId={parentSpaceId}
    />
  );
}
