/**
 * Typed bridge to the Rust backend (matrix-rust-sdk, `src-tauri/src/backend.rs`).
 *
 * Stage 1 of the backend migration (docs/rust-backend.md): the commands and
 * the sync-delta wait exist and form the integration test bed. The UI facade
 * that replaces matrix-js-sdk sits on top of this once stage 2 starts.
 *
 * Everything goes through `invoke` — the same bridge the Electron shell
 * emulates (electron/preload.cjs) — so the contract is identical on both
 * shells and no Tauri event plugin is involved. Tauri runs the backend
 * in-process. Electron starts the packaged sidecar on the first command.
 */
import type { ICreateRoomOpts, IPushRules } from 'matrix-js-sdk';
import { canInvoke, invoke } from '../app/plugins/tauri';
import type {
  BackendPresenceState,
  BackendPresenceUpdate,
  BackendReceiptType,
  BackendSyncDelta,
} from './backendSyncLoop';
import { runBackendSyncLoop } from './backendSyncLoop';
import { asNativeError } from './nativeBackendError';

export type {
  BackendPresenceState,
  BackendPresenceUpdate,
  BackendReceiptType,
  BackendRoomEphemeral,
  BackendSyncDelta,
  BackendVerificationFlow,
  BackendVerificationPhase,
} from './backendSyncLoop';

export type BackendSession = {
  userId: string;
  deviceId: string;
  homeserver: string;
  /**
   * Session number (sidecar only): passed back as `session`, it binds later commands to this
   * session (nativeSession.ts). Absent on the Tauri shell.
   */
  session?: number;
};

export type BackendRoom = {
  roomId: string;
  name: string | null;
  topic: string | null;
  encrypted: boolean;
  // Room list fields of the sidecar (#297); absent on the Tauri shell.
  displayName?: string | null;
  avatarUrl?: string | null;
  canonicalAlias?: string | null;
  isDirect?: boolean;
  isSpace?: boolean;
  joinedMembers?: number;
  notifications?: number;
  highlights?: number;
};

/** A pending invite (sidecar only, #297). */
export type BackendInvite = {
  roomId: string;
  displayName: string | null;
  avatarUrl: string | null;
  isDirect: boolean;
  inviter: string | null;
};

/** `m.relates_to` of a message: edit, reaction (with `key`), thread or reply. */
export type BackendRelation = {
  relType: string | null;
  eventId: string | null;
  key: string | null;
  inReplyTo: string | null;
  /** On a thread message: the `m.in_reply_to` is only a fallback, not a real reply. */
  isFallingBack?: boolean;
};

/** The server's reply count of a thread root (`unsigned.m.relations.m.thread`). */
export type BackendThreadSummary = {
  count: number;
  participated: boolean;
  latestSender?: string;
  latestTs?: number;
};

export type BackendMessage = {
  eventId: string;
  sender: string;
  eventType: string;
  msgtype: string | null;
  body: string | null;
  timestampMs: number | null;
  utd: boolean;
  // Since #297 (sidecar): rich text, relation, redaction, state key and our transaction id.
  formattedBody?: string;
  relation?: BackendRelation;
  redacted?: boolean;
  stateKey?: string;
  txnId?: string;
  /** An attachment's `url` or encrypted `file`, `info` and `filename` (#298). */
  media?: Record<string, unknown>;
  /** On a thread root: the reply count and last reply. */
  thread?: BackendThreadSummary;
  /** Authoritative replacement content of an edit. */
  newContent?: Record<string, unknown>;
  /** Target of an m.room.redaction event. */
  redacts?: string;
};

/** One history page: oldest first, and the token for the page before it (`null` at the start). */
export type BackendHistoryPage = {
  messages: BackendMessage[];
  prevBatch: string | null;
};

export const backendLogin = (
  homeserver: string,
  user: string,
  password: string,
  deviceName: string
): Promise<BackendSession> => invoke('backend_login', { homeserver, user, password, deviceName });

