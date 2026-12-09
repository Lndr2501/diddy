/**
 * Pure TypeScript operations for room members, room settings and power levels
 * on the native desktop session (Rust sidecar).
 *
 * All commands go through `session.call(...)` so capability checks, session
 * binding (`session` epoch) and typed `NativeBackendError` rejections apply
 * consistently.
 */
import type { BackendCapabilities, MatrixBackendEvent } from './matrixBackendContract';
import type { SessionIdentity } from './matrixSession';
import { asNativeError } from './nativeBackendError';
import { uploadNativeMedia } from './nativeMedia';
import type { BackendRoom, BackendRoomMember } from './rustBackend';
import { retentionLifetime as parseRetentionLifetime } from '../app/utils/retention';

export type NativeRoomSettingsSession = {
  readonly capabilities: Pick<BackendCapabilities, 'media' | 'rooms'>;
  identity(): SessionIdentity | undefined;
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export type NativePowerLevels = {
  users_default?: number;
  state_default?: number;
  events_default?: number;
  historical?: number;
  invite?: number;
  redact?: number;
  kick?: number;
  ban?: number;
  events?: Record<string, number>;
  users?: Record<string, number>;
  notifications?: Record<string, number>;
  [key: string]: unknown;
};

export type NativeRoomSnapshot = {
  roomId: string;
  name: string;
  topic: string;
  avatarUrl?: string;
  joinRule: string;
  historyVisibility: string;
  encrypted: boolean;
  isSpace: boolean;
  isDirect: boolean;
  roomType?: string;
  createTs: number;
  retentionLifetime?: number;
  roomVersion: string;
  joinedMembers: number;
  creators: Set<string>;
  powerLevels: NativePowerLevels;
  powerLevelTags?: Record<string, { name: string; color?: string; icon?: { key: string } }>;
};

const DEFAULT_POWER_LEVELS: NativePowerLevels = {
  users_default: 0,
  state_default: 50,
  events_default: 0,
  invite: 0,
  redact: 50,
  kick: 50,
  ban: 50,
  historical: 0,
  events: {},
  users: {},
  notifications: { room: 50 },
};

const ROOM_ENCRYPTION_ALGO = 'm.megolm.v1.aes-sha2';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Room versions 12+ grant creators implicit infinite power. */
export const supportsRoomCreators = (roomVersion: string): boolean => {
  const num = Number.parseInt(roomVersion, 10);
  if (Number.isFinite(num) && num >= 12) return true;
  return roomVersion === 'org.matrix.hydra.11';
};

export const normalizePowerLevels = (raw: unknown): NativePowerLevels => {
  if (!isRecord(raw)) {
    return {
      ...DEFAULT_POWER_LEVELS,
      events: {},
      users: {},
      notifications: { room: 50 },
    };
  }
  const merged: NativePowerLevels = {
    ...DEFAULT_POWER_LEVELS,
    ...raw,
    events: isRecord(raw.events) ? { ...(raw.events as Record<string, number>) } : {},
    users: isRecord(raw.users) ? { ...(raw.users as Record<string, number>) } : {},
    notifications: {
      room: 50,
      ...(isRecord(raw.notifications) ? (raw.notifications as Record<string, number>) : {}),
    },
  };
  if (typeof merged.notifications?.room !== 'number') {
    merged.notifications = { ...merged.notifications, room: 50 };
  }
  return merged;
};

/** Extracts room v12+ creators from an `m.room.create` state event. */
export const extractCreatorsFromCreateEvent = (
  event: Record<string, unknown> | undefined
): Set<string> => {
  const creators = new Set<string>();
  if (!event) return creators;
  const content = isRecord(event.content) ? event.content : undefined;
  const version = typeof content?.room_version === 'string' ? content.room_version : '1';
  if (!supportsRoomCreators(version)) return creators;
  if (typeof event.sender === 'string' && event.sender) {
    creators.add(event.sender);
  }
  const extra = content?.additional_creators;
  if (Array.isArray(extra)) {
    extra.forEach((item) => {
      if (typeof item === 'string' && item) creators.add(item);
    });
  }
  return creators;
};

/** Collects creators reported as `'infinite'` power level by `backend_room_members`. */
export const creatorsFromMembers = (members: readonly BackendRoomMember[]): Set<string> => {
  const creators = new Set<string>();
  members.forEach((member) => {
    if (member.powerLevel === 'infinite') creators.add(member.userId);
  });
  return creators;
};

/**
 * Extracts the active Matrix room ID (`!...:...`) from a Cinny router pathname
 * (`/home/!room:hs`, `/direct/!room:hs`, `/!space:hs/!room:hs`, etc.).
 * Picks the last room-ID segment so space-child URLs resolve to the child room.
 */
export const extractRoomIdFromPath = (pathname: string): string | undefined => {
  const segments = pathname.split('/').filter(Boolean);
  let roomId: string | undefined;
  segments.forEach((segment) => {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Keep raw segment if malformed percent-encoding.
    }
    if (decoded.startsWith('!') && decoded.includes(':')) {
      roomId = decoded;
    }
  });
  return roomId;
};

