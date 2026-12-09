import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useNativeSession } from './useMatrixSession';
import { useNativeRoomListState, useNativeRoomListStore } from './useNativeRoomList';
import { setVisibleInterval } from '../utils/visibleInterval';
import {
  NATIVE_AUTO_JOIN_CHANGE_EVENT,
  readNativeAutoJoinStore,
  runNativeSpaceAutoJoin,
  setNativeAutoJoinStore,
  writeNativeAutoJoinStore,
} from '../../client/nativeSpaceJoin';

const subscribe = (onChange: () => void) => {
  window.addEventListener(NATIVE_AUTO_JOIN_CHANGE_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(NATIVE_AUTO_JOIN_CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
};

const useAutoJoinSpaceKey = (userId: string): string =>
  useSyncExternalStore(
    subscribe,
    useCallback(
      () => Object.keys(readNativeAutoJoinStore(userId, globalThis.localStorage)).sort().join(','),
      [userId]
    )
  );

/** Auto-join switch of a space, stored like the JS shell does (`autoJoinSpaces:<user>`). */
export const useNativeSpaceAutoJoin = (spaceId: string): [boolean, (enabled: boolean) => void] => {
  const session = useNativeSession();
  const userId = session?.identity()?.userId ?? '';
  const key = useAutoJoinSpaceKey(userId);
  const enabled = useMemo(() => key.split(',').includes(spaceId), [key, spaceId]);
  const setEnabled = useCallback(
    (value: boolean) => {
      if (!userId) return;
      const store = readNativeAutoJoinStore(userId, globalThis.localStorage);
      writeNativeAutoJoinStore(
        userId,
        setNativeAutoJoinStore(store, spaceId, value),
        globalThis.localStorage
      );
    },
    [userId, spaceId]
  );
  return [enabled, setEnabled];
};

const RECHECK_INTERVAL_MS = 10 * 60 * 1000;
const CHILD_CHANGE_DEBOUNCE_MS = 2000;
const FIRST_RUN_DELAY_MS = 3000;

// One run per space at a time, like the JS worker.
const running = new Set<string>();

/**
 * Background worker of the native shell: keeps spaces with auto-join on in sync. Runs shortly after
 * the switch is turned on, when the children of a space change, and every few minutes as a safety net.
 */
export const useNativeSpaceAutoJoinWorker = (): void => {
  const session = useNativeSession();
  const store = useNativeRoomListStore();
  const roomListState = useNativeRoomListState();
  const userId = session?.identity()?.userId ?? '';
  const key = useAutoJoinSpaceKey(userId);
  const spaceIds = useMemo(() => (key ? key.split(',') : []), [key]);

  // Latest joined rooms, read at run time (the effects below must not restart on every sync).
  const roomsByIdRef = useRef(roomListState?.roomsById ?? {});
  roomsByIdRef.current = roomListState?.roomsById ?? {};

  const runAll = useCallback(() => {
    if (!session || !store) return;
    spaceIds.forEach((spaceId) => {
      if (!roomsByIdRef.current[spaceId] || running.has(spaceId)) return;
      running.add(spaceId);
      runNativeSpaceAutoJoin(session, store, {
        userId,
        spaceId,
        isJoined: (roomId) => !!roomsByIdRef.current[roomId],
        storage: globalThis.localStorage,
      })
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn('[auto-join] failed for space', spaceId, err);
        })
        .finally(() => {
          running.delete(spaceId);
        });
    });
  }, [session, store, spaceIds, userId]);

  useEffect(() => {
    if (spaceIds.length === 0) return undefined;
    const first = window.setTimeout(runAll, FIRST_RUN_DELAY_MS);
    const stopRecheck = setVisibleInterval(runAll, RECHECK_INTERVAL_MS);
    return () => {
      window.clearTimeout(first);
      stopRecheck();
    };
  }, [spaceIds, runAll]);

  // A new or removed child of a space is the moment auto-join matters.
  const childrenBySpace = roomListState?.spaceChildrenBySpace;
  useEffect(() => {
    if (spaceIds.length === 0) return undefined;
    const timer = window.setTimeout(runAll, CHILD_CHANGE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [childrenBySpace, spaceIds, runAll]);
};