/**
 * Restores the session saved by an earlier `backendLogin` (app start).
 * `user` must be the **full canonical user id** (`@local:server`) of that
 * session — a bare localpart is rejected, because the backend keys its store
 * directories (and Keychain entries) by the full id and cannot resolve an
 * unambiguous one from a localpart alone. The backend verifies that the saved
 * `session.json` names exactly this user id and homeserver before it touches
 * anything, and rejects on a mismatch; one session lives per homeserver and
 * user. `backendLogin` resolves to the user id to store for this call.
 */
export const backendRestore = (homeserver: string, user: string): Promise<BackendSession> =>
  invoke('backend_restore', { homeserver, user });

export const backendWhoami = (): Promise<BackendSession> => invoke('backend_whoami');

/** What the running backend serves (contract version 2, sidecar only; Tauri rejects it). */
export type BackendInfo = {
  kind: 'rust';
  protocol: number;
  commands: string[];
  /** The running session's number (see `session` in `BackendSession`). */
  session: number;
  active: boolean;
};

export const backendInfo = (): Promise<BackendInfo> => invoke('backend_info');

export const backendRooms = (): Promise<BackendRoom[]> => invoke('backend_rooms');

/** Latest messages of a room, decrypted by the SDK (chronological: oldest first, newest last). */
export const backendRoomMessages = (roomId: string, limit?: number): Promise<BackendMessage[]> =>
  invoke('backend_room_messages', { roomId, limit });

/** Fetches and decrypts a single event by id; returns `null` when it does not exist. */
export const backendRoomEvent = (roomId: string, eventId: string): Promise<BackendMessage | null> =>
  invoke('backend_room_event', { roomId, eventId });

/**
 * Sends a plain-text message; resolves to the event id. With `txnId` a retry is the same send
 * for the server and never posts twice (sidecar; Tauri ignores it).
 */
export const backendSendMessage = (roomId: string, body: string, txnId?: string): Promise<string> =>
  invoke('backend_send_message', txnId ? { roomId, body, txnId } : { roomId, body });

/** One page of history before `from` (the newest page without it), sidecar only. */
export const backendRoomHistory = (
  roomId: string,
  from?: string | null,
  limit?: number
): Promise<BackendHistoryPage> => invoke('backend_room_history', { roomId, from, limit });

/** A page of a thread: the root (first page only), replies with their edits and reactions, oldest first. */
export type BackendThreadPage = {
  root?: BackendMessage;
  messages: BackendMessage[];
  prevBatch: string | null;
};

/** The replies of the thread under `rootId` (the newest page without `from`), sidecar only. */
export const backendRoomThread = (
  roomId: string,
  rootId: string,
  from?: string | null,
  limit?: number
): Promise<BackendThreadPage> => invoke('backend_room_thread', { roomId, rootId, from, limit });

export const backendInvites = (): Promise<BackendInvite[]> => invoke('backend_invites');

/** The media of an event: its `url`, or the encrypted `file` object (sidecar only, #298). */
export type BackendMediaSource = { url: string } | { file: Record<string, unknown> };
export type BackendThumbnail = { width: number; height: number; method?: 'scale' | 'crop' };
export type BackendTransfer = { handle: number; size: number };

export const backendMediaDownload = (
  source: BackendMediaSource,
  thumbnail?: BackendThumbnail
): Promise<BackendTransfer> => invoke('backend_media_download', { source, thumbnail });

export const backendMediaRead = (
  handle: number,
  offset: number,
  length: number
): Promise<{ data: string; eof: boolean }> =>
  invoke('backend_media_read', { handle, offset, length });

export const backendMediaClose = (handle: number): Promise<void> =>
  invoke('backend_media_close', { handle });

export const backendMediaUploadBegin = (mimetype: string, size: number): Promise<BackendTransfer> =>
  invoke('backend_media_upload_begin', { mimetype, size });

export const backendMediaUploadAppend = (
  handle: number,
  offset: number,
  data: string
): Promise<number> => invoke('backend_media_upload_append', { handle, offset, data });

export const backendMediaUploadFinish = (
  handle: number,
  encrypt: boolean
): Promise<BackendMediaSource> => invoke('backend_media_upload_finish', { handle, encrypt });

/** Current state events of a room (one state key, or all of the type). Sidecar only, #299. */
export const backendRoomState = (
  roomId: string,
  eventType: string,
  stateKey?: string
): Promise<Array<Record<string, unknown>>> =>
  invoke('backend_room_state', { roomId, eventType, stateKey });

