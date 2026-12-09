/**
 * The session contract the desktop UI talks to (issue #295), with one
 * implementation per backend: `createJsSession` wraps today's matrix-js-sdk
 * client, `NativeSession` (nativeSession.ts) the Rust sidecar. Both report the
 * same `MatrixBackendEvent`s (matrixBackendContract.ts), so the UI can follow
 * session state without knowing which backend runs.
 *
 * The JS adapter only reads a structural slice of `MatrixClient` and the
 * string values of its `SyncState`, so this file has no runtime dependency on
 * matrix-js-sdk and is unit-tested in plain Node (cinny/tests/matrixSession.test.cjs).
 * Feature calls (rooms, timeline, media, calls) stay on `useMatrixClient` until
 * the issues after #295 move them behind this contract.
 */
import type {
  BackendCapabilities,
  BackendKind,
  BackendSessionState,
  MatrixBackendEvent,
} from './matrixBackendContract';

export type SessionIdentity = {
  userId: string;
  deviceId: string;
  homeserver: string;
};

export interface DesktopMatrixSession {
  readonly kind: BackendKind;
  readonly capabilities: BackendCapabilities;
  getState(): BackendSessionState;
  identity(): SessionIdentity | undefined;
  /** Session state changes, sync deltas, errors and the end of the session. */
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
  /** Ends this window's use of the session; the stored session stays for the next start. */
  stop(): Promise<void>;
}

/** What the JS adapter reads from a `MatrixClient` (`jsClientLike` in initMatrix.ts builds it). */
export type JsClientLike = {
  getUserId(): string | null;
  getDeviceId(): string | null;
  getHomeserverUrl(): string;
  getSyncState(): string | null;
  /** Listens to `ClientEvent.Sync`; returns the unsubscribe function. */
  onSync(listener: (state: string) => void): () => void;
  stopClient(): void;
};

/** Everything the JS client does today, so nothing is hidden on the JS path. */
export const JS_CAPABILITIES: Readonly<BackendCapabilities> = Object.freeze({
  kind: 'js',
  login: true,
  restore: true,
  sync: true,
  rooms: true,
  messages: true,
  media: true,
  calls: true,
  sso: true,
  recovery: true,
  verification: true,
  history: true,
});

/** Maps a matrix-js-sdk `SyncState` value to the contract's session state. */
export const jsSyncStateToSession = (state: string | null): BackendSessionState => {
  switch (state) {
    case 'PREPARED':
    case 'SYNCING':
    case 'CATCHUP':
      return 'syncing';
    case 'ERROR':
    case 'RECONNECTING':
      return 'error';
    case 'STOPPED':
      return 'stopped';
    default:
      return 'starting';
  }
};

export const createJsSession = (mx: JsClientLike): DesktopMatrixSession => {
  const listeners = new Set<(event: MatrixBackendEvent) => void>();
  let state = jsSyncStateToSession(mx.getSyncState());
  const emit = (event: MatrixBackendEvent) => {
    listeners.forEach((listener) => {
      try {
        listener(event);
      } catch {
        // One failing listener must not keep the others from the event.
      }
    });
  };
  const onSync = (syncState: string) => {
    const next = jsSyncStateToSession(syncState);
    if (next !== state) {
      state = next;
      emit({ type: 'state', state });
    }
    if (syncState === 'ERROR' || syncState === 'RECONNECTING') {
      emit({
        type: 'error',
        error: { code: 'network', message: `sync ${syncState.toLowerCase()}`, retryable: true },
      });
    } else if (syncState === 'SYNCING' || syncState === 'PREPARED') {
      // matrix-js-sdk does not say which rooms changed; its own room events carry that.
      emit({ type: 'sync', roomIds: [] });
    } else if (syncState === 'STOPPED') {
      emit({ type: 'stopped' });
    }
  };
  let detachSync: (() => void) | undefined;
  const attach = () => {
    if (!detachSync) detachSync = mx.onSync(onSync);
  };
  const detach = () => {
    detachSync?.();
    detachSync = undefined;
  };
  return {
    kind: 'js',
    capabilities: JS_CAPABILITIES,
    getState: () => state,
    identity: () => {
      const userId = mx.getUserId();
      const deviceId = mx.getDeviceId();
      if (!userId || !deviceId) return undefined;
      return { userId, deviceId, homeserver: mx.getHomeserverUrl() };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      attach();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detach();
      };
    },
    stop: async () => {
      detach();
      mx.stopClient();
      if (state !== 'stopped') {
        state = 'stopped';
        emit({ type: 'state', state });
      }
    },
  };
};
