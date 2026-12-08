import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { NativeThread, NativeThreadState } from '../../client/nativeThread';
import type { NativeSession } from '../../client/nativeSession';

const NEVER = () => () => undefined;

/**
 * The open thread of a room on the native session: reads its replies through the sidecar and
 * follows the room's sync. It starts over when the room or the root changes, or on `reload`.
 * `thread` is `undefined` for the first render of a root.
 */
export const useNativeThread = (
  session: NativeSession,
  roomId: string,
  rootId: string
): { thread: NativeThread | undefined; state: NativeThreadState; reload: () => void } => {
  const [thread, setThread] = useState<NativeThread>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const next = new NativeThread(session, roomId, rootId);
    setThread(next);
    next.open().catch(() => undefined);
    return () => {
      next.dispose();
      setThread(undefined);
    };
  }, [session, roomId, rootId, attempt]);

  const empty = useMemo<NativeThreadState>(
    () => ({ rootId, messages: [], prevBatch: undefined, loading: true }),
    [rootId]
  );
  const state = useSyncExternalStore(
    thread ? (listener) => thread.subscribe(listener) : NEVER,
    () => thread?.getState() ?? empty
  );
  return { thread, state, reload: () => setAttempt((n) => n + 1) };
};