const readSingleState = async (
  session: NativeRoomSettingsSession,
  roomId: string,
  eventType: string,
  stateKey = ''
): Promise<Record<string, unknown> | undefined> => {
  try {
    const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
      roomId,
      eventType,
      stateKey,
    });
    return Array.isArray(events) ? events[0] : undefined;
  } catch (err) {
    const nativeErr = asNativeError(err);
    // Missing state events or rooms without optional custom tags must not break loading.
    if (nativeErr.code === 'unknown' || nativeErr.code === 'not_installed') return undefined;
    throw nativeErr;
  }
};

/** Loads room metadata, join rules, encryption, creators and power levels from the sidecar. */
export const fetchNativeRoomSnapshot = async (
  session: NativeRoomSettingsSession,
  roomId: string
): Promise<NativeRoomSnapshot> => {
  const [
    rooms,
    nameEvt,
    topicEvt,
    avatarEvt,
    joinRuleEvt,
    historyEvt,
    encryptionEvt,
    createEvt,
    powerLevelsEvt,
    tagsEvt,
    retentionEvt,
  ] = await Promise.all([
    session.call<BackendRoom[]>('backend_rooms').catch(() => [] as BackendRoom[]),
    readSingleState(session, roomId, 'm.room.name'),
    readSingleState(session, roomId, 'm.room.topic'),
    readSingleState(session, roomId, 'm.room.avatar'),
    readSingleState(session, roomId, 'm.room.join_rules'),
    readSingleState(session, roomId, 'm.room.history_visibility'),
    readSingleState(session, roomId, 'm.room.encryption'),
    readSingleState(session, roomId, 'm.room.create'),
    readSingleState(session, roomId, 'm.room.power_levels'),
    readSingleState(session, roomId, 'in.cinny.room.power_level_tags'),
    readSingleState(session, roomId, 'm.room.retention'),
  ]);

  const summary = rooms.find((r) => r.roomId === roomId);
  const nameContent = isRecord(nameEvt?.content) ? nameEvt.content : undefined;
  const topicContent = isRecord(topicEvt?.content) ? topicEvt.content : undefined;
  const avatarContent = isRecord(avatarEvt?.content) ? avatarEvt.content : undefined;
  const joinRuleContent = isRecord(joinRuleEvt?.content) ? joinRuleEvt.content : undefined;
  const historyContent = isRecord(historyEvt?.content) ? historyEvt.content : undefined;
  const encryptionContent = isRecord(encryptionEvt?.content) ? encryptionEvt.content : undefined;
  const createContent = isRecord(createEvt?.content) ? createEvt.content : undefined;
  const tagsContent = isRecord(tagsEvt?.content) ? tagsEvt.content : undefined;

  const name =
    (typeof nameContent?.name === 'string' ? nameContent.name : undefined) ??
    summary?.name ??
    summary?.displayName ??
    '';
  const topic =
    (typeof topicContent?.topic === 'string' ? topicContent.topic : undefined) ??
    summary?.topic ??
    '';
  const avatarUrl =
    (typeof avatarContent?.url === 'string' && avatarContent.url ? avatarContent.url : undefined) ??
    summary?.avatarUrl ??
    undefined;
  const joinRule =
    typeof joinRuleContent?.join_rule === 'string' ? joinRuleContent.join_rule : 'invite';
  const historyVisibility =
    typeof historyContent?.history_visibility === 'string'
      ? historyContent.history_visibility
      : 'shared';
  const encrypted =
    encryptionContent?.algorithm === ROOM_ENCRYPTION_ALGO || Boolean(summary?.encrypted);
  const roomVersion =
    typeof createContent?.room_version === 'string' ? createContent.room_version : '1';
  const roomType = typeof createContent?.type === 'string' ? createContent.type : undefined;
  const createTs =
    typeof createEvt?.origin_server_ts === 'number' && Number.isFinite(createEvt.origin_server_ts)
      ? createEvt.origin_server_ts
      : 0;
  const isSpace =
    roomType === 'm.space' || Boolean(summary?.isSpace);
  const retentionLifetime = parseRetentionLifetime(retentionEvt?.content);

  return {
    roomId,
    name,
    topic,
    avatarUrl,
    joinRule,
    historyVisibility,
    encrypted,
    isSpace,
    isDirect: Boolean(summary?.isDirect),
    roomType,
    createTs,
    retentionLifetime,
    roomVersion,
    joinedMembers: typeof summary?.joinedMembers === 'number' ? summary.joinedMembers : 0,
    creators: extractCreatorsFromCreateEvent(createEvt),
    powerLevels: normalizePowerLevels(powerLevelsEvt?.content),
    powerLevelTags: tagsContent as NativeRoomSnapshot['powerLevelTags'],
  };
};

