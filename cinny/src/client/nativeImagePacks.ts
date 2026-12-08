/**
 * Custom emoji and sticker packs on the native session: the data the composer's emoji board and
 * `:shortcode:` autocomplete need, read through the sidecar's account-data and room-state
 * commands (no matrix-js-sdk). The packs follow MSC2545 (`im.ponies.*`), as the JS client reads
 * them: the user's own pack, the packs of the open room, and the rooms the user enabled for all
 * rooms (`im.ponies.emote_rooms`). Tested in cinny/tests/nativeImagePacks.test.cjs.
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

const roomPacks = async (
  session: NativePackSession,
  roomId: string,
  stateKey?: string
): Promise<NativePackSource[]> => {
  const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
    roomId,
    eventType: ROOM_PACK_TYPE,
    ...(stateKey === undefined ? {} : { stateKey }),
  });
  const result: NativePackSource[] = [];
  (Array.isArray(events) ? events : []).forEach((event) => {
    if (!isRecord(event) || !hasImages(event.content)) return;
    const key = typeof event.state_key === 'string' ? event.state_key : (stateKey ?? '');
    result.push({
      id: key === '' ? roomId : `${roomId}|${key}`,
      kind: 'room',
      roomId,
      stateKey: key,
      content: event.content,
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
