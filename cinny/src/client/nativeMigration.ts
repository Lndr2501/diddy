/**
 * The move of an installed desktop session to the native backend (issue
 * #296), as pure decisions the UI follows (cinny/tests/nativeMigration.test.cjs).
 *
 * The JS client keeps its Matrix device and Olm/Megolm keys in the web view's
 * IndexedDB; the native backend keeps its own device in an encrypted SQLite
 * store. A device's key pool must never be written by two SDK clients, and
 * the IndexedDB crypto store cannot be handed to matrix-rust-sdk safely, so
 * the JS device is never taken over: the native session is a **new device**
 * that gets the history through the existing backup/recovery flow (or a
 * verification). Until that new device reads its history, the JS session and
 * its data stay untouched, which is the way back.
 */
import { canonicalSessionKey } from './matrixBackendContract';
import type { BackendEncryptionState } from './rustBackend';

/** A session the JS client has stored (`sessions.ts`). */
export type JsStoredSession = { userId: string; baseUrl: string };
/** A native session the sidecar can restore for this account. */
export type NativeStoredSession = { userId: string; homeserver: string };

export type MigrationPlan =
  /** Keep the JS client: no native backend here, or the user stays on JS. */
  | { action: 'stay_js'; reason: 'native_unavailable' | 'no_session' | 'rolled_back' }
  /** A native session of this account exists: restore it (same native device). */
  | { action: 'restore_native'; homeserver: string; userId: string }
  /**
   * Log in natively as a new device next to the JS one; `keepJs` stays true
   * until `recoveryStep` says the history is readable.
   */
  | { action: 'login_new_device'; homeserver: string; userId: string; keepJs: true };

export type MigrationInput = {
  nativeAvailable: boolean;
  js?: JsStoredSession;
  native?: NativeStoredSession;
  /** The user went back to the JS client for this account. */
  rolledBack?: boolean;
};

const sameAccount = (js: JsStoredSession, native: NativeStoredSession): boolean => {
  try {
    return (
      canonicalSessionKey(js.baseUrl, js.userId) ===
      canonicalSessionKey(native.homeserver, native.userId)
    );
  } catch {
    return false;
  }
};

/** What to do with this account on this device at start. */
export const planNativeMigration = (input: MigrationInput): MigrationPlan => {
  if (!input.nativeAvailable) return { action: 'stay_js', reason: 'native_unavailable' };
  if (input.rolledBack) return { action: 'stay_js', reason: 'rolled_back' };
  const { js, native } = input;
  if (native && (!js || sameAccount(js, native))) {
    return { action: 'restore_native', homeserver: native.homeserver, userId: native.userId };
  }
  if (js) {
    return { action: 'login_new_device', homeserver: js.baseUrl, userId: js.userId, keepJs: true };
  }
  return { action: 'stay_js', reason: 'no_session' };
};

export type RecoveryStep =
  /** Keys are in place: history readable, the JS data may be cleaned up. */
  | 'done'
  /** Secret storage is unlocked but the server has no room key backup. */
  | 'unlocked_without_backup'
  /** A backup exists: ask for the recovery key or passphrase (`backend_recover`). */
  | 'enter_recovery_key'
  /** No secret storage or key backup: offer to set up recovery. */
  | 'verify_or_set_up'
  /** The SDK has not settled yet (or the server was unreachable): ask again shortly. */
  | 'wait';

/** The next step of the new native device towards a readable history. */
export const recoveryStep = (state: BackendEncryptionState): RecoveryStep => {
  const backupUnlocked = state.backup === 'enabled' || state.backup === 'downloading';
  if (backupUnlocked && (state.recovery === 'enabled' || state.recovery === 'incomplete')) {
    return 'done';
  }
  if (state.recovery === 'enabled') {
    if (state.backupOnServer === false) return 'unlocked_without_backup';
  }
  if (state.recovery === 'disabled' && (state.backupOnServer === false || backupUnlocked)) {
    return 'verify_or_set_up';
  }
  if (
    state.recovery === 'incomplete' ||
    (state.backupOnServer === true && state.recovery !== 'enabled')
  ) {
    return 'enter_recovery_key';
  }
  return 'wait';
};

/**
 * Whether the JS client's data of this account may be removed: only once the
 * native device reads its history; never while a rollback must stay possible.
 */
export const canRemoveJsData = (plan: MigrationPlan, step: RecoveryStep | undefined): boolean =>
  plan.action !== 'stay_js' && step === 'done';
