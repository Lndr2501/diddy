import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { NativeSession } from '../../client/nativeSession';
import {
  NativeRoomActivity,
  ReadReceipt,
  sharedNativeActivity,
} from '../../client/nativeRoomActivity';

/** The session's typing and read-receipt store (one per session). */
export const useNativeActivity = (session: NativeSession): NativeRoomActivity =>
  useMemo(() => sharedNativeActivity(session), [session]);

/** Re-renders on every change of the store and returns its version. */
const useActivityVersion = (activity: NativeRoomActivity): number => {
  const subscribe = useCallback((onChange: () => void) => activity.subscribe(onChange), [activity]);
  return useSyncExternalStore(subscribe, () => activity.getVersion());
};

/** Who is typing in a room (ourselves included; the view filters). */
export const useNativeTyping = (activity: NativeRoomActivity, roomId: string): readonly string[] => {
  const version = useActivityVersion(activity);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => activity.typingIn(roomId), [activity, roomId, version]);
};

/** The newest read receipt of every user in a room. */
export const useNativeReceipts = (activity: NativeRoomActivity, roomId: string): ReadReceipt[] => {
  const version = useActivityVersion(activity);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => activity.receiptsIn(roomId), [activity, roomId, version]);
};
