/**
 * Mentions in the native composer: who is mentioned in the editor's content (`m.mentions`) and
 * which room members and rooms the `@` and `#` autocomplete offers. Pure TypeScript — the editor
 * nodes and the sidecar's member records are read through minimal structural types — and tested in
 * cinny/tests/nativeMentions.test.cjs.
 */

/** The shape of an editor node as far as mentions are concerned (`components/editor/slate.d.ts`). */
export type MentionNode = {
  type?: string;
  id?: string;
  name?: string;
  children?: MentionNode[];
};

const MENTION = 'mention';
const CODE_BLOCK = 'code-block';

const USER_ID = /^@[^:\s]+:\S+$/;
export const isMentionUserId = (id: string): boolean => USER_ID.test(id);

export type MentionData = { userIds: string[]; room: boolean };

/**
 * The users and the room mentioned in an editor's content. Mentions inside code blocks do not
 * count, nor does a mention of ourselves; each user is listed once, in order of appearance.
 */
export const collectMentions = (nodes: readonly MentionNode[], selfUserId: string): MentionData => {
  const users = new Set<string>();
  let room = false;
  const walk = (node: MentionNode) => {
    if (node.type === CODE_BLOCK) return;
    if (node.type === MENTION) {
      if (node.name === '@room') room = true;
      if (node.id && isMentionUserId(node.id) && node.id !== selfUserId) users.add(node.id);
      return;
    }
    node.children?.forEach(walk);
  };
  nodes.forEach(walk);
  return { userIds: [...users], room };
};

/** `m.mentions` of a message; `undefined` when nobody is mentioned. */
export const mentionContent = (
  data: MentionData,
  alsoUserIds: readonly string[] = []
): { user_ids?: string[]; room?: boolean } => {
  const ids = [...new Set([...data.userIds, ...alsoUserIds])];
  const result: { user_ids?: string[]; room?: boolean } = {};
  if (ids.length > 0) result.user_ids = ids;
  if (data.room) result.room = true;
  return result;
};

export type MentionMember = {
  userId: string;
  displayName?: string | null;
  membership?: string;
};

const ALLOWED_MEMBERSHIP = new Set(['join', 'invite', 'knock']);

const localPartOf = (userId: string): string => {
  const colon = userId.indexOf(':');
  return userId.slice(userId.startsWith('@') ? 1 : 0, colon === -1 ? undefined : colon);
};

const norm = (text: string): string => text.normalize('NFKD').toLowerCase();

/** Rank of a match: 0 prefix of a name, 1 inside a name, 2 inside the user id; `undefined` for none. */
const rankOf = (names: readonly string[], userId: string, query: string): number | undefined => {
  if (names.some((name) => norm(name).startsWith(query))) return 0;
  if (names.some((name) => norm(name).includes(query))) return 1;
  if (norm(userId).includes(query)) return 2;
  return undefined;
};

/**
 * The members the `@` autocomplete offers for `query` (the text after the `@`): joined, invited
 * or knocking members, name prefixes first, then names that contain it, then user ids. Without a
 * query the first `limit` members.
 */
export const searchMembers = <M extends MentionMember>(
  members: readonly M[],
  query: string,
  limit = 20
): M[] => {
  const allowed = members.filter(
    (member) => member.membership === undefined || ALLOWED_MEMBERSHIP.has(member.membership)
  );
  const q = norm(query.trim().replace(/^@/, ''));
  if (q === '') return allowed.slice(0, limit);
  const ranked: Array<{ member: M; rank: number; order: number }> = [];
  allowed.forEach((member, order) => {
    const names = [member.displayName ?? '', localPartOf(member.userId)].filter(Boolean);
    const rank = rankOf(names, member.userId, q);
    if (rank !== undefined) ranked.push({ member, rank, order });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return ranked.slice(0, limit).map((entry) => entry.member);
};

export type MentionRoom = {
  roomId: string;
  displayName?: string | null;
  name?: string | null;
  canonicalAlias?: string | null;
};

/** The name a room goes by in the autocomplete. */
export const mentionRoomName = (room: MentionRoom): string =>
  room.displayName || room.name || room.canonicalAlias || room.roomId;

/** The rooms the `#` autocomplete offers for `query`: by name or alias, prefixes first. */
export const searchRooms = <R extends MentionRoom>(
  rooms: readonly R[],
  query: string,
  limit = 20
): R[] => {
  const q = norm(query.trim().replace(/^#/, ''));
  if (q === '') return rooms.slice(0, limit);
  const ranked: Array<{ room: R; rank: number; order: number }> = [];
  rooms.forEach((room, order) => {
    const names = [mentionRoomName(room), room.canonicalAlias ?? ''].filter(Boolean);
    const rank = rankOf(names.map((n) => n.replace(/^#/, '')), room.roomId, q);
    if (rank !== undefined && rank < 2) ranked.push({ room, rank, order });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return ranked.slice(0, limit).map((entry) => entry.room);
};

/** The user id a typed `@name` stands for when no member matched: the name on our own server. */
export const guessUserId = (text: string, selfUserId: string): string => {
  const typed = text.replace(/^@/, '');
  if (isMentionUserId(`@${typed}`)) return `@${typed}`;
  const server = selfUserId.slice(selfUserId.indexOf(':') + 1);
  return `@${typed}${typed.endsWith(':') ? '' : ':'}${server}`;
};
