import React from 'react';
import { DIRECT_PATH, HOME_PATH, SPACE_PATH, _ROOM_PATH } from '../../../pages/paths';
import { NativeRoomRoute } from './NativeRoomRoute';

/**
 * The room view routes of the native shell: one per area, under the same paths as the JS router
 * (`/home/:room`, `/direct/:room`, `/:space/:room`). More specific than the area wildcards of
 * `nativeRoutes.tsx`, so React Router picks them for a room URL and leaves the area entries (the
 * room list work) alone.
 */
const under = (area: string) => `${area.replace(/\/$/, '')}/${_ROOM_PATH}`;

export const nativeRoomRoutes: Array<{ path: string; element: React.ReactElement }> = [
  { path: under(HOME_PATH), element: <NativeRoomRoute /> },
  { path: under(DIRECT_PATH), element: <NativeRoomRoute /> },
  { path: under(SPACE_PATH), element: <NativeRoomRoute /> },
];