export const backendSendState = (
  roomId: string,
  eventType: string,
  stateKey: string,
  content: Record<string, unknown>
): Promise<string> => invoke('backend_send_state', { roomId, eventType, stateKey, content });

export const backendRedact = (roomId: string, eventId: string, reason?: string): Promise<string> =>
  invoke('backend_redact', { roomId, eventId, reason });

/** user id → device id (or `*`) → content. Encrypted ones go through Olm; unreachable devices come back. */
export const backendSendToDevice = (
  eventType: string,
  encrypted: boolean,
  messages: Record<string, Record<string, Record<string, unknown>>>
): Promise<{ failures: Array<[string, string]> }> =>
  invoke('backend_send_to_device', { eventType, encrypted, messages });

export const backendOpenIdToken = (): Promise<{
  access_token: string;
  token_type: string;
  matrix_server_name: string;
  expires_in: number;
}> => invoke('backend_openid_token');

/** Sends a message-like event; `txnId` makes a retry the same send. */
export const backendSendEvent = (
  roomId: string,
  eventType: string,
  content: Record<string, unknown>,
  txnId?: string
): Promise<string> => invoke('backend_send_event', { roomId, eventType, content, txnId });

/** Joins by room id or alias; resolves to the canonical room id. */
export const backendJoin = (room: string): Promise<string> => invoke('backend_join', { room });

export const backendLeave = (roomId: string): Promise<void> => invoke('backend_leave', { roomId });

/** Logs out; `localOnly` removes the session from this computer without asking the server. */
export const backendLogout = (localOnly = false): Promise<void> =>
  invoke('backend_logout', localOnly ? { localOnly } : undefined);

/** How a server can be logged into, after `.well-known` discovery (sidecar only). */
export type BackendLoginFlows = {
  homeserver: string;
  flows: string[];
  identityProviders: Array<{ id: string; name: string }>;
};

export const backendLoginFlows = (homeserver: string): Promise<BackendLoginFlows> =>
  invoke('backend_login_flows', { homeserver });

/** Logs in with the one-time `m.login.token` a single sign-on flow returns (sidecar only). */
export const backendLoginToken = (
  homeserver: string,
  token: string,
  deviceName: string
): Promise<BackendSession> => invoke('backend_login_token', { homeserver, token, deviceName });

/** Encryption state for the recovery and verification views (sidecar only). */
export type BackendEncryptionState = {
  crossSigning: boolean;
  crossSigningComplete: boolean;
  backup:
    | 'unknown'
    | 'creating'
    | 'enabling'
    | 'resuming'
    | 'enabled'
    | 'downloading'
    | 'disabling';
  /** Whether the server holds a key backup; `null` when the server could not be asked. */
  backupOnServer: boolean | null;
  recovery: 'unknown' | 'enabled' | 'disabled' | 'incomplete';
  deviceVerified: boolean;
};

export const backendEncryptionState = (): Promise<BackendEncryptionState> =>
  invoke('backend_encryption_state');

/** Unlocks secret storage and the key backup with the recovery key or passphrase. */
export const backendRecover = (key: string): Promise<void> => invoke('backend_recover', { key });

/** Sets up secret storage and the key backup; resolves to the new recovery key. */
export const backendEnableRecovery = (passphrase?: string): Promise<{ recoveryKey: string }> =>
  invoke('backend_enable_recovery', passphrase ? { passphrase } : undefined);

/** Creates the cross-signing identity if the account has none; the server may want the password. */
export const backendBootstrapCrossSigning = (auth?: BackendPasswordAuth): Promise<BackendBootstrapResult> =>
  invoke('backend_bootstrap_cross_signing', auth ? { auth } : undefined);

/** One of the account's own devices (sidecar only). */
export type BackendDevice = {
  deviceId: string;
  displayName: string | null;
  /** Signed by the account's own cross-signing identity. */
  verified: boolean;
  lastSeenTs: number | null;
  lastSeenIp: string | null;
  /** The device this session runs on. */
  isCurrent: boolean;
};

export const backendDevices = (): Promise<BackendDevice[]> => invoke('backend_devices');

