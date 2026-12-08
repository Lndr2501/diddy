import React from 'react';
import { useParams } from 'react-router-dom';
import { useNativeSession } from '../../../hooks/useNativeSession';
import { NativeRoomView } from './NativeRoomView';

/**
 * The room route on the native session: reads the room id from the URL and shows its chat. `null`
 * on the matrix-js-sdk path, where the existing `Room` is rendered instead. A room alias in the
 * URL is not resolved here; the room list links by room id.
 */
export function NativeRoomRoute() {
  const session = useNativeSession();
  const { roomIdOrAlias } = useParams();
  if (!session || !roomIdOrAlias) return null;
  const roomId = decodeURIComponent(roomIdOrAlias);
  return <NativeRoomView key={roomId} session={session} roomId={roomId} />;
}
