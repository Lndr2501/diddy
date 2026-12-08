/**
 * Native desktop room-list store (issues #297, #300): fed by `backend_rooms`,
 * `backend_invites`, space child state (`m.space.child`), account data
 * (`m.direct`, `m.tag`, `in.cinny.spaces`), and live sync deltas from
 * `NativeSession`. Pure TypeScript — no React, no `matrix-js-sdk` runtime
 * imports, no Tauri imports — so it can be unit-tested in plain Node
 * (`cinny/tests/nativeRoomListStore.test.cjs`).
 */
import type { BackendRoomEphemeral } from './backendSyncLoop';
import type { BackendCapabilities, MatrixBackendEvent } from './matrixBackendContract';
import type { SessionIdentity } from './matrixSession';
import type {
  BackendCreateRoomOptions,
  BackendInvite,
  BackendMessage,
  BackendReceiptType,
  BackendRoom,
} from './rustBackend';

/** The structural slice of `NativeSession` that the room-list store uses. */
export type NativeRoomListSession = {
  readonly capabilities?: BackendCapabilities;
  identity(): SessionIdentity | undefined;
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
};

/** One `m.space.child` relationship on a joined space. */
export type NativeSpaceChild = {
  roomId: string;
  via: string[];
  order?: string;
  suggested?: boolean;
  autoJoin?: boolean;
  ts: number;
};

/** Unread counts for one room or aggregated across a space's descendant rooms. */
export type NativeUnread = {
  total: number;
  highlight: number;
  from: ReadonlySet<string> | null;
};

/** Item in a flattened joined space hierarchy (matches `useSpaceJoinedHierarchy`). */
export type NativeHierarchyItemSpace = {
  roomId: string;
  content: { via: string[]; order?: string; suggested?: boolean; auto_join?: boolean };
  ts: number;
  space: true;
  parentId?: string;
};

export type NativeHierarchyItemRoom = {
  roomId: string;
  content: { via: string[]; order?: string; suggested?: boolean; auto_join?: boolean };
  ts: number;
  parentId: string;
};

export type NativeHierarchyItem = NativeHierarchyItemSpace | NativeHierarchyItemRoom;

export type NativeRoomListState = {
  loaded: boolean;
  roomsById: Readonly<Record<string, BackendRoom>>;
  invitesById: Readonly<Record<string, BackendInvite>>;
  mDirectContent: Readonly<Record<string, string[]>>;
  directRoomIds: ReadonlySet<string>;
  favouriteRoomIds: ReadonlySet<string>;
  spaceChildrenBySpace: Readonly<Record<string, readonly NativeSpaceChild[]>>;
  roomToParents: ReadonlyMap<string, ReadonlySet<string>>;
  unreadByRoom: ReadonlyMap<string, NativeUnread>;
  activityTsByRoom: Readonly<Record<string, number>>;
  activityTick: number;
  cinnySpacesContent: Record<string, unknown> | null;
  /** All joined room IDs. */
  roomIds: readonly string[];
  /** All joined space IDs. */
  spaceIds: readonly string[];
  /** Top-level spaces (not children of any joined space). */
  orphanSpaceIds: readonly string[];
  /** Joined non-direct, non-space orphan rooms (sorted A-Z). */
  homeRoomIds: readonly string[];
  /** Joined direct messages (sorted by activity, most recent first). */
  directIds: readonly string[];
  /** Joined non-direct, non-space favourite rooms (sorted A-Z). */
  favouriteHomeRoomIds: readonly string[];
  /** Joined direct-message favourite rooms (sorted by activity, most recent first). */
  favouriteDirectRoomIds: readonly string[];
  /** Pending invite room IDs. */
  inviteIds: readonly string[];
  /** Currently typing user IDs per room (from ephemeral sync deltas). */
  typingByRoom: Readonly<Record<string, readonly string[]>>;
};

export type NativeRefreshOptions = {
  rooms?: boolean;
  invites?: boolean;
  accountData?: boolean;
  spaceIds?: string[];
  loadTags?: boolean;
};

export type NativeRoomListStoreOptions = {
  now?: () => number;
  /** Concurrency limit for initial per-room `m.tag` reads (default 6). */
  tagConcurrency?: number;
};

const M_DIRECT = 'm.direct';
const M_TAG = 'm.tag';
const M_FAVOURITE = 'm.favourite';
const M_SPACE_CHILD = 'm.space.child';
const IN_CINNY_SPACES = 'in.cinny.spaces';

/** Display title for a room summary, matching Cinny's fallback chain. */
export const roomDisplayName = (room: BackendRoom): string =>
  room.displayName || room.name || room.canonicalAlias || room.roomId;

/** Display title for an invite summary. */
export const inviteDisplayName = (invite: BackendInvite): string =>
  invite.displayName || invite.inviter || invite.roomId;