export const backendRenameDevice = (deviceId: string, displayName: string): Promise<void> =>
  invoke('backend_rename_device', { deviceId, displayName });

/** The server's user-interactive-auth challenge for deleting devices. */
export type BackendUiaInfo = {
  flows: Array<{ stages?: string[] }>;
  completed?: string[];
  params?: unknown;
  session?: string | null;
  /** Set when the previous attempt failed (e.g. `M_FORBIDDEN` for a wrong password). */
  errcode?: string;
  status?: number;
  error?: string;
};

export type BackendPasswordAuth = { password: string; session?: string };

export type BackendBootstrapResult = { bootstrapped: true } | { uia: BackendUiaInfo };

export type BackendDeleteDevicesResult =
  | { deleted: true }
  | { deleted: false; uia: BackendUiaInfo };

/**
 * Deletes devices. Call it without `auth` first: the answer is the server's
 * challenge (`deleted: false`, `uia` with the flows and `session`); call it
 * again with the password and that session. A wrong password answers a
 * challenge again. The current device cannot be deleted (log out instead).
 */
export const backendDeleteDevices = (
  deviceIds: string[],
  auth?: BackendPasswordAuth
): Promise<BackendDeleteDevicesResult> =>
  invoke('backend_delete_devices', auth ? { deviceIds, auth } : { deviceIds });

/**
 * Keeps one `backend_wait_sync` call in flight and hands every delta to the
 * handler; `idle` answers (the backend's 60 s "nothing to deliver" ceiling)
 * are ignored and the loop waits again. The loop ends on `stopped` (the
 * backend logged out, the session was replaced or the token died) or when the
 * backend rejects (not started); start it again after a new login. The loop
 * itself lives in `backendSyncLoop.ts` and is tested there. A no-op outside
 * the desktop shell.
 */
export const onBackendSync = (handler: (delta: BackendSyncDelta) => void): (() => void) => {
  if (!canInvoke()) return () => undefined;
  let active = true;
  void runBackendSyncLoop({
    wait: () => invoke<BackendSyncDelta>('backend_wait_sync'),
    onDelta: handler,
    isActive: () => active,
  });
  return () => {
    active = false;
  };
};

/**
 * True when the desktop invoke bridge is present. A development Electron
 * build also needs a locally built sidecar to answer backend commands.
 */
export const hasBackend = (): boolean => canInvoke();

const withNativeError = <T>(result: Promise<T>): Promise<T> =>
  result.catch((error: unknown) => {
    throw asNativeError(error);
  });

/** Global or per-room account data from the homeserver. Missing content returns null. */
export const backendGetAccountData = <T extends Record<string, unknown> = Record<string, unknown>>(
  eventType: string,
  roomId?: string
): Promise<T | null> => withNativeError(invoke('backend_get_account_data', { eventType, roomId }));

export const backendSetAccountData = (
  eventType: string,
  content: Record<string, unknown>,
  roomId?: string
): Promise<void> =>
  withNativeError(invoke('backend_set_account_data', { eventType, content, roomId }));

export const backendPushRules = (): Promise<IPushRules> =>
  withNativeError(invoke('backend_push_rules'));

export type BackendRoomNotificationMode = 'all' | 'mentions' | 'mute' | 'default';

export const backendSetRoomNotificationMode = (
  roomId: string,
  mode: BackendRoomNotificationMode
): Promise<void> => withNativeError(invoke('backend_set_room_notification_mode', { roomId, mode }));

/** Rule kinds of the account's global push rules (`PUT /pushrules/global/{kind}/{ruleId}`). */
export type BackendPushRuleKind = 'override' | 'underride' | 'sender' | 'room' | 'content';

/** A global push rule as the sidecar takes it; `enabled` switches the rule after it is written. */
export type BackendPushRule = {
  rule_id: string;
  enabled?: boolean;
  default?: boolean;
  pattern?: string;
  conditions?: unknown[];
  actions: unknown[];
};

/** Sets the actions of one rule (default rules the account has not stored yet included). */
export const backendSetPushRuleActions = (
  kind: BackendPushRuleKind,
  ruleId: string,
  actions: unknown[]
): Promise<void> =>
  withNativeError(invoke('backend_set_push_rule_actions', { kind, ruleId, actions }));

