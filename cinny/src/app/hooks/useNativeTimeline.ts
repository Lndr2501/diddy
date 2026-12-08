import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { NativeSession } from '../../client/nativeSession';
import {
  NativeRoomTimeline,
  NativeRoomTimelineState,
  sharedNativeTimeline,
} from '../../client/nativeRoomTimeline';

/** The session's shared timeline (rooms, history, sends); one per session. */
export const useNativeTimeline = (session: NativeSession): NativeRoomTimeline =>
  useMemo(() => sharedNativeTimeline(session), [session]);

/** The timeline's state, re-read whenever it changes. */
export const useNativeTimelineState = (timeline: NativeRoomTimeline): NativeRoomTimelineState => {
  const subscribe = useCallback(
    (onChange: () => void) => timeline.subscribe(() => onChange()),
    [timeline]
  );
  return useSyncExternalStore(subscribe, () => timeline.getState());
};
