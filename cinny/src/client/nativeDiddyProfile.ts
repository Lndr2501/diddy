/**
 * Pure TypeScript layer for Diddy profiles, status, options rooms and badges on the native
 * desktop session (Rust sidecar). Reuses the same data formats, sanitization and trust rules
 * as the JS client (`app/plugins/diddy/*`) so profiles and badges stay compatible across
 * JS, native desktop and iOS.
 *
 * Status changes persist in `app.diddy.my_profile` account data (plus any options rooms) and
 * local storage; the presence announcement (`backend_set_presence`) is `useNativeStatusSync`.
 */
import type { BackendMessage, BackendRoom } from './rustBackend';
import { getNativeAccountData, setNativeAccountData } from './nativeAccountData';
import {
  awardStateKey,
  BADGE_AWARD_EVENT,
  BADGE_DEF_EVENT,
  BadgeAward,
  BadgeDef,
  DiddyProfile,
  GLOBAL_BADGES,
  OPTIONS_MARKER_EVENT,
  OPTIONS_ROOM_NAME,
  parseAwardStateKey,
  PROFILE_EVENT,
} from '../app/plugins/diddy/types';
import { sanitizeBadgeDef, sanitizeProfile } from '../app/plugins/diddy/sanitize';
import { pickNewestProfile, StoredProfile } from '../app/plugins/diddy/profilePick';
import { backupContent, OWN_PROFILE_EVENT, parseBackup } from '../app/plugins/diddy/ownProfileBackup';
import { stampClientVersion } from '../app/plugins/diddy/clientVersion';
import { BADGE_STATE_LEVEL } from '../app/plugins/diddy/badgePower';
import { makeBadgeId, pickDefinition, resolveAwards } from '../app/plugins/diddy/trust';

export type NativeDiddySession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

const KEY_FIELD = 'app.diddy.key';
const TOPIC_TAG = '[diddy-options]';
const MAX_CONTENT_CHARS = 4096;
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
const MAX_DEFS_PER_SENDER = 25;
const MAX_AWARDS_PER_SENDER = 200;
const MAX_CUSTOM_DEFS = 300;
const MAX_OPTIONS_SCAN = 40;

export type NativeOptionsRoom = {
  roomId: string;
  name: string;
  encrypted: boolean;
  isMarker: boolean;
  isLight: boolean;
  mode: 'state' | 'message' | 'both';
};

export type NativeAwardedBadge = BadgeDef & { award: BadgeAward };

export type NativeDiddyDebugRoom = {
  roomId: string;
  name: string;
  mode: 'state' | 'message' | 'both';
  encrypted: boolean;
  joinedMembers: number;
  stateEvents: number;
  messageEvents: number;
  profilesAccepted: number;
  dropped: Record<string, number>;
};