/** Creates or replaces a rule (a keyword is a `content` rule with a `pattern`). */
export const backendPutPushRule = (kind: BackendPushRuleKind, rule: BackendPushRule): Promise<void> =>
  withNativeError(invoke('backend_put_push_rule', { kind, rule }));

/** Removes a rule; one that is already gone counts as removed. */
export const backendDeletePushRule = (kind: BackendPushRuleKind, ruleId: string): Promise<void> =>
  withNativeError(invoke('backend_delete_push_rule', { kind, ruleId }));

/** Email addresses and phone numbers of the account (`GET /account/3pid`), times in ms. */
export const backendThreepids = (): Promise<{
  threepids: { medium: string; address: string; validatedAt?: number; addedAt?: number }[];
}> => withNativeError(invoke('backend_threepids'));

/** The account's pushers in the Matrix shape (`GET /pushers`). */
export const backendPushers = (): Promise<{ pushers: Record<string, unknown>[] }> =>
  withNativeError(invoke('backend_pushers'));

/** Sets a pusher (`POST /pushers/set`); `kind: null` removes the one with this key and app id. */
export const backendSetPusher = (pusher: {
  pushkey: string;
  app_id: string;
  kind: string | null;
  app_display_name?: string;
  device_display_name?: string;
  lang?: string;
  data?: Record<string, unknown>;
}): Promise<void> => withNativeError(invoke('backend_set_pusher', { pusher }));

/** Global account-data event types of the account, sorted. */
export const backendAccountDataTypes = (): Promise<{ types: string[] }> =>
  withNativeError(invoke('backend_account_data_types'));

/** Matrix createRoom options, including is_direct for DMs and creation_content.type for spaces. */
export type BackendCreateRoomOptions = Omit<ICreateRoomOpts, 'invite_3pid'> & {
  /** Include the standard Megolm encryption event at creation. */
  encrypted?: boolean;
};

/** Resolves to the new room ID. */
export const backendCreateRoom = (options: BackendCreateRoomOptions): Promise<string> =>
  withNativeError(invoke('backend_create_room', { options }));

export const backendInvite = (roomId: string, userId: string): Promise<void> =>
  withNativeError(invoke('backend_invite', { roomId, userId }));

export type BackendRoomMember = {
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
  membership: string;
  /** Room creators can have infinite power starting with room version 12. */
  powerLevel: number | 'infinite';
};

export const backendSendReceipt = (
  roomId: string,
  eventId: string,
  receiptType: BackendReceiptType
): Promise<void> => invoke('backend_send_receipt', { roomId, eventId, receiptType });

/** Starts typing for the given duration (default 4 s), or clears typing. */
export const backendSetTyping = (
  roomId: string,
  typing: boolean,
  timeoutMs?: number
): Promise<void> => invoke('backend_set_typing', { roomId, typing, timeoutMs });

export const backendRoomMembers = (roomId: string): Promise<BackendRoomMember[]> =>
  invoke('backend_room_members', { roomId });

/** Reuses the device identity and encrypted store saved for this account. */
export const backendReauthenticate = (
  homeserver: string,
  user: string,
  credential: { password: string } | { token: string }
): Promise<BackendSession> => invoke('backend_reauthenticate', { homeserver, user, ...credential });

/** One message found by the server's `/search` (sidecar only). */
export type BackendSearchHit = {
  rank: number | null;
  roomId: string | null;
  eventId: string | null;
  /** The event an edit belongs to; the hit's own id otherwise. */
  originalEventId: string | null;
  edited: boolean;
  sender: string | null;
  eventType: string | null;
  timestampMs: number | null;
  msgtype: string | null;
  body: string | null;
  formattedBody: string | null;
  event: Record<string, unknown>;
};

export type BackendSearchPage = {
  results: BackendSearchHit[];
  /** Pass it back as `nextBatch` for the next page; `null` on the last one. */
  nextBatch: string | null;
  count: number | null;
  highlights: string[];
};

