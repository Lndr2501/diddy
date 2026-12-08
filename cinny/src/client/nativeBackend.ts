/**
 * The desktop app's runtime view of the opt-in native backend (issue #317):
 * which backend this window booted with and the one `NativeSession` it shares.
 * The pure rules are in nativeBoot.ts; this file only reads the real
 * `localStorage` and the shell bridge.
 */
import { canInvoke, invoke, isElectronShell } from '../app/plugins/tauri';
import { hasBackend } from './rustBackend';
import { NativeSession } from './nativeSession';
import { asNativeError } from './nativeBackendError';
import {
  BackendChoice,
  chooseBackend,
  readNativeOptIn,
  writeNativeOptIn,
  clearNativeIdentity,
} from './nativeBoot';

const storage = (): Storage | undefined => {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
};

let booted: BackendChoice | undefined;

/**
 * What this window runs on. Decided once, at first use (the router build), so
 * flipping the setting later changes nothing until the next start.
 */
export const bootBackend = (): BackendChoice => {
  if (!booted) {
    booted = chooseBackend({ optIn: readNativeOptIn(storage()), sidecar: hasBackend() });
  }
  return booted;
};

export const isNativeBackend = (): boolean => bootBackend().kind === 'rust';

/** The stored setting (what the next start will use). */
export const getNativeOptIn = (): boolean => readNativeOptIn(storage());

export const setNativeOptIn = (on: boolean): void => writeNativeOptIn(storage(), on);

/** Reloads the window: the router is built again and boots the stored choice. */
export const restartApp = async (): Promise<void> => {
  if (isNativeBackend() && !getNativeOptIn()) {
    await getNativeSession().stop();
    if (isElectronShell()) {
      await invoke('native_session_deactivate').catch((err) => {
        if (asNativeError(err).code !== 'main_window_only') throw err;
      });
    }
  }
  window.location.reload();
};

/** One click back: setting off, then restart. The stored native session stays for a later try. */
export const leaveNativeBackend = (): Promise<void> => {
  setNativeOptIn(false);
  return restartApp();
};

let nativeSession: NativeSession | undefined;

/** The window's one native session (created on first use, only used when the backend is native). */
export const getNativeSession = (): NativeSession => {
  if (!nativeSession) nativeSession = new NativeSession({ invoke, canInvoke });
  return nativeSession;
};

export const forgetNativeIdentity = (): void => clearNativeIdentity(storage());