/** Loads all members (join, invite, ban, leave, knock) of a room from the sidecar. */
export const fetchNativeRoomMembers = async (
  session: NativeRoomSettingsSession,
  roomId: string
): Promise<BackendRoomMember[]> => {
  try {
    return await session.call<BackendRoomMember[]>('backend_room_members', { roomId });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Invites a user by Matrix ID to a room via `backend_invite`. */
export const inviteNativeMember = async (
  session: NativeRoomSettingsSession,
  roomId: string,
  userId: string
): Promise<void> => {
  try {
    await session.call<void>('backend_invite', { roomId, userId });
  } catch (err) {
    throw asNativeError(err);
  }
};

/**
 * Uploads an image via native chunked media upload and returns its `mxc://` URL.
 * Rejects clearly when the running sidecar does not advertise media support.
 */
export const uploadNativeRoomAvatar = async (
  session: NativeRoomSettingsSession,
  file: Blob
): Promise<string> => {
  if (!session.capabilities.media) {
    throw new Error('Room avatar upload is not yet supported by the native backend.');
  }
  const result = await uploadNativeMedia(session, file, { encrypt: false });
  if ('url' in result && typeof result.url === 'string' && result.url) {
    return result.url;
  }
  throw new Error('Avatar upload did not return a media URL.');
};

/** Sends each supplied room profile field (`avatarUrl`, `name`, `topic`) as its own state event. */
export const updateNativeRoomProfile = async (
  session: NativeRoomSettingsSession,
  roomId: string,
  changes: { name?: string; topic?: string; avatarUrl?: string | null }
): Promise<void> => {
  try {
    if (changes.avatarUrl !== undefined) {
      await session.call<string>('backend_send_state', {
        roomId,
        eventType: 'm.room.avatar',
        stateKey: '',
        content: changes.avatarUrl ? { url: changes.avatarUrl } : {},
      });
    }
    if (changes.name !== undefined) {
      await session.call<string>('backend_send_state', {
        roomId,
        eventType: 'm.room.name',
        stateKey: '',
        content: { name: changes.name },
      });
    }
    if (changes.topic !== undefined) {
      await session.call<string>('backend_send_state', {
        roomId,
        eventType: 'm.room.topic',
        stateKey: '',
        content: { topic: changes.topic },
      });
    }
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Updates `m.room.join_rules` for a room. */
export const updateNativeRoomJoinRule = async (
  session: NativeRoomSettingsSession,
  roomId: string,
  joinRule: string
): Promise<string> => {
  try {
    return await session.call<string>('backend_send_state', {
      roomId,
      eventType: 'm.room.join_rules',
      stateKey: '',
      content: { join_rule: joinRule },
    });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Updates `m.room.history_visibility` for a room. */
export const updateNativeRoomHistoryVisibility = async (
  session: NativeRoomSettingsSession,
  roomId: string,
  historyVisibility: string
): Promise<string> => {
  try {
    return await session.call<string>('backend_send_state', {
      roomId,
      eventType: 'm.room.history_visibility',
      stateKey: '',
      content: { history_visibility: historyVisibility },
    });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Enables Megolm E2EE on a room via `m.room.encryption`. */
export const enableNativeRoomEncryption = async (
  session: NativeRoomSettingsSession,
  roomId: string
): Promise<string> => {
  try {
    return await session.call<string>('backend_send_state', {
      roomId,
      eventType: 'm.room.encryption',
      stateKey: '',
      content: { algorithm: ROOM_ENCRYPTION_ALGO },
    });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Sends a full updated `m.room.power_levels` state event. */
export const updateNativePowerLevels = async (
  session: NativeRoomSettingsSession,
  roomId: string,
  powerLevels: NativePowerLevels
): Promise<string> => {
  try {
    return await session.call<string>('backend_send_state', {
      roomId,
      eventType: 'm.room.power_levels',
      stateKey: '',
      content: powerLevels,
    });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Updates one user's power level while preserving all other fields in `m.room.power_levels`. */
export const setNativeMemberPowerLevel = async (
  session: NativeRoomSettingsSession,
  roomId: string,
  userId: string,
  level: number
): Promise<string> => {
  if (!Number.isSafeInteger(level)) {
    throw new Error('Power level must be a safe integer');
  }
  try {
    const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
      roomId,
      eventType: 'm.room.power_levels',
      stateKey: '',
    });
    const content = events?.[0]?.content;
    if (!isRecord(content)) {
      throw new Error('Current room power levels are unavailable');
    }
    const existingUsers = isRecord(content.users) ? (content.users as Record<string, number>) : {};
    return await session.call<string>('backend_send_state', {
      roomId,
      eventType: 'm.room.power_levels',
      stateKey: '',
      content: {
        ...content,
        users: {
          ...existingUsers,
          [userId]: level,
        },
      },
    });
  } catch (err) {
    throw asNativeError(err);
  }
};