export type BackendSearchMessagesOptions = {
  term: string;
  /** Only these rooms; every joined room without it. */
  roomIds?: string[];
  senders?: string[];
  order?: 'recent' | 'rank';
  limit?: number;
  nextBatch?: string | null;
};

/** Server-side message search. It cannot look inside end-to-end encrypted rooms. */
export const backendSearchMessages = (
  options: BackendSearchMessagesOptions
): Promise<BackendSearchPage> =>
  withNativeError(
    invoke('backend_search_messages', {
      term: options.term,
      roomIds: options.roomIds,
      senders: options.senders,
      orderBy: options.order,
      limit: options.limit,
      nextBatch: options.nextBatch ?? undefined,
    })
  );

/** One room of a server's public directory. */
export type BackendPublicRoom = {
  roomId: string;
  name: string | null;
  topic: string | null;
  canonicalAlias: string | null;
  avatarUrl: string | null;
  numJoinedMembers: number;
  worldReadable: boolean;
  guestCanJoin: boolean;
  joinRule: string;
  roomType: string | null;
};

export type BackendPublicRoomsPage = {
  chunk: BackendPublicRoom[];
  nextBatch: string | null;
  prevBatch: string | null;
  totalRoomCountEstimate: number | null;
};

export type BackendPublicRoomsOptions = {
  /** Ask this server's directory instead of the own one. */
  server?: string;
  filter?: string;
  since?: string | null;
  limit?: number;
};

export const backendPublicRooms = (
  options: BackendPublicRoomsOptions = {}
): Promise<BackendPublicRoomsPage> =>
  withNativeError(
    invoke('backend_public_rooms', {
      server: options.server,
      filter: options.filter,
      since: options.since ?? undefined,
      limit: options.limit,
    })
  );

export type BackendDirectoryUser = {
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
};

export const backendSearchUsers = (
  term: string,
  limit?: number
): Promise<{ results: BackendDirectoryUser[]; limited: boolean }> =>
  withNativeError(invoke('backend_search_users', { term, limit }));

export type BackendProfile = {
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
};

export const backendGetProfile = (userId: string): Promise<BackendProfile> =>
  withNativeError(invoke('backend_get_profile', { userId }));

/**
 * Changes the own display name and/or avatar (an `mxc://` URI from a media upload). A field that
 * is left out stays as it is; `null` removes it.
 */
export const backendSetProfile = (change: {
  displayName?: string | null;
  avatarUrl?: string | null;
}): Promise<void> => withNativeError(invoke('backend_set_profile', change));

/** Kicks a member from a room (sidecar only). A refusal rejects with `M_FORBIDDEN` in the text. */
export const backendKick = (roomId: string, userId: string, reason?: string): Promise<void> =>
  withNativeError(invoke('backend_kick', { roomId, userId, reason }));

export const backendBan = (roomId: string, userId: string, reason?: string): Promise<void> =>
  withNativeError(invoke('backend_ban', { roomId, userId, reason }));

export const backendUnban = (roomId: string, userId: string, reason?: string): Promise<void> =>
  withNativeError(invoke('backend_unban', { roomId, userId, reason }));

/** One notification entry from the server's `/notifications` endpoint, decrypted by the SDK. */
export type BackendNotification = {
  roomId: string;
  read: boolean;
  ts: number;
  actions: unknown[];
  event: BackendMessage;
  /** Optional raw content for non-text events (e.g. polls, room tombstones). */
  content?: Record<string, unknown>;
};

export type BackendNotificationsPage = {
  notifications: BackendNotification[];
  /** Pass back as `from` for the next page; `null` when there are no more pages. */
  nextToken: string | null;
};

export type BackendNotificationsOptions = {
  from?: string | null;
  limit?: number;
  only?: 'highlight';
};

/** Paginated server notifications (`GET /_matrix/client/v3/notifications`), sidecar only. */
export const backendNotifications = (
  options: BackendNotificationsOptions = {}
): Promise<BackendNotificationsPage> =>
  withNativeError(
    invoke('backend_notifications', {
      from: options.from ?? undefined,
      limit: options.limit,
      only: options.only,
    })
  );

