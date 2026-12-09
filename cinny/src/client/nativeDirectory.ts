/**
 * Message search, the public room directory, the user directory and the own profile on the
 * native desktop session (Rust sidecar, `rust-core/src/directory.rs`). Pure TypeScript over
 * `session.call`, so the unit tests (tests/nativeDirectory.test.cjs) run it against a fake.
 *
 * The server's `/search` cannot read end-to-end encrypted rooms: `searchableRoomIds` leaves them
 * out, and the page tells the user how many rooms that is.
 */
import { asNativeError } from './nativeBackendError';
import type {
  BackendDirectoryUser,
  BackendProfile,
  BackendPublicRoom,
  BackendPublicRoomsPage,
  BackendRoom,
  BackendSearchHit,
  BackendSearchPage,
} from './rustBackend';
import { checkAvatarFile } from '../app/plugins/diddy/avatar';
import { uploadNativeMedia } from './nativeMedia';

export type DirectorySession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

const run = async <T>(session: DirectorySession, cmd: string, args: Record<string, unknown>) => {
  try {
    return await session.call<T>(cmd, args);
  } catch (err) {
    throw asNativeError(err);
  }
};

/** The longest display name the Matrix specification allows, in UTF-8 bytes. */
export const MAX_DISPLAY_NAME_BYTES = 256;

/** The shortest term the pages send to the server; a single letter finds everything and nothing. */
export const MIN_USER_SEARCH_CHARS = 2;

export type SearchOptions = {
  term: string;
  roomIds?: readonly string[];
  senders?: readonly string[];
  order?: 'recent' | 'rank';
  limit?: number;
  nextBatch?: string | null;
};

export const searchNativeMessages = (
  session: DirectorySession,
  options: SearchOptions
): Promise<BackendSearchPage> =>
  run(session, 'backend_search_messages', {
    term: options.term.trim(),
    roomIds: options.roomIds && options.roomIds.length > 0 ? [...options.roomIds] : undefined,
    senders: options.senders && options.senders.length > 0 ? [...options.senders] : undefined,
    orderBy: options.order,
    limit: options.limit,
    nextBatch: options.nextBatch || undefined,
  });

/** Hits of one room, in the order the server found them. */
export type SearchGroup = { roomId: string; hits: BackendSearchHit[] };

/**
 * Groups hits by room (the room of the first hit leads) and keeps one hit per original event: an
 * edit and its original, or the same hit on two pages, show once.
 */
export const groupSearchHits = (
  hits: readonly BackendSearchHit[],
  seen: Set<string> = new Set()
): SearchGroup[] => {
  const groups: SearchGroup[] = [];
  const byRoom = new Map<string, SearchGroup>();
  hits.forEach((hit) => {
    if (!hit.roomId) return;
    const key = `${hit.roomId}\u0000${hit.originalEventId ?? hit.eventId ?? ''}`;
    if (hit.originalEventId || hit.eventId) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    let group = byRoom.get(hit.roomId);
    if (!group) {
      group = { roomId: hit.roomId, hits: [] };
      byRoom.set(hit.roomId, group);
      groups.push(group);
    }
    group.hits.push(hit);
  });
  return groups;
};

/** Appends a page of groups to the earlier ones; a room that is already there takes the new hits. */
export const appendSearchGroups = (
  groups: readonly SearchGroup[],
  more: readonly SearchGroup[]
): SearchGroup[] => {
  const merged = groups.map((group) => ({ ...group, hits: [...group.hits] }));
  more.forEach((group) => {
    const existing = merged.find((candidate) => candidate.roomId === group.roomId);
    if (existing) existing.hits.push(...group.hits);
    else merged.push({ ...group, hits: [...group.hits] });
  });
  return merged;
};

type SearchRoom = Pick<BackendRoom, 'roomId' | 'encrypted'>;

