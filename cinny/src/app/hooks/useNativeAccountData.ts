import { useCallback, useEffect, useState } from 'react';
import type { IPushRules } from 'matrix-js-sdk';
import type { NativeSession } from '../../client/nativeSession';
import type { BackendEncryptionState } from '../../client/rustBackend';
import {
  fetchNativePushRules,
  getNativeAccountData,
  getNativeAccountNotifier,
} from '../../client/nativeAccountData';

export type NativeLoadState<T> = {
  data: T | undefined;
  loading: boolean;
  error: unknown;
  refresh: () => void;
};

/**
 * Reads a global or per-room account-data event from the native sidecar and
 * refreshes whenever a local write occurs or a sync delta arrives.
 */
export function useNativeAccountDataValue<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  session: NativeSession | undefined,
  eventType: string,
  roomId?: string
): NativeLoadState<T | null> {
  const [data, setData] = useState<T | null | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(!!session);
  const [error, setError] = useState<unknown>(undefined);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision((r) => r + 1);
  }, []);

  useEffect(() => {
    if (!session) {
      setData(undefined);
      setLoading(false);
      setError(undefined);
      return undefined;
    }
    let active = true;
    setLoading(true);
    getNativeAccountData<T>(session, eventType, roomId)
      .then((value) => {
        if (!active) return;
        setData(value);
        setError(undefined);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session, eventType, roomId, revision]);

  useEffect(() => {
    if (!session) return undefined;
    const notifier = getNativeAccountNotifier(session);
    const unsubLocal = notifier.subscribeAccountData(eventType, roomId, refresh);
    const unsubSync = session.subscribe((evt) => {
      if (evt.type === 'sync') {
        if (!roomId || evt.roomIds.includes(roomId)) refresh();
      } else if (evt.type === 'stopped') {
        setData(undefined);
      }
    });
    return () => {
      unsubLocal();
      unsubSync();
    };
  }, [session, eventType, roomId, refresh]);

  return { data, loading, error, refresh };
}

/** Reads Matrix push rules from the native sidecar (`backend_push_rules`). */
export function useNativePushRules(session: NativeSession | undefined): NativeLoadState<IPushRules> {
  const [data, setData] = useState<IPushRules | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(!!session);
  const [error, setError] = useState<unknown>(undefined);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision((r) => r + 1);
  }, []);

  useEffect(() => {
    if (!session) {
      setData(undefined);
      setLoading(false);
      setError(undefined);
      return undefined;
    }
    let active = true;
    setLoading(true);
    fetchNativePushRules(session)
      .then((rules) => {
        if (!active) return;
        setData(rules);
        setError(undefined);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session, revision]);

  useEffect(() => {
    if (!session) return undefined;
    const notifier = getNativeAccountNotifier(session);
    const unsubLocal = notifier.subscribePushRules(refresh);
    const unsubSync = session.subscribe((evt) => {
      if (evt.type === 'sync') refresh();
      else if (evt.type === 'stopped') setData(undefined);
    });
    return () => {
      unsubLocal();
      unsubSync();
    };
  }, [session, refresh]);

  return { data, loading, error, refresh };
}

/** Reads encryption, cross-signing, backup and recovery state from the native sidecar. */
export function useNativeEncryptionState(
  session: NativeSession | undefined
): NativeLoadState<BackendEncryptionState> {
  const [data, setData] = useState<BackendEncryptionState | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(!!session);
  const [error, setError] = useState<unknown>(undefined);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision((r) => r + 1);
  }, []);

  useEffect(() => {
    if (!session) {
      setData(undefined);
      setLoading(false);
      setError(undefined);
      return undefined;
    }
    let active = true;
    setLoading(true);
    session
      .encryptionState()
      .then((state) => {
        if (!active) return;
        setData(state);
        setError(undefined);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session, revision]);

  useEffect(() => {
    if (!session) return undefined;
    let lastSyncRefresh = Date.now();
    return session.subscribe((evt) => {
      if (evt.type === 'recovery_unlocked' || evt.type === 'recovery_enabled') refresh();
      else if (evt.type === 'stopped') setData(undefined);
      else if (
        (evt.type === 'room_keys' || evt.type === 'sync') &&
        Date.now() - lastSyncRefresh >= 15_000
      ) {
        // Checking encryption state queries the server. Batch sync-driven refreshes now that
        // the login security banner stays mounted while chat is open.
        lastSyncRefresh = Date.now();
        refresh();
      }
    });
  }, [session, refresh]);

  return { data, loading, error, refresh };
}