/** One `m.space.child` stripped state event returned by `/hierarchy`. */
export type BackendHierarchyChildState = {
  type: string;
  stateKey: string;
  content: {
    via?: string[];
    order?: string;
    suggested?: boolean;
    auto_join?: boolean;
  };
  originServerTs: number;
};

/** One room or subspace summary from `GET /_matrix/client/v1/rooms/{roomId}/hierarchy`. */
export type BackendHierarchyRoom = {
  roomId: string;
  name: string | null;
  topic: string | null;
  canonicalAlias: string | null;
  avatarUrl: string | null;
  numJoinedMembers: number;
  worldReadable: boolean;
  guestCanJoin: boolean;
  joinRule: string | null;
  roomType: string | null;
  childrenState: BackendHierarchyChildState[];
};

export type BackendSpaceHierarchyPage = {
  rooms: BackendHierarchyRoom[];
  /** Pass back as `from` for the next page; `null` when there are no more pages. */
  nextBatch: string | null;
};

export type BackendSpaceHierarchyOptions = {
  roomId: string;
  suggestedOnly?: boolean;
  limit?: number;
  maxDepth?: number;
  from?: string | null;
};

/** Paginated space hierarchy (`GET /_matrix/client/v1/rooms/{roomId}/hierarchy`), sidecar only. */
export const backendSpaceHierarchy = (
  options: BackendSpaceHierarchyOptions
): Promise<BackendSpaceHierarchyPage> =>
  withNativeError(
    invoke('backend_space_hierarchy', {
      roomId: options.roomId,
      suggestedOnly: options.suggestedOnly,
      limit: options.limit,
      maxDepth: options.maxDepth,
      from: options.from ?? undefined,
    })
  );

/**
 * Sets the own presence (sidecar only): the sync loop announces it from then on and
 * `PUT /presence/{user}/status` carries the optional status message.
 */
export const backendSetPresence = (
  presence: BackendPresenceState,
  statusMsg?: string
): Promise<void> =>
  withNativeError(invoke('backend_set_presence', { presence, ...(statusMsg ? { statusMsg } : {}) }));

/** The presence of a user (`GET /presence/{user}/status`, sidecar only). */
export const backendGetPresence = (userId: string): Promise<BackendPresenceUpdate> =>
  withNativeError(invoke<BackendPresenceUpdate>('backend_get_presence', { userId }));

/**
 * Interactive verification of the own devices (sidecar only; progress arrives as `verification`
 * entries of the sync deltas). `backendVerificationRequest` asks all own devices to verify this
 * one, or just `deviceId`, and answers the flow ID.
 */
export const backendVerificationRequest = (deviceId?: string): Promise<{ flowId: string }> =>
  withNativeError(
    invoke<{ flowId: string }>('backend_verification_request', deviceId ? { deviceId } : {})
  );

/** Agrees to an incoming verification request. */
export const backendVerificationAccept = (flowId: string): Promise<void> =>
  withNativeError(invoke('backend_verification_accept', { flowId }));

/** Starts the emoji flow once the other side answered the request (`ready`). */
export const backendVerificationStartSas = (flowId: string): Promise<void> =>
  withNativeError(invoke('backend_verification_start_sas', { flowId }));

/** The emojis match on both devices. */
export const backendVerificationConfirmSas = (flowId: string): Promise<void> =>
  withNativeError(invoke('backend_verification_confirm_sas', { flowId }));

/** Ends a verification; `mismatch` tells the other side that the emojis differed. */
export const backendVerificationCancel = (flowId: string, mismatch = false): Promise<void> =>
  withNativeError(invoke('backend_verification_cancel', { flowId, ...(mismatch ? { mismatch } : {}) }));

/** Every room key of this device as the JSON list `exportRoomKeysAsJson` makes (sidecar only). */
export const backendExportRoomKeys = (): Promise<{ keys: string }> =>
  withNativeError(invoke<{ keys: string }>('backend_export_room_keys'));

/** Imports a JSON list of room keys (sidecar only). */
export const backendImportRoomKeys = (keys: string): Promise<void> =>
  withNativeError(invoke('backend_import_room_keys', { keys }));

/** Drops the SDK's caches (timelines, media); the session and the crypto store stay (sidecar only). */
export const backendClearCache = (): Promise<void> =>
  withNativeError(invoke('backend_clear_cache'));