/** Case-insensitive A-Z room name comparator that ignores `#` (matches `factoryRoomIdByAtoZ`). */
export const compareRoomNameAtoZ = (
  a: BackendRoom | undefined,
  b: BackendRoom | undefined
): number => {
  const aName = (a ? roomDisplayName(a) : '').replace(/#/g, '').toLowerCase();
  const bName = (b ? roomDisplayName(b) : '').replace(/#/g, '').toLowerCase();
  if (aName < bName) return -1;
  if (aName > bName) return 1;
  return 0;
};

/** Most-recently-active-first comparator with deterministic A-Z tie-breaker. */
export const compareRoomActivity = (
  aId: string,
  bId: string,
  activityTs: Readonly<Record<string, number>>,
  roomsById: Readonly<Record<string, BackendRoom>>
): number => {
  const aTs = activityTs[aId] ?? Number.MIN_SAFE_INTEGER;
  const bTs = activityTs[bId] ?? Number.MIN_SAFE_INTEGER;
  if (bTs !== aTs) return bTs - aTs;
  return compareRoomNameAtoZ(roomsById[aId], roomsById[bId]);
};

const byOrderKey = (a: string | undefined, b: string | undefined): number => {
  if (!a && !b) return 0;
  if (!b) return -1;
  if (!a) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};

/** Parses raw `m.direct` account data into a clean `userId -> roomId[]` map. */
export const parseMDirectContent = (
  content: Record<string, unknown> | null | undefined
): Record<string, string[]> => {
  const out: Record<string, string[]> = Object.create(null);
  if (!content || typeof content !== 'object') return out;
  Object.keys(content).forEach((userId) => {
    const raw = content[userId];
    if (!Array.isArray(raw)) return;
    const ids = raw.filter((id): id is string => typeof id === 'string');
    if (ids.length > 0) out[userId] = ids;
  });
  return out;
};

/** Collects every room ID referenced in `m.direct`. */
export const directRoomIdsFromMDirect = (
  mDirectContent: Readonly<Record<string, string[]>>
): Set<string> => {
  const set = new Set<string>();
  Object.values(mDirectContent).forEach((ids) => {
    ids.forEach((id) => set.add(id));
  });
  return set;
};

/** Returns a new `m.direct` object with `roomId` associated exclusively with `userId`. */
export const addRoomToMDirectContent = (
  current: Readonly<Record<string, string[]>>,
  roomId: string,
  userId: string
): Record<string, string[]> => {
  const next: Record<string, string[]> = {};
  Object.keys(current).forEach((targetUserId) => {
    const list = current[targetUserId].filter((id) =>
      targetUserId === userId ? true : id !== roomId
    );
    if (list.length > 0) next[targetUserId] = list;
  });
  const userRooms = next[userId] ? [...next[userId]] : [];
  if (!userRooms.includes(roomId)) userRooms.push(roomId);
  next[userId] = userRooms;
  return next;
};

/** Parses raw `m.space.child` state events returned by `backend_room_state`. */
export const parseSpaceChildEvents = (
  events: ReadonlyArray<Record<string, unknown>>
): NativeSpaceChild[] => {
  const children: NativeSpaceChild[] = [];
  events.forEach((event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type !== undefined && event.type !== M_SPACE_CHILD) return;
    const stateKey = event.state_key;
    if (typeof stateKey !== 'string' || !stateKey.startsWith('!')) return;
    const content = event.content as Record<string, unknown> | undefined;
    if (!content || typeof content !== 'object' || !Array.isArray(content.via)) return;
    const via = content.via.filter((v): v is string => typeof v === 'string');
    const order = typeof content.order === 'string' ? content.order : undefined;
    const suggested = typeof content.suggested === 'boolean' ? content.suggested : undefined;
    const autoJoin = typeof content.auto_join === 'boolean' ? content.auto_join : undefined;
    const ts = typeof event.origin_server_ts === 'number' ? event.origin_server_ts : 0;
    children.push({ roomId: stateKey, via, order, suggested, autoJoin, ts });
  });
  return children;
};

/** Computes all ancestor space IDs for `roomId` (cycle-safe, excludes `roomId`). */
export const getAllAncestors = (
  roomToParents: ReadonlyMap<string, ReadonlySet<string>>,
  roomId: string
): Set<string> => {
  const ancestors = new Set<string>();
  const visit = (id: string) => {
    if (ancestors.has(id)) return;
    ancestors.add(id);
    roomToParents.get(id)?.forEach((parentId) => visit(parentId));
  };
  visit(roomId);
  ancestors.delete(roomId);
  return ancestors;
};

/**
 * Builds the `childRoomId -> Set<parentSpaceId>` map across joined spaces,
 * ignoring cycles (matches `mapParentWithChildren` in `utils/room.ts`).
 */
export const buildRoomToParents = (
  spaceIds: readonly string[],
  spaceChildrenBySpace: Readonly<Record<string, readonly NativeSpaceChild[]>>
): Map<string, Set<string>> => {
  const map = new Map<string, Set<string>>();
  spaceIds.forEach((spaceId) => {
    const children = spaceChildrenBySpace[spaceId];
    if (!children || children.length === 0) return;
    const spaceAncestors = getAllAncestors(map, spaceId);
    children.forEach(({ roomId: childId }) => {
      if (childId === spaceId || spaceAncestors.has(childId)) return;
      let parents = map.get(childId);
      if (!parents) {
        parents = new Set();
        map.set(childId, parents);
      }
      parents.add(spaceId);
    });
  });
  return map;
};

/**
 * Computes unread & highlight counts per room and aggregates them up to
 * ancestor spaces (matching `roomToUnread.ts`).
 */
export const computeUnreadMap = (
  roomsById: Readonly<Record<string, BackendRoom>>,
  roomToParents: ReadonlyMap<string, ReadonlySet<string>>,
  locallyReadRooms?: ReadonlySet<string>
): Map<string, NativeUnread> => {
  const unreadMap = new Map<string, { total: number; highlight: number; from: Set<string> | null }>();

  Object.values(roomsById).forEach((room) => {
    if (room.isSpace) return;
    if (locallyReadRooms?.has(room.roomId)) return;
    const total = room.notifications ?? 0;
    const highlight = room.highlights ?? 0;
    if (total <= 0 && highlight <= 0) return;

    unreadMap.set(room.roomId, { total, highlight, from: null });

    const ancestors = getAllAncestors(roomToParents, room.roomId);
    ancestors.forEach((parentId) => {
      const existing = unreadMap.get(parentId);
      if (existing) {
        existing.total += total;
        existing.highlight += highlight;
        if (existing.from) existing.from.add(room.roomId);
        else existing.from = new Set([room.roomId]);
      } else {
        unreadMap.set(parentId, {
          total,
          highlight,
          from: new Set([room.roomId]),
        });
      }
    });
  });

  return unreadMap;
};

/**
 * Builds the flattened joined hierarchy for a space (root + subspaces + rooms),
 * matching `useSpaceJoinedHierarchy` in `cinny/src/app/hooks/useSpaceHierarchy.ts`.
 */
export const buildSpaceJoinedHierarchy = (
  rootSpaceId: string,
  state: Pick<NativeRoomListState, 'roomsById' | 'spaceChildrenBySpace' | 'activityTsByRoom'>,
  excludeRoom: (parentId: string, roomId: string) => boolean,
  sortByActivity: (spaceId: string) => boolean
): NativeHierarchyItem[] => {
  const { roomsById, spaceChildrenBySpace, activityTsByRoom } = state;
  const rootItem: NativeHierarchyItemSpace = {
    roomId: rootSpaceId,
    content: { via: [] },
    ts: 0,
    space: true,
  };

  const visitedSpaces = new Set<string>();
  const collectedSpaces: NativeHierarchyItemSpace[] = [];

  const collectSpaces = (spaceItem: NativeHierarchyItemSpace) => {
    if (visitedSpaces.has(spaceItem.roomId)) return;
    visitedSpaces.add(spaceItem.roomId);
    collectedSpaces.push(spaceItem);
    const children = spaceChildrenBySpace[spaceItem.roomId] ?? [];
    children.forEach((child) => {
      const target = roomsById[child.roomId];
      if (!target || !target.isSpace) return;
      collectSpaces({
        roomId: child.roomId,
        content: {
          via: child.via,
          order: child.order,
          suggested: child.suggested,
          auto_join: child.autoJoin,
        },
        ts: child.ts,
        space: true,
        parentId: spaceItem.roomId,
      });
    });
  };

  collectSpaces(rootItem);

  const orderedSpaces: NativeHierarchyItemSpace[] = [
    rootItem,
    ...collectedSpaces
      .filter((item) => item.roomId !== rootSpaceId)
      .sort((a, b) => a.ts - b.ts)
      .sort((a, b) => byOrderKey(a.content.order, b.content.order)),
  ];

  const hierarchy: NativeHierarchyItem[] = [];
  orderedSpaces.forEach((spaceItem) => {
    const space = roomsById[spaceItem.roomId];
    if (!space) return;
    const children = spaceChildrenBySpace[spaceItem.roomId] ?? [];
    const joinedChildRooms = children.filter((child) => {
      const target = roomsById[child.roomId];
      return !!target && !target.isSpace;
    });
    if (joinedChildRooms.length === 0) return;

    const visibleChildren: NativeHierarchyItemRoom[] = [];
    joinedChildRooms.forEach((child) => {
      if (excludeRoom(spaceItem.roomId, child.roomId)) return;
      visibleChildren.push({
        roomId: child.roomId,
        content: {
          via: child.via,
          order: child.order,
          suggested: child.suggested,
          auto_join: child.autoJoin,
        },
        ts: child.ts,
        parentId: spaceItem.roomId,
      });
    });

    if (sortByActivity(spaceItem.roomId)) {
      visibleChildren.sort((a, b) =>
        compareRoomActivity(a.roomId, b.roomId, activityTsByRoom, roomsById)
      );
    } else {
      visibleChildren
        .sort((a, b) => a.ts - b.ts)
        .sort((a, b) => byOrderKey(a.content.order, b.content.order));
    }

    hierarchy.push(spaceItem, ...visibleChildren);
  });

  return hierarchy;
};

/** Resolves a canonical `#alias:server` to its joined room ID. */
export const resolveRoomIdFromAlias = (
  roomsById: Readonly<Record<string, BackendRoom>>,
  alias: string
): string | undefined => {
  const match = Object.values(roomsById).find((room) => room.canonicalAlias === alias);
  return match?.roomId;
};

/**
 * The room id a room route points at: an id stays as it is, a `#alias:server` becomes the
 * joined room that has it as canonical alias (`undefined` while the room list has none).
 */
export const resolveRouteRoomId = (
  roomsById: Readonly<Record<string, BackendRoom>>,
  roomIdOrAlias: string
): string | undefined =>
  roomIdOrAlias.startsWith('#') ? resolveRoomIdFromAlias(roomsById, roomIdOrAlias) : roomIdOrAlias;

/** Returns a room's canonical alias if unique among joined rooms, else its room ID. */
export const canonicalAliasOrRoomId = (
  roomsById: Readonly<Record<string, BackendRoom>>,
  roomId: string
): string => {
  const room = roomsById[roomId];
  if (!room?.canonicalAlias) return roomId;
  const resolved = resolveRoomIdFromAlias(roomsById, room.canonicalAlias);
  return resolved === roomId ? room.canonicalAlias : roomId;
};

/** Finds an existing joined DM room with `userId` from `m.direct`. */
export const findDmRoomForUser = (
  mDirectContent: Readonly<Record<string, string[]>>,
  roomsById: Readonly<Record<string, BackendRoom>>,
  userId: string
): string | undefined => {
  const candidates = mDirectContent[userId];
  if (!candidates) return undefined;
  return candidates.find((roomId) => {
    const room = roomsById[roomId];
    return !!room && !room.isSpace;
  });
};

const extractServerName = (mxId: string | undefined): string | undefined => {
  if (!mxId) return undefined;
  const colon = mxId.indexOf(':');
  if (colon <= 0 || colon === mxId.length - 1) return undefined;
  return mxId.slice(colon + 1);
};

const hasFavouriteTag = (content: Record<string, unknown> | null | undefined): boolean => {
  if (!content || typeof content !== 'object') return false;
  const tags = content.tags as Record<string, unknown> | undefined;
  return !!tags && typeof tags === 'object' && tags[M_FAVOURITE] !== undefined;
};

const deriveState = (input: {
  loaded: boolean;
  roomsById: Record<string, BackendRoom>;
  invitesById: Record<string, BackendInvite>;
  mDirectContent: Record<string, string[]>;
  favouriteRoomIds: Set<string>;
  spaceChildrenBySpace: Record<string, readonly NativeSpaceChild[]>;
  activityTsByRoom: Record<string, number>;
  activityTick: number;
  cinnySpacesContent: Record<string, unknown> | null;
  locallyReadRooms: Set<string>;
  typingByRoom: Record<string, readonly string[]>;
}): NativeRoomListState => {
  const {
    loaded,
    roomsById,
    invitesById,
    mDirectContent,
    favouriteRoomIds,
    spaceChildrenBySpace,
    activityTsByRoom,
    activityTick,
    cinnySpacesContent,
    locallyReadRooms,
    typingByRoom,
  } = input;

  const rooms = Object.values(roomsById);
  const roomIds = rooms.map((r) => r.roomId);
  const spaceIds = rooms.filter((r) => !!r.isSpace).map((r) => r.roomId);

  const directRoomIds = directRoomIdsFromMDirect(mDirectContent);
  rooms.forEach((room) => {
    if (room.isDirect && !room.isSpace) {
      directRoomIds.add(room.roomId);
    }
  });

  const roomToParents = buildRoomToParents(spaceIds, spaceChildrenBySpace);
  const orphanSpaceIds = spaceIds.filter((id) => !roomToParents.has(id));

  const homeRoomIds = rooms
    .filter(
      (room) => !room.isSpace && !directRoomIds.has(room.roomId) && !roomToParents.has(room.roomId)
    )
    .map((room) => room.roomId)
    .sort((a, b) => compareRoomNameAtoZ(roomsById[a], roomsById[b]));

  const directIds = rooms
    .filter((room) => !room.isSpace && directRoomIds.has(room.roomId))
    .map((room) => room.roomId)
    .sort((a, b) => compareRoomActivity(a, b, activityTsByRoom, roomsById));

  const favouriteHomeRoomIds = rooms
    .filter(
      (room) =>
        !room.isSpace && !directRoomIds.has(room.roomId) && favouriteRoomIds.has(room.roomId)
    )
    .map((room) => room.roomId)
    .sort((a, b) => compareRoomNameAtoZ(roomsById[a], roomsById[b]));

  const favouriteDirectRoomIds = rooms
    .filter(
      (room) =>
        !room.isSpace && directRoomIds.has(room.roomId) && favouriteRoomIds.has(room.roomId)
    )
    .map((room) => room.roomId)
    .sort((a, b) => compareRoomActivity(a, b, activityTsByRoom, roomsById));

  const inviteIds = Object.keys(invitesById);
  const unreadByRoom = computeUnreadMap(roomsById, roomToParents, locallyReadRooms);

  return {
    loaded,
    roomsById: { ...roomsById },
    invitesById: { ...invitesById },
    mDirectContent: { ...mDirectContent },
    directRoomIds,
    favouriteRoomIds: new Set(favouriteRoomIds),
    spaceChildrenBySpace: { ...spaceChildrenBySpace },
    roomToParents,
    unreadByRoom,
    activityTsByRoom: { ...activityTsByRoom },
    activityTick,
    cinnySpacesContent,
    roomIds,
    spaceIds,
    orphanSpaceIds,
    homeRoomIds,
    directIds,
    favouriteHomeRoomIds,
    favouriteDirectRoomIds,
    inviteIds,
    typingByRoom: { ...typingByRoom },
  };
};

export class NativeRoomListStore {
  private readonly session: NativeRoomListSession;

  private readonly now: () => number;

  private readonly tagConcurrency: number;

  private readonly listeners = new Set<(state: NativeRoomListState) => void>();

  private readonly unsubscribe: () => void;

  private disposed = false;

  private loaded = false;

  private roomsById: Record<string, BackendRoom> = Object.create(null);

  private invitesById: Record<string, BackendInvite> = Object.create(null);

  private mDirectContent: Record<string, string[]> = Object.create(null);

  private favouriteRoomIds = new Set<string>();

  private checkedTagRooms = new Set<string>();

  private spaceChildrenBySpace: Record<string, readonly NativeSpaceChild[]> = Object.create(null);

  private activityTsByRoom: Record<string, number> = Object.create(null);

  private lastBumpTs = 0;

  private activityTick = 0;

  private cinnySpacesContent: Record<string, unknown> | null = null;

  private locallyReadRooms = new Set<string>();

  private typingByRoom: Record<string, readonly string[]> = Object.create(null);

  private state: NativeRoomListState;

  private refreshInFlight: Promise<void> | undefined;

  private pendingRefresh: {
    rooms: boolean;
    invites: boolean;
    accountData: boolean;
    spaceIds: Set<string>;
    loadTags: boolean;
  } | null = null;

  constructor(session: NativeRoomListSession, opts: NativeRoomListStoreOptions = {}) {
    this.session = session;
    this.now = opts.now ?? (() => Date.now());
    this.tagConcurrency = Math.max(1, opts.tagConcurrency ?? 6);
    this.state = this.buildState();
    this.unsubscribe = session.subscribe((event) => this.onSessionEvent(event));
  }

  getState(): NativeRoomListState {
    return this.state;
  }

  subscribe(listener: (state: NativeRoomListState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.listeners.clear();
  }

  /** Performs the initial snapshot load of rooms, invites, space children, and account data. */
  load(): Promise<void> {
    return this.refresh({ rooms: true, invites: true, accountData: true, loadTags: true });
  }

  /**
   * Coalesced refresh against the sidecar. Concurrent callers share the in-flight pass and
   * merge any follow-up flags into at most one subsequent pass.
   */
  refresh(opts: NativeRefreshOptions = { rooms: true, invites: true }): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.mergePending(opts);
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.drainRefresh().finally(() => {
        this.refreshInFlight = undefined;
      });
    }
    return this.refreshInFlight;
  }

  /** Joins a room; `via` names servers to ask first (e.g. the directory's server). */
  async joinRoom(roomIdOrAlias: string, via: string[] = []): Promise<string> {
    const roomId = await this.session.call<string>(
      'backend_join',
      via.length ? { room: roomIdOrAlias, via } : { room: roomIdOrAlias }
    );
    delete this.invitesById[roomId];
    this.bumpActivity(roomId);
    this.publish();
    await this.refresh({ rooms: true, invites: true, accountData: false, loadTags: true });
    return roomId;
  }

  async leaveRoom(roomId: string): Promise<void> {
    await this.session.call<void>('backend_leave', { roomId });
    this.removeLocalRoom(roomId);
    this.publish();
    await this.refresh({ rooms: true, invites: true });
  }

  async acceptInvite(roomId: string): Promise<string> {
    const invite = this.invitesById[roomId];
    const joinedRoomId = await this.session.call<string>('backend_join', { room: roomId });
    delete this.invitesById[roomId];
    delete this.invitesById[joinedRoomId];
    if (invite?.isDirect && invite.inviter) {
      await this.addRoomToMDirect(joinedRoomId, invite.inviter).catch(() => undefined);
    }
    this.bumpActivity(joinedRoomId);
    this.publish();
    await this.refresh({ rooms: true, invites: true, loadTags: true });
    return joinedRoomId;
  }

  async declineInvite(roomId: string): Promise<void> {
    await this.session.call<void>('backend_leave', { roomId });
    delete this.invitesById[roomId];
    this.publish();
    await this.refresh({ invites: true });
  }

  async createRoom(options: BackendCreateRoomOptions, parentSpaceId?: string): Promise<string> {
    const roomId = await this.session.call<string>('backend_create_room', { options });
    if (parentSpaceId) {
      const server = extractServerName(this.session.identity()?.userId);
      await this.session.call<string>('backend_send_state', {
        roomId: parentSpaceId,
        eventType: M_SPACE_CHILD,
        stateKey: roomId,
        content: {
          auto_join: false,
          suggested: false,
          via: server ? [server] : [],
        },
      });
    }
    this.bumpActivity(roomId);
    await this.refresh({
      rooms: true,
      spaceIds: parentSpaceId ? [parentSpaceId] : undefined,
      loadTags: false,
    });
    return roomId;
  }

  async createDirectRoom(userId: string, encrypted: boolean): Promise<string> {
    const roomId = await this.session.call<string>('backend_create_room', {
      options: {
        is_direct: true,
        invite: [userId],
        visibility: 'private',
        preset: 'trusted_private_chat',
        encrypted,
      },
    });
    await this.addRoomToMDirect(roomId, userId).catch(() => undefined);
    this.bumpActivity(roomId);
    await this.refresh({ rooms: true, accountData: false });
    return roomId;
  }

  async inviteUser(roomId: string, userId: string): Promise<void> {
    await this.session.call<void>('backend_invite', { roomId, userId });
  }

  async toggleFavourite(roomId: string): Promise<void> {
    const wasFav = this.favouriteRoomIds.has(roomId);
    const current = await this.safeCall<Record<string, unknown> | null>(
      'backend_get_account_data',
      { eventType: M_TAG, roomId }
    );
    const existingTags =
      current && typeof current.tags === 'object' && current.tags !== null
        ? { ...(current.tags as Record<string, unknown>) }
        : {};
    if (wasFav) {
      delete existingTags[M_FAVOURITE];
    } else {
      existingTags[M_FAVOURITE] = {};
    }
    await this.session.call<void>('backend_set_account_data', {
      eventType: M_TAG,
      roomId,
      content: { ...(current ?? {}), tags: existingTags },
    });
    if (wasFav) this.favouriteRoomIds.delete(roomId);
    else this.favouriteRoomIds.add(roomId);
    this.checkedTagRooms.add(roomId);
    this.publish();
  }

  async markAsRead(roomId: string, privateReceipt: boolean): Promise<void> {
    const receiptType: BackendReceiptType = privateReceipt ? 'm.read.private' : 'm.read';
    const activity = this.activityTsByRoom[roomId];
    const messages = await this.safeCall<BackendMessage[]>('backend_room_messages', {
      roomId,
      limit: 1,
    });
    const latest = messages && messages.length > 0 ? messages[messages.length - 1] : undefined;
    if (!latest?.eventId) return;
    await this.session.call<void>('backend_send_receipt', {
      roomId,
      eventId: latest.eventId,
      receiptType,
    });
    if (this.activityTsByRoom[roomId] !== activity) return;
    this.locallyReadRooms.add(roomId);
    this.publish();
  }

  async saveSidebarSpaces(content: Record<string, unknown>): Promise<void> {
    this.cinnySpacesContent = content;
    this.publish();
    await this.session.call<void>('backend_set_account_data', {
      eventType: IN_CINNY_SPACES,
      content,
    });
  }

  private async addRoomToMDirect(roomId: string, userId: string): Promise<void> {
    const remote = await this.safeCall<Record<string, unknown> | null>('backend_get_account_data', {
      eventType: M_DIRECT,
    });
    const base = remote ? parseMDirectContent(remote) : this.mDirectContent;
    const updated = addRoomToMDirectContent(base, roomId, userId);
    await this.session.call<void>('backend_set_account_data', {
      eventType: M_DIRECT,
      content: updated,
    });
    this.mDirectContent = updated;
    this.publish();
  }

  private onSessionEvent(event: MatrixBackendEvent): void {
    if (this.disposed) return;

    if (event.type === 'state' && event.state === 'syncing') {
      this.refresh({ rooms: true, invites: true, accountData: true, loadTags: true }).catch(
        () => undefined
      );
      return;
    }

    if (event.type === 'sync_gap') {
      this.typingByRoom = Object.create(null);
      this.locallyReadRooms.clear();
      this.checkedTagRooms.clear();
      this.refresh({
        rooms: true,
        invites: true,
        accountData: true,
        loadTags: true,
        spaceIds: Object.keys(this.spaceChildrenBySpace),
      }).catch(() => undefined);
      return;
    }

    if (event.type !== 'sync') return;

    const changedRoomIds = event.roomIds ?? [];
    const directChanged = event.accountData?.includes(M_DIRECT);
    const changedAccountData = directChanged || event.accountData?.includes(IN_CINNY_SPACES);
    const invitedRoomIds = event.invitedRoomIds ?? [];
    const leftRoomIds = event.leftRoomIds ?? [];
    const hadInviteJoined = changedRoomIds.some((id) => !!this.invitesById[id]);
    const hasNewRooms = changedRoomIds.some((id) => !this.roomsById[id]);
    const changedSpaces = changedRoomIds.filter((id) => !!this.roomsById[id]?.isSpace);
    let stateMutated = false;

    if (leftRoomIds.length > 0) {
      leftRoomIds.forEach((roomId) => this.removeLocalRoom(roomId));
      stateMutated = true;
    }

    if (changedRoomIds.length > 0) {
      changedRoomIds.forEach((roomId) => {
        if (this.invitesById[roomId]) {
          delete this.invitesById[roomId];
        }
      });
      stateMutated = true;
    }

    event.activityRoomIds?.forEach((roomId) => {
      this.bumpActivity(roomId);
      this.locallyReadRooms.delete(roomId);
      stateMutated = true;
    });

    const myUserId = this.session.identity()?.userId;
    const mainReadReceipt = event.ephemeral?.some((item) =>
      item.receipts?.some(({ userId, threadId }) =>
        userId === myUserId && (threadId === undefined || threadId === 'main')
      )
    );
    if (event.ephemeral?.length && this.applyTyping(event.ephemeral)) stateMutated = true;

    if (stateMutated) this.publish();

    // A receipt can point to an older event. Use the sidecar's unread counts
    // for receipts from sync, including the distinction between room and thread.
    const needRooms =
      changedRoomIds.length > 0 ||
      leftRoomIds.length > 0 ||
      mainReadReceipt ||
      directChanged ||
      !this.loaded;
    const needInvites =
      invitedRoomIds.length > 0 || leftRoomIds.length > 0 || hadInviteJoined || !this.loaded;

    if (needRooms || needInvites || changedSpaces.length > 0 || changedAccountData) {
      this.refresh({
        rooms: needRooms,
        invites: needInvites,
        accountData: hasNewRooms || changedAccountData,
        spaceIds: changedSpaces.length > 0 ? changedSpaces : undefined,
        loadTags: hasNewRooms,
      }).catch(() => undefined);
    }
  }

  private applyTyping(ephemeral: BackendRoomEphemeral[]): boolean {
    let changed = false;
    ephemeral.forEach((item) => {
      if (item.typingUserIds !== undefined) {
        if (item.typingUserIds.length === 0) {
          if (this.typingByRoom[item.roomId]) {
            delete this.typingByRoom[item.roomId];
            changed = true;
          }
        } else {
          this.typingByRoom[item.roomId] = [...item.typingUserIds];
          changed = true;
        }
      }
    });
    return changed;
  }

  private bumpActivity(roomId: string): void {
    const ts = Math.max(this.now(), this.lastBumpTs + 1);
    this.lastBumpTs = ts;
    this.activityTsByRoom[roomId] = ts;
    this.activityTick += 1;
  }

  private removeLocalRoom(roomId: string): void {
    delete this.roomsById[roomId];
    delete this.invitesById[roomId];
    delete this.spaceChildrenBySpace[roomId];
    delete this.typingByRoom[roomId];
    this.favouriteRoomIds.delete(roomId);
    this.checkedTagRooms.delete(roomId);
    this.locallyReadRooms.delete(roomId);
  }

  private mergePending(opts: NativeRefreshOptions): void {
    if (!this.pendingRefresh) {
      this.pendingRefresh = {
        rooms: !!opts.rooms,
        invites: !!opts.invites,
        accountData: !!opts.accountData,
        spaceIds: new Set(opts.spaceIds ?? []),
        loadTags: !!opts.loadTags,
      };
      return;
    }
    if (opts.rooms) this.pendingRefresh.rooms = true;
    if (opts.invites) this.pendingRefresh.invites = true;
    if (opts.accountData) this.pendingRefresh.accountData = true;
    if (opts.loadTags) this.pendingRefresh.loadTags = true;
    opts.spaceIds?.forEach((id) => this.pendingRefresh?.spaceIds.add(id));
  }

  private async drainRefresh(): Promise<void> {
    while (this.pendingRefresh && !this.disposed) {
      const batch = this.pendingRefresh;
      this.pendingRefresh = null;
      // eslint-disable-next-line no-await-in-loop
      await this.executeRefresh(batch);
    }
  }

  private async executeRefresh(batch: {
    rooms: boolean;
    invites: boolean;
    accountData: boolean;
    spaceIds: Set<string>;
    loadTags: boolean;
  }): Promise<void> {
    const prevRooms = this.roomsById;
    const newlyJoinedSpaces: string[] = [];
    const uncheckedRooms: string[] = [];

    const tasks: Array<Promise<void>> = [];

    if (batch.rooms) {
      tasks.push(
        this.safeCall<BackendRoom[]>('backend_rooms').then((rooms) => {
          if (this.disposed || !rooms) return;
          const nextMap: Record<string, BackendRoom> = Object.create(null);
          rooms.forEach((room) => {
            nextMap[room.roomId] = room;
            const prev = prevRooms[room.roomId];
            if (room.isSpace && (!prev || !this.spaceChildrenBySpace[room.roomId])) {
              newlyJoinedSpaces.push(room.roomId);
            }
            if (!room.isSpace && !this.checkedTagRooms.has(room.roomId)) {
              uncheckedRooms.push(room.roomId);
            }
            if (prev) {
              const prevTotal = prev.notifications ?? 0;
              const nextTotal = room.notifications ?? 0;
              if (nextTotal > prevTotal) {
                this.locallyReadRooms.delete(room.roomId);
              }
            }
          });
          // Clean up stale room entries
          Object.keys(this.spaceChildrenBySpace).forEach((sId) => {
            if (!nextMap[sId]?.isSpace) delete this.spaceChildrenBySpace[sId];
          });
          this.roomsById = nextMap;
          this.loaded = true;
        })
      );
    }

    if (batch.invites) {
      tasks.push(
        this.safeCall<BackendInvite[]>('backend_invites').then((invites) => {
          if (this.disposed || !invites) return;
          const nextInvites: Record<string, BackendInvite> = Object.create(null);
          invites.forEach((invite) => {
            nextInvites[invite.roomId] = invite;
          });
          this.invitesById = nextInvites;
        })
      );
    }

    if (batch.accountData) {
      tasks.push(
        this.safeCall<Record<string, unknown> | null>('backend_get_account_data', {
          eventType: M_DIRECT,
        }).then((content) => {
          if (this.disposed || content === undefined) return;
          this.mDirectContent = parseMDirectContent(content);
        })
      );
      tasks.push(
        this.safeCall<Record<string, unknown> | null>('backend_get_account_data', {
          eventType: IN_CINNY_SPACES,
        }).then((content) => {
          if (this.disposed || content === undefined) return;
          this.cinnySpacesContent = content;
        })
      );
    }

    await Promise.all(tasks);
    if (this.disposed) return;

    // Fetch `m.space.child` for newly joined or changed spaces (local SQLite read in sidecar)
    const spacesToLoad = new Set<string>([...batch.spaceIds, ...newlyJoinedSpaces]);
    if (spacesToLoad.size > 0) {
      await Promise.all(
        Array.from(spacesToLoad).map(async (spaceId) => {
          if (!this.roomsById[spaceId]?.isSpace) return;
          const events = await this.safeCall<Array<Record<string, unknown>>>('backend_room_state', {
            roomId: spaceId,
            eventType: M_SPACE_CHILD,
          });
          if (this.disposed || !events) return;
          this.spaceChildrenBySpace[spaceId] = parseSpaceChildEvents(events);
        })
      );
    }

    if (this.disposed) return;
    this.publish();

    // Load per-room `m.tag` with bounded concurrency for rooms not yet checked
    if (batch.loadTags && uncheckedRooms.length > 0) {
      await this.loadTagsForRooms(uncheckedRooms);
    }
  }

  private async loadTagsForRooms(roomIds: string[]): Promise<void> {
    let changed = false;
    let index = 0;
    const worker = async () => {
      while (index < roomIds.length && !this.disposed) {
        const roomId = roomIds[index];
        index += 1;
        if (!this.checkedTagRooms.has(roomId) && this.roomsById[roomId]) {
          this.checkedTagRooms.add(roomId);
          // eslint-disable-next-line no-await-in-loop
          const content = await this.safeCall<Record<string, unknown> | null>(
            'backend_get_account_data',
            { eventType: M_TAG, roomId }
          );
          if (this.disposed) return;
          if (hasFavouriteTag(content)) {
            if (!this.favouriteRoomIds.has(roomId)) {
              this.favouriteRoomIds.add(roomId);
              changed = true;
            }
          } else if (this.favouriteRoomIds.delete(roomId)) {
            changed = true;
          }
        }
      }
    };
    const workers = Array.from({ length: Math.min(this.tagConcurrency, roomIds.length) }, () =>
      worker()
    );
    await Promise.all(workers);
    if (changed && !this.disposed) {
      this.publish();
    }
  }

  private async safeCall<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T | undefined> {
    try {
      return await this.session.call<T>(cmd, args);
    } catch {
      return undefined;
    }
  }

  private buildState(): NativeRoomListState {
    return deriveState({
      loaded: this.loaded,
      roomsById: this.roomsById,
      invitesById: this.invitesById,
      mDirectContent: this.mDirectContent,
      favouriteRoomIds: this.favouriteRoomIds,
      spaceChildrenBySpace: this.spaceChildrenBySpace,
      activityTsByRoom: this.activityTsByRoom,
      activityTick: this.activityTick,
      cinnySpacesContent: this.cinnySpacesContent,
      locallyReadRooms: this.locallyReadRooms,
      typingByRoom: this.typingByRoom,
    });
  }

  private publish(): void {
    this.state = this.buildState();
    this.listeners.forEach((listener) => {
      try {
        listener(this.state);
      } catch {
        // One failing listener must not keep the others from receiving updates.
      }
    });
  }
}