/** Room ids the server can search, and how many encrypted rooms it cannot. */
export const searchableRoomIds = (
  rooms: readonly SearchRoom[],
  scope?: ReadonlySet<string> | readonly string[]
): { roomIds: string[]; encrypted: number } => {
  const allowed = scope ? new Set(scope) : undefined;
  const roomIds: string[] = [];
  let encrypted = 0;
  rooms.forEach((room) => {
    if (allowed && !allowed.has(room.roomId)) return;
    if (room.encrypted) encrypted += 1;
    else roomIds.push(room.roomId);
  });
  return { roomIds, encrypted };
};

/** The words of a term as the server highlights them, for marking them in the shown text. */
export const highlightParts = (
  text: string,
  highlights: readonly string[]
): Array<{ text: string; match: boolean }> => {
  const words = Array.from(new Set(highlights.map((word) => word.trim()).filter(Boolean)));
  if (words.length === 0 || !text) return [{ text, match: false }];
  const escaped = words
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(${escaped.join('|')})`, 'giu');
  const parts: Array<{ text: string; match: boolean }> = [];
  let last = 0;
  text.replace(pattern, (match: string, _group: string, offset: number) => {
    if (offset > last) parts.push({ text: text.slice(last, offset), match: false });
    parts.push({ text: match, match: true });
    last = offset + match.length;
    return match;
  });
  if (last < text.length) parts.push({ text: text.slice(last), match: false });
  return parts.length > 0 ? parts : [{ text, match: false }];
};

// --- Public room directory ---------------------------------------------------------------

export type PublicRoomsQuery = { server?: string; filter?: string; limit?: number };

/** `matrix.org`, `@x:matrix.org`-free and without scheme or path; `undefined` for the own server. */
export const normalizeServerName = (input: string | undefined | null): string | undefined => {
  const value = (input ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  if (!value) return undefined;
  return /^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(value)
    ? value
    : undefined;
};

export const fetchNativePublicRooms = (
  session: DirectorySession,
  query: PublicRoomsQuery,
  since?: string | null
): Promise<BackendPublicRoomsPage> =>
  run(session, 'backend_public_rooms', {
    server: normalizeServerName(query.server),
    filter: query.filter?.trim() || undefined,
    since: since || undefined,
    limit: query.limit,
  });

/** Adds a page of directory rooms to the earlier ones without showing a room twice. */
export const mergePublicRooms = (
  rooms: readonly BackendPublicRoom[],
  more: readonly BackendPublicRoom[]
): BackendPublicRoom[] => {
  const seen = new Set(rooms.map((room) => room.roomId));
  const merged = [...rooms];
  more.forEach((room) => {
    if (seen.has(room.roomId)) return;
    seen.add(room.roomId);
    merged.push(room);
  });
  return merged;
};

/** What to join a directory room by: its alias when it has one (it carries the servers), else the id. */
export const publicRoomJoinTarget = (room: BackendPublicRoom): string =>
  room.canonicalAlias || room.roomId;

export const publicRoomTitle = (room: BackendPublicRoom): string =>
  room.name?.trim() || room.canonicalAlias || room.roomId;

/** Whether a directory room can be joined without an invite (the page then offers `Join`). */
export const publicRoomJoinable = (room: BackendPublicRoom): boolean =>
  room.joinRule === 'public' || room.joinRule === 'knock_restricted' || room.joinRule === 'restricted';

// --- Users ---------------------------------------------------------------------------------

const USER_ID_RE = /^@[^\s:@]+:[^\s:@]+(:\d{1,5})?$/;

export const isNativeUserId = (value: string): boolean => USER_ID_RE.test(value.trim());

export const searchNativeUsers = async (
  session: DirectorySession,
  term: string,
  limit?: number
): Promise<BackendDirectoryUser[]> => {
  const trimmed = term.trim();
  if (trimmed.length < MIN_USER_SEARCH_CHARS) return [];
  const answer = await run<{ results: BackendDirectoryUser[] }>(session, 'backend_search_users', {
    term: trimmed,
    limit,
  });
  return answer.results;
};

/**
 * The suggestions for a typed term: a typed full user id comes first (the directory often does not
 * know a user on another server), then the directory's answer without that id twice. `exclude`
 * leaves out people who are already in the room or who the account is.
 */
export const userSuggestions = (
  term: string,
  found: readonly BackendDirectoryUser[],
  exclude: ReadonlySet<string> = new Set()
): BackendDirectoryUser[] => {
  const typed = term.trim();
  const list: BackendDirectoryUser[] = [];
  const seen = new Set<string>();
  const add = (user: BackendDirectoryUser) => {
    if (seen.has(user.userId) || exclude.has(user.userId)) return;
    seen.add(user.userId);
    list.push(user);
  };
  if (isNativeUserId(typed)) {
    const match = found.find((user) => user.userId === typed);
    add(match ?? { userId: typed, displayName: null, avatarUrl: null });
  }
  found.forEach(add);
  return list;
};

// --- Own profile ---------------------------------------------------------------------------

export const getNativeProfile = (
  session: DirectorySession,
  userId: string
): Promise<BackendProfile> => run(session, 'backend_get_profile', { userId });

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The reason a display name cannot be saved, or `undefined` when it can. */
export const displayNameProblem = (name: string): 'empty' | 'tooLong' | undefined => {
  const trimmed = name.trim();
  if (!trimmed) return 'empty';
  if (byteLength(trimmed) > MAX_DISPLAY_NAME_BYTES) return 'tooLong';
  return undefined;
};

const ownProfileListeners = new WeakMap<object, Set<() => void>>();

/** Subscribe to local display-name / avatar changes saved via `nativeDirectory`. */
export const subscribeNativeOwnProfile = (session: object, listener: () => void): (() => void) => {
  let set = ownProfileListeners.get(session);
  if (!set) {
    set = new Set();
    ownProfileListeners.set(session, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
};

const emitNativeOwnProfile = (session: object): void => {
  ownProfileListeners.get(session)?.forEach((listener) => {
    try {
      listener();
    } catch {
      // ignore failing listener
    }
  });
};

export const setNativeDisplayName = async (
  session: DirectorySession,
  displayName: string
): Promise<string> => {
  const problem = displayNameProblem(displayName);
  if (problem) throw new Error(problem === 'empty' ? 'Enter a name.' : 'This name is too long.');
  const name = displayName.trim();
  await run<void>(session, 'backend_set_profile', { displayName: name });
  emitNativeOwnProfile(session);
  return name;
};

/**
 * Uploads a picture as it is (a GIF keeps moving) through the native media upload and makes it the
 * avatar. Resolves to the new `mxc://` URI.
 */
export const uploadNativeProfileAvatar = async (
  session: DirectorySession,
  file: Blob,
  maxBytes?: number
): Promise<string> => {
  const check = checkAvatarFile(file, maxBytes);
  if (!check.ok) throw new Error(check.error);
  const source = await uploadNativeMedia(session, file, { encrypt: false });
  if (!('url' in source) || typeof source.url !== 'string' || !source.url) {
    throw new Error('The upload did not return a picture address.');
  }
  await run<void>(session, 'backend_set_profile', { avatarUrl: source.url });
  emitNativeOwnProfile(session);
  return source.url;
};

export const removeNativeProfileAvatar = async (session: DirectorySession): Promise<void> => {
  await run<void>(session, 'backend_set_profile', { avatarUrl: null });
  emitNativeOwnProfile(session);
};

// --- Search scope ----------------------------------------------------------------------------

/** The joined rooms below a space, spaces inside it included; the spaces themselves are left out. */
export const spaceDescendantRoomIds = (
  spaceId: string,
  childrenBySpace: Readonly<Record<string, ReadonlyArray<{ roomId: string }>>>,
  roomsById: Readonly<Record<string, Pick<BackendRoom, 'isSpace'>>>
): string[] => {
  const rooms: string[] = [];
  const visited = new Set<string>([spaceId]);
  const queue = [spaceId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    (childrenBySpace[current] ?? []).forEach((child) => {
      const room = roomsById[child.roomId];
      if (!room || visited.has(child.roomId)) return;
      visited.add(child.roomId);
      if (room.isSpace) queue.push(child.roomId);
      else rooms.push(child.roomId);
    });
  }
  return rooms;
};
