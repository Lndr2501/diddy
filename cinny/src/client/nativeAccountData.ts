/**
 * Pure TypeScript layer for global and per-room Matrix account data, push rules,
 * room notification modes, Diddy account-data settings (`app.diddy.*`) and
 * encryption/recovery status on the native desktop session (Rust sidecar).
 */
import type { IPushRules } from 'matrix-js-sdk';
import type { MatrixBackendEvent } from './matrixBackendContract';
import type { SessionIdentity } from './matrixSession';
import { asNativeError } from './nativeBackendError';
import type { BackendBootstrapResult, BackendEncryptionState, BackendPasswordAuth, BackendRoomNotificationMode } from './rustBackend';
import {
  SAVED_MESSAGES_TYPE,
  SaveResult,
  SavedMessagesState,
  mergeSavedMessages,
  parseSavedMessages,
  savedNeedsRewrite,
  toSavedMessagesContent,
} from '../app/utils/savedMessages';
import {
  SETTINGS_EVENT,
  SharedSettings,
  Stamps,
  Values,
  mergeSettings,
  parseSharedSettings,
} from '../app/plugins/diddy/settingsSync';
import {
  SOUNDBOARD_SYNC_TYPE,
  SoundboardSyncState,
  mergeSoundboardSync,
  parseSoundboardSync,
  sameSoundboardSync,
  soundboardSyncNeedsRewrite,
  toSoundboardSyncContent,
} from '../app/utils/soundboardSync';

export type NativeAccountSession = {
  identity(): SessionIdentity | undefined;
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  encryptionState(): Promise<BackendEncryptionState>;
  recover(key: string): Promise<void>;
  enableRecovery(passphrase?: string): Promise<string>;
  bootstrapCrossSigning(auth?: BackendPasswordAuth): Promise<BackendBootstrapResult>;
  logout(localOnly?: boolean): Promise<void>;
};

export const IGNORED_USERS_EVENT = 'm.ignored_user_list';

/** Known account-data keys shown in Developer Tools on the native backend. */
export const KNOWN_NATIVE_ACCOUNT_DATA_KEYS: readonly string[] = Object.freeze([
  SAVED_MESSAGES_TYPE,
  SETTINGS_EVENT,
  SOUNDBOARD_SYNC_TYPE,
  IGNORED_USERS_EVENT,
  'm.direct',
  'm.push_rules',
]);

/** Clear user-facing notes for actions that do not yet have sidecar commands on this base. */
export const NATIVE_UNSUPPORTED_NOTES = Object.freeze({
  kickBan: 'Kick, ban and unban are not yet supported on the native backend.',
  profileEdit:
    'Editing display name and profile picture is not yet supported on the native backend.',
  globalPushRulesEdit:
    'Editing global push rules is not yet supported on the native backend. Per-room notification modes can be changed in Room Settings.',
  contactInfo: 'Contact information (3PIDs) is not yet supported on the native backend.',
  otherDevices: 'Listing or managing other devices is not yet supported on the native backend.',
  localKeyBackup:
    'Exporting or importing local Megolm key files is not yet supported on the native backend.',
  roomAvatarUpload: 'Room avatar upload is not available on this native backend.',
});

type AccountDataListener = () => void;

const storeKey = (eventType: string, roomId?: string): string =>
  roomId ? `${roomId}\u0000${eventType}` : eventType;

/**
 * Lightweight per-session change bus for account data and push rules so writes
 * immediately notify all mounted hooks without waiting for the next sync round-trip.
 */
class NativeAccountNotifier {
  private readonly accountDataListeners = new Map<string, Set<AccountDataListener>>();

  private readonly pushRulesListeners = new Set<AccountDataListener>();

  subscribeAccountData(
    eventType: string,
    roomId: string | undefined,
    listener: AccountDataListener
  ): () => void {
    const key = storeKey(eventType, roomId);
    let set = this.accountDataListeners.get(key);
    if (!set) {
      set = new Set();
      this.accountDataListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.accountDataListeners.delete(key);
    };
  }

  emitAccountData(eventType: string, roomId?: string): void {
    const set = this.accountDataListeners.get(storeKey(eventType, roomId));
    set?.forEach((listener) => {
      try {
        listener();
      } catch {
        // Ignore failing listener so others still refresh.
      }
    });
  }

  subscribePushRules(listener: AccountDataListener): () => void {
    this.pushRulesListeners.add(listener);
    return () => {
      this.pushRulesListeners.delete(listener);
    };
  }

  emitPushRules(): void {
    this.pushRulesListeners.forEach((listener) => {
      try {
        listener();
      } catch {
        // Ignore failing listener.
      }
    });
  }
}

const notifiers = new WeakMap<object, NativeAccountNotifier>();

export const getNativeAccountNotifier = (session: object): NativeAccountNotifier => {
  let notifier = notifiers.get(session);
  if (!notifier) {
    notifier = new NativeAccountNotifier();
    notifiers.set(session, notifier);
  }
  return notifier;
};