/** The access token of the running session (sidecar only). */
export const backendAccessToken = (): Promise<{ accessToken: string }> =>
  withNativeError(invoke<{ accessToken: string }>('backend_access_token'));
/** The event closest to a time (`GET /rooms/{roomId}/timestamp_to_event`), sidecar only. */
export type BackendTimestampEvent = { eventId: string; ts: number };

/**
 * Jump to time on the server: `dir` `'f'` finds the first event at or after `ts`, `'b'` the last
 * one before it. Rejects `unsupported` on a server older than Matrix 1.6, and with `M_NOT_FOUND`
 * (status 404) when the room has no such event.
 */
export const backendTimestampToEvent = (
  roomId: string,
  ts: number,
  dir: 'f' | 'b'
): Promise<BackendTimestampEvent> =>
  withNativeError(invoke('backend_timestamp_to_event', { roomId, ts, dir }));

/** A pending server-side delayed event (MSC4140), soonest first in `backendDelayedEvents`. */
export type BackendDelayedEvent = {
  delayId: string;
  roomId: string;
  /** `m.room.encrypted` for a message another client scheduled in an encrypted room. */
  eventType: string;
  /** Present for a state event. */
  stateKey: string | null;
  content: Record<string, unknown>;
  delayMs: number;
  runningSince: number;
  /** When the server will send it (`runningSince + delayMs`), ms since the epoch. */
  sendAt: number;
};

/** Pending delayed events; rejects `unsupported` when the homeserver lacks MSC4140. */
export const backendDelayedEvents = (): Promise<{ events: BackendDelayedEvent[] }> =>
  withNativeError(invoke('backend_delayed_events_list'));

/**
 * Schedules an event on the server and resolves to its delay id. With `stateKey` it is a state
 * event. Rejects `unsupported` (no MSC4140, or a message for an encrypted room: the sidecar cannot
 * encrypt ahead) and, for a delay beyond the server's limit, errcode `M_MAX_DELAY_EXCEEDED` with
 * `maxDelayMs` when the server names it.
 */
export const backendSendDelayedEvent = (event: {
  roomId: string;
  eventType: string;
  content: Record<string, unknown>;
  delayMs: number;
  stateKey?: string;
  txnId?: string;
}): Promise<{ delayId: string }> => withNativeError(invoke('backend_send_delayed_event', event));

/** Sends a delayed event now, cancels it, or restarts its timer (MSC4140 `restart`). */
export const backendUpdateDelayedEvent = (
  delayId: string,
  action: 'send' | 'cancel' | 'restart'
): Promise<void> => withNativeError(invoke('backend_update_delayed_event', { delayId, action }));

/** The local addresses (`#alias:server`) of a room, from the server. */
export const backendRoomAliases = (roomId: string): Promise<{ aliases: string[] }> =>
  withNativeError(invoke('backend_room_aliases', { roomId }));

/** Points a new local address at a room; a taken one rejects with `M_ROOM_IN_USE` in the text. */
export const backendSetRoomAlias = (roomId: string, alias: string): Promise<void> =>
  withNativeError(invoke('backend_set_room_alias', { roomId, alias }));

export const backendDeleteRoomAlias = (alias: string): Promise<void> =>
  withNativeError(invoke('backend_delete_room_alias', { alias }));

/** Whether the room is listed in the homeserver's public room directory. */
export type BackendRoomVisibility = 'public' | 'private';

export const backendGetRoomVisibility = (
  roomId: string
): Promise<{ visibility: BackendRoomVisibility }> =>
  withNativeError(invoke('backend_get_room_visibility', { roomId }));

export const backendSetRoomVisibility = (
  roomId: string,
  visibility: BackendRoomVisibility
): Promise<void> => withNativeError(invoke('backend_set_room_visibility', { roomId, visibility }));

/** Upgrades a room to `newVersion`; resolves to the replacement room's id. */
export const backendUpgradeRoom = (
  roomId: string,
  newVersion: string,
  additionalCreators?: string[]
): Promise<{ replacementRoom: string }> =>
  withNativeError(invoke('backend_upgrade_room', { roomId, newVersion, additionalCreators }));
