/**
 * Which Matrix backend the desktop app boots (issue #317, #302): the opt-in
 * "Rust backend (experimental)" setting, the stored native identity and the
 * decision what the start screen does. Pure functions over an injected
 * `Storage`, so the choice is unit-tested in plain Node
 * (cinny/tests/nativeBoot.test.cjs). The component side is
 * `app/pages/client/native/`.
 *
 * - The setting is a plain `localStorage` flag read once, before React renders
 *   the router: it takes effect on the next start (a window reload is enough).
 *   Default off; the JS client then starts exactly as before.
 * - The flag counts only where the sidecar exists (`hasBackend()`); anywhere
 *   else the JS client boots, whatever the stored flag says.
 * - The native session is restored from the identity stored here
 *   (`backend_restore` needs homeserver and full user id); without one the
 *   start screen logs in (`login_new_device`, nativeMigration.ts) or asks.
 */
import { planNativeMigration } from './nativeMigration';
import type { MigrationPlan, JsStoredSession } from './nativeMigration';

export const NATIVE_OPT_IN_KEY = 'diddy_rust_backend';
export const NATIVE_IDENTITY_KEY = 'diddy_rust_backend_identity';

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type NativeIdentity = { homeserver: string; userId: string; reauth?: true };

/** The stored setting; any failure to read it means "off". */
export const readNativeOptIn = (storage: StorageLike | undefined): boolean => {
  try {
    return storage?.getItem(NATIVE_OPT_IN_KEY) === '1';
  } catch {
    return false;
  }
};

export const writeNativeOptIn = (storage: StorageLike | undefined, on: boolean): void => {
  try {
    if (on) storage?.setItem(NATIVE_OPT_IN_KEY, '1');
    else storage?.removeItem(NATIVE_OPT_IN_KEY);
  } catch {
    // Storage full or blocked: the setting simply stays as it was.
  }
};

export type BackendChoice = {
  kind: 'js' | 'rust';
  /** Why: `default` (setting off), `opt_in` (setting on) or `no_sidecar` (on, but no sidecar here). */
  reason: 'default' | 'opt_in' | 'no_sidecar';
};

/** What boots: the native session only when the user opted in and the sidecar exists. */
export const chooseBackend = (input: { optIn: boolean; sidecar: boolean }): BackendChoice => {
  if (!input.optIn) return { kind: 'js', reason: 'default' };
  if (!input.sidecar) return { kind: 'js', reason: 'no_sidecar' };
  return { kind: 'rust', reason: 'opt_in' };
};

export const readNativeIdentity = (
  storage: StorageLike | undefined
): NativeIdentity | undefined => {
  try {
    const raw = storage?.getItem(NATIVE_IDENTITY_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<NativeIdentity> | null;
    if (
      parsed &&
      typeof parsed.homeserver === 'string' &&
      typeof parsed.userId === 'string' &&
      parsed.homeserver &&
      parsed.userId
    ) {
      return {
        homeserver: parsed.homeserver,
        userId: parsed.userId,
        ...(parsed.reauth === true ? { reauth: true } : {}),
      };
    }
  } catch {
    // A damaged entry counts as none: the start screen logs in again.
  }
  return undefined;
};

export const writeNativeIdentity = (
  storage: StorageLike | undefined,
  identity: NativeIdentity
): void => {
  try {
    storage?.setItem(
      NATIVE_IDENTITY_KEY,
      JSON.stringify({
        homeserver: identity.homeserver,
        userId: identity.userId,
        ...(identity.reauth === true ? { reauth: true } : {}),
      })
    );
  } catch {
    // Without it the next start logs in again; nothing else depends on it.
  }
};

export const clearNativeIdentity = (storage: StorageLike | undefined): void => {
  try {
    storage?.removeItem(NATIVE_IDENTITY_KEY);
  } catch {
    // Nothing to clear.
  }
};

/** What the start screen of the native session shows after the probe. */
export type NativeBootStep =
  /** The sidecar is not usable here: explain, offer the way back. */
  | { screen: 'unavailable'; reason?: string }
  /** A native session is stored: restore it. */
  | { screen: 'restore'; homeserver: string; userId: string }
  | { screen: 'reauthenticate'; homeserver: string; userId: string }
  /**
   * Ask for the password. `homeserver` and `userId` prefill the form (the JS
   * account, when there is one: the native session is a new device next to it
   * and the JS data stays untouched, `keepJs`).
   */
  | { screen: 'login'; homeserver?: string; userId?: string; keepJs: boolean };

export type NativeBootInput = {
  /** What `NativeSession.probe()` found. */
  available: boolean;
  reason?: string;
  stored?: NativeIdentity;
  js?: JsStoredSession;
};

export const planNativeBoot = (input: NativeBootInput): NativeBootStep => {
  if (!input.available) return { screen: 'unavailable', reason: input.reason };
  if (input.stored?.reauth) {
    return { screen: 'reauthenticate', homeserver: input.stored.homeserver, userId: input.stored.userId };
  }
  const plan: MigrationPlan = planNativeMigration({
    nativeAvailable: true,
    // A native identity the user logged in with wins over the JS account: the stored one is the
    // device this app run uses, whichever account it is.
    js: input.stored ? undefined : input.js,
    native: input.stored,
  });
  if (plan.action === 'restore_native') {
    return { screen: 'restore', homeserver: plan.homeserver, userId: plan.userId };
  }
  if (plan.action === 'login_new_device') {
    return { screen: 'login', homeserver: plan.homeserver, userId: plan.userId, keepJs: true };
  }
  // Neither a native nor a JS session: a blank form.
  return { screen: 'login', keepJs: false };
};