/** Reads global or per-room account data via `backend_get_account_data`. Returns null when absent. */
export const getNativeAccountData = async <
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  session: Pick<NativeAccountSession, 'call'>,
  eventType: string,
  roomId?: string
): Promise<T | null> => {
  try {
    return await session.call<T | null>(
      'backend_get_account_data',
      roomId ? { eventType, roomId } : { eventType }
    );
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Writes global or per-room account data via `backend_set_account_data` and notifies listeners. */
export const setNativeAccountData = async (
  session: Pick<NativeAccountSession, 'call'>,
  eventType: string,
  content: Record<string, unknown>,
  roomId?: string
): Promise<void> => {
  try {
    await session.call<void>(
      'backend_set_account_data',
      roomId ? { eventType, content, roomId } : { eventType, content }
    );
    getNativeAccountNotifier(session).emitAccountData(eventType, roomId);
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Reads all Matrix push rules from the sidecar (`backend_push_rules`). */
export const fetchNativePushRules = async (
  session: Pick<NativeAccountSession, 'call'>
): Promise<IPushRules> => {
  try {
    return await session.call<IPushRules>('backend_push_rules');
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Updates a room's notification mode (`all` | `mentions` | `mute` | `default`) and notifies listeners. */
export const setNativeRoomNotificationMode = async (
  session: Pick<NativeAccountSession, 'call'>,
  roomId: string,
  mode: BackendRoomNotificationMode
): Promise<void> => {
  try {
    await session.call<void>('backend_set_room_notification_mode', { roomId, mode });
    getNativeAccountNotifier(session).emitPushRules();
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Converts Cinny's RoomNotificationMode string to the sidecar's mode enum. */
export const toBackendRoomNotificationMode = (
  mode: 'Unset' | 'Mute' | 'SpecialMessages' | 'AllMessages'
): BackendRoomNotificationMode => {
  switch (mode) {
    case 'AllMessages':
      return 'all';
    case 'SpecialMessages':
      return 'mentions';
    case 'Mute':
      return 'mute';
    default:
      return 'default';
  }
};

/** Reads ignored user IDs from `m.ignored_user_list`. */
export const fetchNativeIgnoredUsers = async (
  session: Pick<NativeAccountSession, 'call'>
): Promise<string[]> => {
  const content = await getNativeAccountData<{ ignored_users?: Record<string, unknown> }>(
    session,
    IGNORED_USERS_EVENT
  );
  const record = content?.ignored_users;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  return Object.keys(record);
};

/** Replaces `m.ignored_user_list` with the given user IDs. */
export const setNativeIgnoredUsers = async (
  session: Pick<NativeAccountSession, 'call'>,
  userIds: readonly string[]
): Promise<void> => {
  const ignoredUsers: Record<string, Record<string, never>> = {};
  userIds.forEach((userId) => {
    const trimmed = userId.trim();
    if (trimmed) ignoredUsers[trimmed] = {};
  });
  await setNativeAccountData(session, IGNORED_USERS_EVENT, {
    ignored_users: ignoredUsers,
  });
};

// Serialized per-session queues so rapid saved-messages / soundboard writes do not race.
const savedQueues = new WeakMap<object, Promise<unknown>>();
const soundboardQueues = new WeakMap<object, Promise<unknown>>();

const enqueue = <T>(
  map: WeakMap<object, Promise<unknown>>,
  key: object,
  task: () => Promise<T>
): Promise<T> => {
  const previous = map.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  map.set(
    key,
    next.catch(() => undefined)
  );
  return next;
};

/**
 * Reads `app.diddy.saved_messages`, applies `change`, writes back and reconciles
 * once against a concurrent writer on another device.
 */
export const updateNativeSavedMessages = (
  session: Pick<NativeAccountSession, 'call'>,
  change: (
    state: SavedMessagesState,
    now: number
  ) => { state: SavedMessagesState; result: SaveResult },
  nowFn: () => number = Date.now
): Promise<SaveResult> =>
  enqueue(savedQueues, session, async () => {
    const remote = await getNativeAccountData(session, SAVED_MESSAGES_TYPE);
    const base = parseSavedMessages(remote, nowFn());
    const { state, result } = change(base, nowFn());
    if (result === 'full' || state === base) return result;
    await setNativeAccountData(session, SAVED_MESSAGES_TYPE, toSavedMessagesContent(state));
    const after = await getNativeAccountData(session, SAVED_MESSAGES_TYPE);
    if (savedNeedsRewrite(after, state, nowFn())) {
      const merged = mergeSavedMessages(after, state, nowFn());
      await setNativeAccountData(session, SAVED_MESSAGES_TYPE, toSavedMessagesContent(merged));
    }
    return result;
  });

/**
 * Merges local Diddy settings with `app.diddy.settings` on the native backend
 * and writes back if this device holds newer values.
 */
export const syncNativeDiddySettings = async (
  session: Pick<NativeAccountSession, 'call'>,
  local: Values,
  localAt: Stamps
): Promise<{ apply: Values; at: Stamps; wrote?: SharedSettings }> => {
  const remoteRaw = await getNativeAccountData(session, SETTINGS_EVENT);
  const remote = parseSharedSettings(remoteRaw);
  const { apply, at, write } = mergeSettings(local, localAt, remote);
  if (write) {
    await setNativeAccountData(session, SETTINGS_EVENT, write);
  }
  return { apply, at, wrote: write };
};

/**
 * Reads `app.diddy.soundboard`, applies `change`, writes back and reconciles once.
 */
export const updateNativeSoundboardSync = (
  session: Pick<NativeAccountSession, 'call'>,
  change: (state: SoundboardSyncState, now: number) => SoundboardSyncState,
  nowFn: () => number = Date.now
): Promise<void> =>
  enqueue(soundboardQueues, session, async () => {
    const remote = await getNativeAccountData(session, SOUNDBOARD_SYNC_TYPE);
    const base = parseSoundboardSync(remote, nowFn());
    const next = change(base, nowFn());
    if (sameSoundboardSync(next, base)) return;
    await setNativeAccountData(session, SOUNDBOARD_SYNC_TYPE, toSoundboardSyncContent(next));
    const after = await getNativeAccountData(session, SOUNDBOARD_SYNC_TYPE);
    if (soundboardSyncNeedsRewrite(after, next, nowFn())) {
      const merged = mergeSoundboardSync(after, next, nowFn());
      await setNativeAccountData(session, SOUNDBOARD_SYNC_TYPE, toSoundboardSyncContent(merged));
    }
  });