export type NativeDiddySnapshot = {
  ownBackup: StoredProfile | undefined;
  optionsRooms: NativeOptionsRoom[];
  profilesByUser: Record<string, DiddyProfile>;
  allBadgeDefs: BadgeDef[];
  awardedByUser: Record<string, NativeAwardedBadge[]>;
  debugRooms: NativeDiddyDebugRoom[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSmallContent = (content: object): boolean => {
  try {
    return JSON.stringify(content).length <= MAX_CONTENT_CHARS;
  } catch {
    return false;
  }
};

const isPlausibleTs = (ts: number, now: number): boolean =>
  Number.isFinite(ts) && ts <= now + MAX_FUTURE_MS;

const roomDisplayNameOf = (room: Pick<BackendRoom, 'roomId' | 'displayName' | 'name'>): string =>
  room.displayName?.trim() || room.name?.trim() || room.roomId;

/** Reads the account-data copy of your own Diddy profile (`app.diddy.my_profile`). */
export const readNativeOwnProfileBackup = async (
  session: NativeDiddySession,
  nowFn: () => number = Date.now
): Promise<StoredProfile | undefined> => {
  const raw = await getNativeAccountData(session, OWN_PROFILE_EVENT).catch(() => null);
  return parseBackup(raw, nowFn());
};

/** Reads and sanitizes the account-data copy of your own Diddy profile. */
export const readNativeOwnProfile = async (
  session: NativeDiddySession,
  nowFn: () => number = Date.now
): Promise<DiddyProfile | undefined> => {
  const backup = await readNativeOwnProfileBackup(session, nowFn);
  return backup ? sanitizeProfile(backup.content) : undefined;
};

const writeToOptionsRoom = async (
  session: NativeDiddySession,
  room: NativeOptionsRoom,
  eventType: string,
  content: Record<string, unknown>,
  key: string
): Promise<void> => {
  const tryState = room.isMarker && !room.encrypted && room.mode !== 'message';
  if (tryState) {
    try {
      await session.call<string>('backend_send_state', {
        roomId: room.roomId,
        eventType,
        stateKey: key,
        content,
      });
      return;
    } catch {
      // Fall back to message mode when the user lacks state power level in this room.
    }
  }
  await session.call<string>('backend_send_event', {
    roomId: room.roomId,
    eventType,
    content: { ...content, [KEY_FIELD]: key },
  });
};

/**
 * Writes your Diddy profile to account data (`app.diddy.my_profile`) and to every known
 * options room so both your own devices and other Diddy users receive the update.
 */
export const writeNativeOwnProfile = async (
  session: NativeDiddySession,
  userId: string,
  profile: DiddyProfile,
  options: {
    optionsRooms?: readonly NativeOptionsRoom[];
    shareVersion?: string;
    now?: () => number;
  } = {}
): Promise<DiddyProfile> => {
  const nowFn = options.now ?? Date.now;
  const stamped = stampClientVersion(profile, options.shareVersion);
  await setNativeAccountData(
    session,
    OWN_PROFILE_EVENT,
    backupContent(stamped as unknown as Record<string, unknown>, nowFn())
  );
  const rooms = options.optionsRooms ?? [];
  await Promise.all(
    rooms.map((room) =>
      writeToOptionsRoom(
        session,
        room,
        PROFILE_EVENT,
        stamped as unknown as Record<string, unknown>,
        userId
      ).catch(() => undefined)
    )
  );
  return stamped;
};

/** Merges a partial update onto your current Diddy profile and saves it. */
export const patchNativeOwnProfile = async (
  session: NativeDiddySession,
  userId: string,
  patch: Partial<DiddyProfile>,
  options: {
    current?: DiddyProfile;
    optionsRooms?: readonly NativeOptionsRoom[];
    shareVersion?: string;
    now?: () => number;
  } = {}
): Promise<DiddyProfile> => {
  const base = options.current ?? (await readNativeOwnProfile(session, options.now)) ?? { v: 1 as const };
  const merged: DiddyProfile = { ...base, ...patch, v: 1 };
  return writeNativeOwnProfile(session, userId, merged, options);
};

/** Finds joined rooms that carry the Diddy options marker or are selected as light rooms. */
export const detectNativeOptionsRooms = async (
  session: NativeDiddySession,
  rooms: readonly BackendRoom[],
  lightRoomIds: readonly string[]
): Promise<NativeOptionsRoom[]> => {
  const lightSet = new Set(lightRoomIds);
  const nonSpaces = rooms.filter((r) => !r.isSpace);
  // Check light rooms and rooms that look like Diddy rooms first, then up to MAX_OPTIONS_SCAN total.
  const prioritized = [
    ...nonSpaces.filter(
      (r) =>
        lightSet.has(r.roomId) ||
        roomDisplayNameOf(r).toLowerCase() === OPTIONS_ROOM_NAME.toLowerCase() ||
        (r.topic ?? '').includes(TOPIC_TAG)
    ),
    ...nonSpaces.filter(
      (r) =>
        !lightSet.has(r.roomId) &&
        roomDisplayNameOf(r).toLowerCase() !== OPTIONS_ROOM_NAME.toLowerCase() &&
        !(r.topic ?? '').includes(TOPIC_TAG)
    ),
  ].slice(0, MAX_OPTIONS_SCAN);

  const checked = await Promise.all(
    prioritized.map(async (room): Promise<NativeOptionsRoom | undefined> => {
      const isLight = lightSet.has(room.roomId);
      let isMarker = false;
      try {
        const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
          roomId: room.roomId,
          eventType: OPTIONS_MARKER_EVENT,
          stateKey: '',
        });
        isMarker = Array.isArray(events) && events.length > 0;
      } catch {
        // Ignore rooms whose state cannot be read.
      }
      if (!isMarker && !isLight) return undefined;
      let mode: 'state' | 'message' | 'both' = 'message';
      if (isMarker && isLight) mode = 'both';
      else if (isMarker && !room.encrypted) mode = 'state';
      return {
        roomId: room.roomId,
        name: roomDisplayNameOf(room),
        encrypted: !!room.encrypted,
        isMarker,
        isLight,
        mode,
      };
    })
  );
  return checked
    .filter((room): room is NativeOptionsRoom => room !== undefined)
    .sort((a, b) => a.roomId.localeCompare(b.roomId));
};

