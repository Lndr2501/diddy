import { useCallback, useEffect, useState } from 'react';
import type { NativeSession } from '../../client/nativeSession';
import { fetchNativePinnedEventIds } from '../../client/nativePinnedEvents';

export type NativePinnedEventsState = {
  pinnedEventIds: string[];
  loading: boolean;
  refresh: () => void;
  setPinnedEventIds: (next: string[]) => void;
};

/**
 * Loads `m.room.pinned_events` for a room on the native session and refreshes
 * whenever a sync delta arrives for that room.
 */
export function useNativePinnedEvents(
  session: NativeSession | undefined,
  roomId: string | undefined
): NativePinnedEventsState {
  const [pinnedEventIds, setPinnedEventIds] = useState<string[]>([]);
  const [loading, setLoading] = useState<boolean>(!!session && !!roomId);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision((r) => r + 1);
  }, []);

  useEffect(() => {
    if (!session || !roomId) {
      setPinnedEventIds([]);
      setLoading(false);
      return undefined;
    }
    let active = true;
    setLoading(true);
    fetchNativePinnedEventIds(session, roomId)
      .then((ids) => {
        if (!active) return;
        setPinnedEventIds(ids);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session, roomId, revision]);

  useEffect(() => {
    if (!session || !roomId) return undefined;
    return session.subscribe((evt) => {
      if (evt.type === 'sync' && evt.roomIds.includes(roomId)) {
        refresh();
      }
    });
  }, [session, roomId, refresh]);

  return { pinnedEventIds, loading, refresh, setPinnedEventIds };
}
