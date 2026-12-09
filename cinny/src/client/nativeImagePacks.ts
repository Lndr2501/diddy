/**
 * Custom emoji and sticker packs on the native session: the data the composer's emoji board,
 * `:shortcode:` autocomplete and Settings > Emojis & Stickers need, read and written through
 * the sidecar's account-data and room-state commands (no matrix-js-sdk). The packs follow
 * MSC2545 (`im.ponies.*`), as the JS client reads them: the user's own pack, the packs of the
 * open room, and the rooms the user enabled for all rooms (`im.ponies.emote_rooms`). Tested in
 * cinny/tests/nativeImagePacks.test.cjs.
 *
 * A source that cannot be read (a room we left, a server error) is left out; it never fails the
 * rest.
 */

export type NativePackSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export const USER_PACK_TYPE = 'im.ponies.user_emotes';
export const ROOM_PACK_TYPE = 'im.ponies.room_emotes';
export const GLOBAL_PACKS_TYPE = 'im.ponies.emote_rooms';

/** Most global rooms read, so a long list cannot start hundreds of requests. */
export const MAX_GLOBAL_PACK_ROOMS = 30;

/** Most joined rooms scanned when discovering room packs in Settings > Emojis & Stickers. */
export const MAX_DISCOVER_PACK_ROOMS = 50;

export type NativePackAddress = {
  roomId: string;
  stateKey: string;
};

export type NativePackSource = {
  /** The user id for the personal pack, otherwise `roomId` or `roomId|stateKey` for a second pack. */
  id: string;
  kind: 'user' | 'room';
  roomId?: string;
  stateKey?: string;
  /** `im.ponies.*` content: `pack` (meta) and `images`. */
  content: Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasImages = (content: unknown): content is Record<string, unknown> =>
  isRecord(content) && isRecord(content.images) && Object.keys(content.images).length > 0;

const isDefinedPack = (content: unknown): content is Record<string, unknown> =>
  isRecord(content) && (content.pack !== undefined || content.images !== undefined);

const roomPacks = async (
  session: NativePackSession,
  roomId: string,
  stateKey?: string,
  includeEmpty = false
): Promise<NativePackSource[]> => {
  const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
    roomId,
    eventType: ROOM_PACK_TYPE,
    ...(stateKey === undefined ? {} : { stateKey }),
  });
  const result: NativePackSource[] = [];
  (Array.isArray(events) ? events : []).forEach((event) => {
    if (!isRecord(event)) return;
    const valid = includeEmpty ? isDefinedPack(event.content) : hasImages(event.content);
    if (!valid) return;
    const key = typeof event.state_key === 'string' ? event.state_key : stateKey ?? '';
    result.push({
      id: key === '' ? roomId : `${roomId}|${key}`,
      kind: 'room',
      roomId,
      stateKey: key,
      content: event.content as Record<string, unknown>,
    });
  });
  return result;
};

/** Reads the packs relevant for a room, personal first, then the room's, then the global ones. */
export const loadNativePacks = async (
  session: NativePackSession,
  userId: string,
  roomId: string
): Promise<NativePackSource[]> => {
  const settled = async <T>(promise: Promise<T>): Promise<T | undefined> =>
    promise.catch(() => undefined);

  const [personal, current, global] = await Promise.all([
    settled(
      session.call<Record<string, unknown> | null>('backend_get_account_data', {
        eventType: USER_PACK_TYPE,
      })
    ),
    settled(roomPacks(session, roomId)),
    settled(
      session.call<Record<string, unknown> | null>('backend_get_account_data', {
        eventType: GLOBAL_PACKS_TYPE,
      })
    ),
  ]);

  const result: NativePackSource[] = [];
  if (hasImages(personal)) result.push({ id: userId, kind: 'user', content: personal });
  result.push(...(current ?? []));

  const rooms = isRecord(global) && isRecord(global.rooms) ? global.rooms : {};
  const wanted: Array<{ roomId: string; stateKey: string }> = [];
  Object.entries(rooms).forEach(([id, keys]) => {
    if (id === roomId || !isRecord(keys)) return;
    Object.keys(keys).forEach((stateKey) => wanted.push({ roomId: id, stateKey }));
  });
  const more = await Promise.all(
    wanted
      .slice(0, MAX_GLOBAL_PACK_ROOMS)
      .map((entry) => settled(roomPacks(session, entry.roomId, entry.stateKey)))
  );
  more.forEach((packs) => result.push(...(packs ?? [])));

  // A pack that is the open room's and also enabled globally shows once.
  const seen = new Set<string>();
  return result.filter((pack) => {
    if (seen.has(pack.id)) return false;
    seen.add(pack.id);
    return true;
  });
};

/** Loads all non-deleted room packs across a list of joined rooms (bounded). */
export const loadNativeRoomPacksForRooms = async (
  session: NativePackSession,
  roomIds: readonly string[],
  limit = MAX_DISCOVER_PACK_ROOMS
): Promise<NativePackSource[]> => {
  const unique = Array.from(new Set(roomIds)).slice(0, limit);
  const batches = await Promise.all(
    unique.map((id) => roomPacks(session, id, undefined, true).catch(() => []))
  );
  return batches.flat();
};

/** Loads a single room pack by room id and state key, or null when missing / deleted. */
export const loadNativeRoomPack = async (
  session: NativePackSession,
  roomId: string,
  stateKey: string
): Promise<NativePackSource | null> => {
  const packs = await roomPacks(session, roomId, stateKey, true).catch(() => []);
  return packs.find((p) => p.stateKey === stateKey) ?? packs[0] ?? null;
};