type Candidate = { content: Record<string, unknown>; ts: number; sender?: string };

const capPerSender = <T extends { ts: number }>(
  items: T[],
  senderOf: (t: T) => string,
  max: number
): T[] => {
  const groups = new Map<string, T[]>();
  items.forEach((item) => {
    const sender = senderOf(item);
    const list = groups.get(sender);
    if (list) list.push(item);
    else groups.set(sender, [item]);
  });
  const out: T[] = [];
  groups.forEach((list) => {
    out.push(...list.sort((x, y) => y.ts - x.ts).slice(0, max));
  });
  return out;
};

const readStateCandidates = (
  events: unknown,
  joinedSenders: ReadonlySet<string> | undefined,
  now: number
): { byKey: Map<string, Candidate[]>; count: number; dropped: Record<string, number> } => {
  const byKey = new Map<string, Candidate[]>();
  const dropped: Record<string, number> = { nonMember: 0, tooLarge: 0, future: 0, badSender: 0 };
  let count = 0;
  if (!Array.isArray(events)) return { byKey, count, dropped };
  events.forEach((ev) => {
    if (!isRecord(ev)) return;
    count += 1;
    const key = typeof ev.state_key === 'string' ? ev.state_key : undefined;
    const sender = typeof ev.sender === 'string' ? ev.sender : undefined;
    const ts = typeof ev.origin_server_ts === 'number' ? ev.origin_server_ts : 0;
    const content = isRecord(ev.content) ? ev.content : undefined;
    if (key === undefined || !sender || !content) {
      dropped.badSender += 1;
      return;
    }
    if (joinedSenders && !joinedSenders.has(sender)) {
      dropped.nonMember += 1;
      return;
    }
    if (!isSmallContent(content)) {
      dropped.tooLarge += 1;
      return;
    }
    if (!isPlausibleTs(ts, now)) {
      dropped.future += 1;
      return;
    }
    const list = byKey.get(key) ?? [];
    list.push({ content, ts, sender });
    byKey.set(key, list);
  });
  return { byKey, count, dropped };
};

/**
 * Loads your own backup, all options rooms, sanitized profiles, badge definitions and awards.
 */
export const loadNativeDiddySnapshot = async (
  session: NativeDiddySession,
  userId: string,
  rooms: readonly BackendRoom[],
  lightRoomIds: readonly string[],
  nowFn: () => number = Date.now
): Promise<NativeDiddySnapshot> => {
  const now = nowFn();
  const [ownBackup, optionsRooms] = await Promise.all([
    readNativeOwnProfileBackup(session, nowFn),
    detectNativeOptionsRooms(session, rooms, lightRoomIds),
  ]);

  const profileCandidatesByUser = new Map<string, StoredProfile[]>();
  const defCandidatesById = new Map<string, Candidate[]>();
  const awardCandidatesByKey = new Map<string, Candidate[]>();
  const debugRooms: NativeDiddyDebugRoom[] = [];

  if (ownBackup) {
    profileCandidatesByUser.set(userId, [ownBackup]);
  }

  await Promise.all(
    optionsRooms.map(async (room) => {
      const [profileState, defState, awardState, members, messages] = await Promise.all([
        session
          .call<Array<Record<string, unknown>>>('backend_room_state', {
            roomId: room.roomId,
            eventType: PROFILE_EVENT,
          })
          .catch(() => []),
        session
          .call<Array<Record<string, unknown>>>('backend_room_state', {
            roomId: room.roomId,
            eventType: BADGE_DEF_EVENT,
          })
          .catch(() => []),
        session
          .call<Array<Record<string, unknown>>>('backend_room_state', {
            roomId: room.roomId,
            eventType: BADGE_AWARD_EVENT,
          })
          .catch(() => []),
        session
          .call<Array<{ userId: string; membership: string }>>('backend_room_members', {
            roomId: room.roomId,
          })
          .catch(() => []),
        session
          .call<BackendMessage[]>('backend_room_messages', { roomId: room.roomId, limit: 100 })
          .catch(() => []),
      ]);

      const joinedSet =
        Array.isArray(members) && members.length > 0
          ? new Set(members.filter((m) => m.membership === 'join').map((m) => m.userId))
          : undefined;

      const dropped: Record<string, number> = {
        nonMember: 0,
        tooLarge: 0,
        future: 0,
        noKey: 0,
        badSender: 0,
        undecrypted: 0,
      };

      const mergeDrop = (src: Record<string, number>) => {
        Object.entries(src).forEach(([k, v]) => {
          dropped[k] = (dropped[k] ?? 0) + v;
        });
      };

      const pRes = readStateCandidates(profileState, joinedSet, now);
      const dRes = readStateCandidates(defState, joinedSet, now);
      const aRes = readStateCandidates(awardState, joinedSet, now);
      mergeDrop(pRes.dropped);
      mergeDrop(dRes.dropped);
      mergeDrop(aRes.dropped);

      let profilesAccepted = 0;
      pRes.byKey.forEach((cands, key) => {
        cands.forEach((c) => {
          if (c.sender !== key) {
            dropped.badSender += 1;
            return;
          }
          const list = profileCandidatesByUser.get(key) ?? [];
          list.push({ content: c.content, ts: c.ts });
          profileCandidatesByUser.set(key, list);
          if (sanitizeProfile(c.content)) profilesAccepted += 1;
        });
      });

      dRes.byKey.forEach((cands, key) => {
        if (key.length > 64) return;
        const list = defCandidatesById.get(key) ?? [];
        list.push(...cands);
        defCandidatesById.set(key, list);
      });

      aRes.byKey.forEach((cands, key) => {
        if (!parseAwardStateKey(key)) return;
        const list = awardCandidatesByKey.get(key) ?? [];
        list.push(...cands);
        awardCandidatesByKey.set(key, list);
      });

      let messageEvents = 0;
      (Array.isArray(messages) ? messages : []).forEach((msg) => {
        if (msg.utd) {
          dropped.undecrypted += 1;
          return;
        }
        if (
          msg.eventType !== PROFILE_EVENT &&
          msg.eventType !== BADGE_DEF_EVENT &&
          msg.eventType !== BADGE_AWARD_EVENT
        ) {
          return;
        }
        messageEvents += 1;
      });

      debugRooms.push({
        roomId: room.roomId,
        name: room.name,
        mode: room.mode,
        encrypted: room.encrypted,
        joinedMembers: joinedSet ? joinedSet.size : 0,
        stateEvents: pRes.count + dRes.count + aRes.count,
        messageEvents,
        profilesAccepted,
        dropped,
      });
    })
  );

  const profilesByUser: Record<string, DiddyProfile> = {};
  profileCandidatesByUser.forEach((candidates, uid) => {
    const picked = pickNewestProfile(candidates, sanitizeProfile);
    if (picked) profilesByUser[uid] = picked;
  });

  // Awards
  type AwardRec = { badgeId: string; userId: string; by: string; at: number; ts: number };
  const rawAwards: AwardRec[] = [];
  awardCandidatesByKey.forEach((cands, stateKey) => {
    const parsed = parseAwardStateKey(stateKey);
    if (!parsed) return;
    resolveAwards(parsed.userId, cands).forEach((r) => {
      rawAwards.push({ badgeId: parsed.badgeId, userId: parsed.userId, by: r.by, at: r.at, ts: r.ts });
    });
  });
  const awards = capPerSender(rawAwards, (r) => r.by, MAX_AWARDS_PER_SENDER);
  const awardedIds = new Set(awards.map((r) => r.badgeId));

  // Custom badge definitions
  type DefRec = { def: BadgeDef; ts: number; sender: string };
  const defRecs: DefRec[] = [];
  defCandidatesById.forEach((cands, id) => {
    if (GLOBAL_BADGES.some((g) => g.id === id)) return;
    const chosen = pickDefinition(
      id,
      cands,
      (c) =>
        !!sanitizeBadgeDef(c.content, id) &&
        (c.content.createdBy === undefined || c.content.createdBy === c.sender)
    );
    const def = chosen && sanitizeBadgeDef(chosen.content, id);
    if (chosen && def && chosen.sender) {
      defRecs.push({ def: { ...def, createdBy: chosen.sender }, ts: chosen.ts, sender: chosen.sender });
    }
  });
  const cappedDefs = capPerSender(defRecs, (r) => r.sender, MAX_DEFS_PER_SENDER).sort(
    (a, b) => b.ts - a.ts
  );
  let slots = MAX_CUSTOM_DEFS - cappedDefs.filter((r) => awardedIds.has(r.def.id)).length;
  const customDefs = cappedDefs
    .filter((r) => {
      if (awardedIds.has(r.def.id)) return true;
      if (slots <= 0) return false;
      slots -= 1;
      return true;
    })
    .map((r) => r.def);

  const allBadgeDefs = [...GLOBAL_BADGES, ...customDefs];
  const defsById = new Map(allBadgeDefs.map((d) => [d.id, d]));

  const awardedByUser: Record<string, NativeAwardedBadge[]> = {};
  const byUserMap = new Map<string, Map<string, NativeAwardedBadge & { ts: number }>>();
  awards.forEach((r) => {
    const def = defsById.get(r.badgeId);
    if (!def) return;
    let userMap = byUserMap.get(r.userId);
    if (!userMap) {
      userMap = new Map();
      byUserMap.set(r.userId, userMap);
    }
    const existing = userMap.get(r.badgeId);
    if (!existing || r.ts > existing.ts) {
      userMap.set(r.badgeId, { ...def, award: { by: r.by, at: r.at }, ts: r.ts });
    }
  });
  byUserMap.forEach((userMap, uid) => {
    awardedByUser[uid] = Array.from(userMap.values()).map((entry) => {
      const badge: NativeAwardedBadge = {
        id: entry.id,
        name: entry.name,
        ...(entry.emoji !== undefined ? { emoji: entry.emoji } : {}),
        ...(entry.imageMxc !== undefined ? { imageMxc: entry.imageMxc } : {}),
        ...(entry.color !== undefined ? { color: entry.color } : {}),
        ...(entry.createdBy !== undefined ? { createdBy: entry.createdBy } : {}),
        ...(entry.global !== undefined ? { global: entry.global } : {}),
        award: entry.award,
      };
      return badge;
    });
  });

  return {
    ownBackup,
    optionsRooms,
    profilesByUser,
    allBadgeDefs,
    awardedByUser,
    debugRooms,
  };
};