/** Writes a room's custom emoji/sticker pack state event (`im.ponies.room_emotes`). */
export const saveNativeRoomPack = async (
  session: NativePackSession,
  roomId: string,
  stateKey: string,
  content: Record<string, unknown>
): Promise<void> => {
  await session.call('backend_send_state', {
    roomId,
    eventType: ROOM_PACK_TYPE,
    stateKey,
    content,
  });
};

/** Writes the user's personal emoji/sticker pack (`im.ponies.user_emotes`). */
export const saveNativeUserPack = async (
  session: NativePackSession,
  content: Record<string, unknown>
): Promise<void> => {
  await session.call('backend_set_account_data', {
    eventType: USER_PACK_TYPE,
    content,
  });
};

/** Applies additions and removals to an `im.ponies.emote_rooms` account-data object (pure). */
export const buildUpdatedGlobalPacksContent = (
  current: unknown,
  add: readonly NativePackAddress[],
  remove: readonly NativePackAddress[]
): { rooms: Record<string, Record<string, Record<string, never>>> } => {
  const nextRooms: Record<string, Record<string, Record<string, never>>> = {};
  const existing = isRecord(current) && isRecord(current.rooms) ? current.rooms : {};
  Object.entries(existing).forEach(([roomId, keys]) => {
    if (!isRecord(keys)) return;
    const copy: Record<string, Record<string, never>> = {};
    Object.keys(keys).forEach((stateKey) => {
      if (isRecord(keys[stateKey])) copy[stateKey] = {};
    });
    if (Object.keys(copy).length > 0) nextRooms[roomId] = copy;
  });

  add.forEach((addr) => {
    if (!nextRooms[addr.roomId]) nextRooms[addr.roomId] = {};
    nextRooms[addr.roomId][addr.stateKey] = {};
  });

  remove.forEach((addr) => {
    if (nextRooms[addr.roomId] && addr.stateKey in nextRooms[addr.roomId]) {
      delete nextRooms[addr.roomId][addr.stateKey];
      if (Object.keys(nextRooms[addr.roomId]).length === 0) {
        delete nextRooms[addr.roomId];
      }
    }
  });

  return { rooms: nextRooms };
};

/** Extracts global pack addresses enabled in `im.ponies.emote_rooms`. */
export const parseGlobalPackAddresses = (content: unknown): NativePackAddress[] => {
  if (!isRecord(content) || !isRecord(content.rooms)) return [];
  const addresses: NativePackAddress[] = [];
  Object.entries(content.rooms).forEach(([roomId, keys]) => {
    if (!isRecord(keys)) return;
    Object.entries(keys).forEach(([stateKey, value]) => {
      if (value) addresses.push({ roomId, stateKey });
    });
  });
  return addresses;
};

/** Updates `im.ponies.emote_rooms` on the server with additions and removals. */
export const saveNativeGlobalPacks = async (
  session: NativePackSession,
  add: readonly NativePackAddress[],
  remove: readonly NativePackAddress[]
): Promise<{ rooms: Record<string, Record<string, Record<string, never>>> }> => {
  const current = await session
    .call<Record<string, unknown> | null>('backend_get_account_data', {
      eventType: GLOBAL_PACKS_TYPE,
    })
    .catch(() => null);
  const updated = buildUpdatedGlobalPacksContent(current, add, remove);
  await session.call('backend_set_account_data', {
    eventType: GLOBAL_PACKS_TYPE,
    content: updated,
  });
  return updated;
};

/**
 * Checks whether `userId` may write `im.ponies.room_emotes` state in `roomId`, reading
 * `m.room.create` and `m.room.power_levels` through the sidecar.
 */
export const canEditNativeRoomPack = async (
  session: NativePackSession,
  roomId: string,
  userId: string
): Promise<boolean> => {
  if (!userId) return false;
  const [createEvents, plEvents] = await Promise.all([
    session
      .call<Array<Record<string, unknown>>>('backend_room_state', {
        roomId,
        eventType: 'm.room.create',
        stateKey: '',
      })
      .catch(() => []),
    session
      .call<Array<Record<string, unknown>>>('backend_room_state', {
        roomId,
        eventType: 'm.room.power_levels',
        stateKey: '',
      })
      .catch(() => []),
  ]);

  const createEv = Array.isArray(createEvents) ? createEvents[0] : undefined;
  if (isRecord(createEv)) {
    const content = isRecord(createEv.content) ? createEv.content : undefined;
    const version = typeof content?.room_version === 'string' ? content.room_version : '1';
    const numVer = Number.parseInt(version, 10);
    const hasCreators = (Number.isFinite(numVer) && numVer >= 12) || version === 'org.matrix.hydra.11';
    if (hasCreators) {
      if (createEv.sender === userId) return true;
      const extra = content?.additional_creators;
      if (Array.isArray(extra) && extra.includes(userId)) return true;
    }
  }

  const plEv = Array.isArray(plEvents) ? plEvents[0] : undefined;
  const pl = isRecord(plEv) && isRecord(plEv.content) ? plEv.content : {};
  const users = isRecord(pl.users) ? pl.users : {};
  const events = isRecord(pl.events) ? pl.events : {};
  const userDefault = typeof pl.users_default === 'number' ? pl.users_default : 0;
  const stateDefault = typeof pl.state_default === 'number' ? pl.state_default : 50;
  const userLevel = typeof users[userId] === 'number' ? (users[userId] as number) : userDefault;
  const needed =
    typeof events[ROOM_PACK_TYPE] === 'number'
      ? (events[ROOM_PACK_TYPE] as number)
      : stateDefault;
  return userLevel >= needed;
};