/** Creates a new hidden Diddy Options room via `backend_create_room`. */
export const createNativeOptionsRoom = async (
  session: NativeDiddySession,
  domain: string,
  spaceId?: string,
  name: string = OPTIONS_ROOM_NAME
): Promise<string> => {
  const initialState: Array<{ type: string; state_key: string; content: Record<string, unknown> }> =
    [{ type: OPTIONS_MARKER_EVENT, state_key: '', content: { v: 1 } }];
  if (spaceId) {
    initialState.push(
      {
        type: 'm.space.parent',
        state_key: spaceId,
        content: { via: [domain], canonical: true },
      },
      {
        type: 'm.room.join_rules',
        state_key: '',
        content: {
          join_rule: 'restricted',
          allow: [{ type: 'm.room_membership', room_id: spaceId }],
        },
      }
    );
  }
  const created = await session.call<string | { roomId: string }>('backend_create_room', {
    options: {
      name: name.trim() || OPTIONS_ROOM_NAME,
      topic: `Used by Diddy clients to share profiles and badges. Please do not rename or delete. ${TOPIC_TAG}`,
      visibility: 'private',
      preset: 'private_chat',
      initial_state: initialState,
      power_level_content_override: {
        events: {
          [PROFILE_EVENT]: 0,
          [BADGE_DEF_EVENT]: BADGE_STATE_LEVEL,
          [BADGE_AWARD_EVENT]: BADGE_STATE_LEVEL,
          [OPTIONS_MARKER_EVENT]: 100,
          'm.room.name': 100,
        },
      },
    },
  });
  const roomId = typeof created === 'string' ? created : created.roomId;
  if (spaceId) {
    await session
      .call('backend_send_state', {
        roomId: spaceId,
        eventType: 'm.space.child',
        stateKey: roomId,
        content: { via: [domain], suggested: false },
      })
      .catch(() => undefined);
  }
  return roomId;
};

/** Turns an existing room into a Diddy Options room via `backend_room_state` + `backend_send_state`. */
export const adoptNativeOptionsRoom = async (
  session: NativeDiddySession,
  roomId: string,
  tagTopic: boolean
): Promise<void> => {
  const plEvents = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
    roomId,
    eventType: 'm.room.power_levels',
    stateKey: '',
  });
  const currentPl =
    Array.isArray(plEvents) && isRecord(plEvents[0]?.content)
      ? (plEvents[0].content as Record<string, unknown>)
      : undefined;
  if (!currentPl) {
    throw new Error("Could not read this room's permissions yet. Try again in a moment.");
  }
  const existingEvents = isRecord(currentPl.events) ? currentPl.events : {};
  const nextPl = {
    ...currentPl,
    events: {
      ...existingEvents,
      [PROFILE_EVENT]: 0,
      [BADGE_DEF_EVENT]: BADGE_STATE_LEVEL,
      [BADGE_AWARD_EVENT]: BADGE_STATE_LEVEL,
    },
  };
  await session.call('backend_send_state', {
    roomId,
    eventType: 'm.room.power_levels',
    stateKey: '',
    content: nextPl,
  });
  await session.call('backend_send_state', {
    roomId,
    eventType: OPTIONS_MARKER_EVENT,
    stateKey: '',
    content: { v: 1 },
  });
  if (tagTopic) {
    const topicEvents = await session
      .call<Array<Record<string, unknown>>>('backend_room_state', {
        roomId,
        eventType: 'm.room.topic',
        stateKey: '',
      })
      .catch(() => []);
    const topic =
      Array.isArray(topicEvents) &&
      isRecord(topicEvents[0]?.content) &&
      typeof topicEvents[0].content.topic === 'string'
        ? topicEvents[0].content.topic
        : '';
    if (!topic.includes(TOPIC_TAG)) {
      await session
        .call('backend_send_state', {
          roomId,
          eventType: 'm.room.topic',
          stateKey: '',
          content: { topic: `${topic} ${TOPIC_TAG}`.trim() },
        })
        .catch(() => undefined);
    }
  }
};

export const createNativeCustomBadge = async (
  session: NativeDiddySession,
  userId: string,
  optionsRooms: readonly NativeOptionsRoom[],
  def: Omit<BadgeDef, 'id' | 'createdBy' | 'global'>
): Promise<string> => {
  if (optionsRooms.length === 0) throw new Error('No Diddy Options room found.');
  const id = makeBadgeId(userId, Date.now(), Math.random().toString(36).slice(2, 6));
  const content: Record<string, unknown> = { ...def, createdBy: userId };
  await Promise.all(
    optionsRooms.map((room) => writeToOptionsRoom(session, room, BADGE_DEF_EVENT, content, id))
  );
  return id;
};

export const deleteNativeBadgeDef = async (
  session: NativeDiddySession,
  userId: string,
  optionsRooms: readonly NativeOptionsRoom[],
  badge: BadgeDef
): Promise<void> => {
  if (optionsRooms.length === 0) throw new Error('No Diddy Options room found.');
  if (badge.global || badge.createdBy !== userId) {
    throw new Error('Only the creator can delete this badge.');
  }
  await Promise.all(
    optionsRooms.map((room) => writeToOptionsRoom(session, room, BADGE_DEF_EVENT, {}, badge.id))
  );
};

export const awardNativeBadge = async (
  session: NativeDiddySession,
  userId: string,
  optionsRooms: readonly NativeOptionsRoom[],
  badgeId: string,
  targetUserId: string
): Promise<void> => {
  if (optionsRooms.length === 0) throw new Error('No Diddy Options room found.');
  const content: BadgeAward = { by: userId, at: Date.now() };
  const key = awardStateKey(badgeId, targetUserId);
  await Promise.all(
    optionsRooms.map((room) =>
      writeToOptionsRoom(
        session,
        room,
        BADGE_AWARD_EVENT,
        content as unknown as Record<string, unknown>,
        key
      )
    )
  );
};

export const revokeNativeBadge = async (
  session: NativeDiddySession,
  optionsRooms: readonly NativeOptionsRoom[],
  badgeId: string,
  targetUserId: string
): Promise<void> => {
  if (optionsRooms.length === 0) throw new Error('No Diddy Options room found.');
  const key = awardStateKey(badgeId, targetUserId);
  await Promise.all(
    optionsRooms.map((room) => writeToOptionsRoom(session, room, BADGE_AWARD_EVENT, {}, key))
  );
};
