/**
 * Pure TypeScript logic for the Space Lobby on the native desktop session.
 *
 * Uses `m.space.child` state from `NativeRoomListStore` (fed by `backend_room_state`),
 * power levels / creators / join rules via `backend_room_state`, mutations via
 * `backend_send_state`, and — when supported by the sidecar — `backend_space_hierarchy`
 * for unjoined room & subspace summaries.
 *
 * Pure TypeScript (no React, no `matrix-js-sdk` runtime imports) so it is unit-tested
 * directly in Node (`cinny/tests/nativeSpaceLobby.test.cjs`).
 */
import { asNativeError } from './nativeBackendError';
import {
  NativePowerLevels,
  extractCreatorsFromCreateEvent,
  normalizePowerLevels,
} from './nativeRoomSettings';
import type {
  NativeHierarchyItem,
  NativeHierarchyItemRoom,
  NativeHierarchyItemSpace,
  NativeSpaceChild,
} from './nativeRoomListStore';
import type {
  BackendHierarchyRoom,
  BackendRoom,
  BackendSpaceHierarchyPage,
} from './rustBackend';
import { ASCIILexicalTable, orderKeys } from '../app/utils/ASCIILexicalTable';

export type NativeSpaceLobbySession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export type NativeJoinRuleAllow = {
  type: string;
  room_id?: string;
};

export type NativeLobbyRoomMeta = {
  powerLevels: NativePowerLevels;
  creators: Set<string>;
  joinRule: string;
  joinRuleContent?: Record<string, unknown>;
};

export type NativeLobbySpaceGroup = {
  space: NativeHierarchyItemSpace;
  /** `undefined` when the space is not joined or currently collapsed. */
  rooms?: NativeHierarchyItemRoom[];
};

export type NativeDropContainer = {
  item: NativeHierarchyItem;
  nextRoomId?: string;
};

export type NativeStateWrite = {
  roomId: string;
  eventType: string;
  stateKey: string;
  content: Record<string, unknown>;
};

export type NativeSpaceHierarchyFetchResult = {
  rooms: Map<string, BackendHierarchyRoom>;
  supported: boolean;
  error: unknown;
};

const M_SPACE_CHILD = 'm.space.child';
const M_ROOM_JOIN_RULES = 'm.room.join_rules';
const M_ROOM_POWER_LEVELS = 'm.room.power_levels';
const M_ROOM_CREATE = 'm.room.create';
const ROOM_TYPE_SPACE = 'm.space';
const HIERARCHY_PAGE_LIMIT = 100;
const MAX_HIERARCHY_PAGES = 10;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const byOrderKey = (a: string | undefined, b: string | undefined): number => {
  if (!a && !b) return 0;
  if (!b) return -1;
  if (!a) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};

/** Lexical table matching Cinny's JS lobby (`' '`..`'~'`, width 6). */
export const createLobbyLexicalTable = (): ASCIILexicalTable =>
  new ASCIILexicalTable(' '.charCodeAt(0), '~'.charCodeAt(0), 6);

// --- Permissions (pure Matrix power-level checks matching `useRoomPermissions`) ---

const userPowerLevel = (pl: NativePowerLevels, userId: string): number => {
  const explicit = pl.users?.[userId];
  if (typeof explicit === 'number') return explicit;
  return typeof pl.users_default === 'number' ? pl.users_default : 0;
};

const stateEventRequiredPower = (pl: NativePowerLevels, eventType: string): number => {
  const explicit = pl.events?.[eventType];
  if (typeof explicit === 'number') return explicit;
  return typeof pl.state_default === 'number' ? pl.state_default : 50;
};

export const canSendNativeStateEvent = (
  meta: NativeLobbyRoomMeta | undefined,
  eventType: string,
  userId: string
): boolean => {
  if (!meta || !userId) return false;
  if (meta.creators.has(userId)) return true;
  return userPowerLevel(meta.powerLevels, userId) >= stateEventRequiredPower(meta.powerLevels, eventType);
};

export const canEditNativeSpaceChildren = (
  meta: NativeLobbyRoomMeta | undefined,
  userId: string
): boolean => canSendNativeStateEvent(meta, M_SPACE_CHILD, userId);

export const canEditNativeJoinRules = (
  meta: NativeLobbyRoomMeta | undefined,
  userId: string
): boolean => canSendNativeStateEvent(meta, M_ROOM_JOIN_RULES, userId);

export const canInviteToNativeRoom = (
  meta: NativeLobbyRoomMeta | undefined,
  userId: string
): boolean => {
  if (!meta || !userId) return false;
  if (meta.creators.has(userId)) return true;
  const required = typeof meta.powerLevels.invite === 'number' ? meta.powerLevels.invite : 0;
  return userPowerLevel(meta.powerLevels, userId) >= required;
};

// --- Hierarchy construction ---

const toChildContent = (child: NativeSpaceChild) => ({
  via: child.via,
  ...(child.order !== undefined ? { order: child.order } : {}),
  ...(child.suggested !== undefined ? { suggested: child.suggested } : {}),
  ...(child.autoJoin !== undefined ? { auto_join: child.autoJoin } : {}),
});

/**
 * Builds the full space lobby hierarchy (root space + joined/discovered subspaces + child rooms),
 * matching `getSpaceHierarchy` in `cinny/src/app/hooks/useSpaceHierarchy.ts`.
 */
export const buildNativeSpaceLobbyHierarchy = (
  rootSpaceId: string,
  roomsById: Readonly<Record<string, BackendRoom>>,
  spaceChildrenBySpace: Readonly<Record<string, readonly NativeSpaceChild[]>>,
  knownSpaceIds: ReadonlySet<string>,
  closedCategory: (spaceId: string) => boolean
): NativeLobbySpaceGroup[] => {
  const rootItem: NativeHierarchyItemSpace = {
    roomId: rootSpaceId,
    content: { via: [] },
    ts: 0,
    space: true,
  };

  const visited = new Set<string>();
  const collectedSpaces: NativeHierarchyItemSpace[] = [];

  const collectSpaces = (spaceItem: NativeHierarchyItemSpace) => {
    if (visited.has(spaceItem.roomId)) return;
    visited.add(spaceItem.roomId);
    collectedSpaces.push(spaceItem);

    if (!roomsById[spaceItem.roomId]) return;
    const children = spaceChildrenBySpace[spaceItem.roomId] ?? [];
    children.forEach((child) => {
      if (roomsById[child.roomId]?.isSpace || knownSpaceIds.has(child.roomId)) {
        collectSpaces({
          roomId: child.roomId,
          content: toChildContent(child),
          ts: child.ts,
          space: true,
          parentId: spaceItem.roomId,
        });
      }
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

  return orderedSpaces.map((spaceItem) => {
    if (!roomsById[spaceItem.roomId] || closedCategory(spaceItem.roomId)) {
      return { space: spaceItem };
    }
    const children = spaceChildrenBySpace[spaceItem.roomId] ?? [];
    const childRooms: NativeHierarchyItemRoom[] = [];
    children.forEach((child) => {
      if (roomsById[child.roomId]?.isSpace || knownSpaceIds.has(child.roomId)) return;
      childRooms.push({
        roomId: child.roomId,
        content: toChildContent(child),
        ts: child.ts,
        parentId: spaceItem.roomId,
      });
    });

    childRooms
      .sort((a, b) => a.ts - b.ts)
      .sort((a, b) => byOrderKey(a.content.order, b.content.order));

    return { space: spaceItem, rooms: childRooms };
  });
};

// --- Drag-and-drop validation & reorder planning ---

/**
 * Power-level-aware drop check matching `useCanDropLobbyItem` in JS `Lobby.tsx`.
 */
export const canDropNativeLobbyItem = (
  rootSpaceId: string,
  item: NativeHierarchyItem,
  container: NativeDropContainer,
  roomsById: Readonly<Record<string, BackendRoom>>,
  metaByRoom: ReadonlyMap<string, NativeLobbyRoomMeta>,
  userId: string
): boolean => {
  if (item.roomId === container.item.roomId || item.roomId === container.nextRoomId) {
    return false;
  }

  if ('space' in item) {
    if (!('space' in container.item)) return false;
    if (!roomsById[rootSpaceId]) return false;
    return canEditNativeSpaceChildren(metaByRoom.get(rootSpaceId), userId);
  }

  const targetSpaceId =
    'space' in container.item ? container.item.roomId : container.item.parentId;
  if (!roomsById[targetSpaceId]) return false;
  if (!canEditNativeSpaceChildren(metaByRoom.get(targetSpaceId), userId)) return false;

  const movingAcrossSpaces = item.parentId !== targetSpaceId;
  if (movingAcrossSpaces) {
    const itemMeta = metaByRoom.get(item.roomId);
    if (itemMeta?.joinRule === 'restricted' && !canEditNativeJoinRules(itemMeta, userId)) {
      return false;
    }
  }

  return true;
};

/**
 * Computes the `m.space.child` state writes needed to move `draggedSpace` right after `targetItem`.
 */
export const planNativeSpaceReorder = (
  hierarchy: readonly NativeLobbySpaceGroup[],
  draggedSpace: NativeHierarchyItemSpace,
  targetItem: NativeHierarchyItem,
  metaByRoom: ReadonlyMap<string, NativeLobbyRoomMeta>,
  userId: string
): NativeStateWrite[] => {
  if (!draggedSpace.parentId) return [];

  const lex = createLobbyLexicalTable();
  const spaces = hierarchy
    .map((group) => group.space)
    .filter((entry) => entry.roomId !== draggedSpace.roomId);

  const beforeIndex = spaces.findIndex((entry) => entry.roomId === targetItem.roomId);
  if (beforeIndex === -1) return [];

  spaces.splice(beforeIndex + 1, 0, {
    ...draggedSpace,
    content: { ...draggedSpace.content, order: undefined },
  });

  const currentOrders = spaces.map((entry) =>
    typeof entry.content.order === 'string' && lex.has(entry.content.order)
      ? entry.content.order
      : undefined
  );
  const newOrders = orderKeys(lex, currentOrders);
  if (!newOrders) return [];

  const writes: NativeStateWrite[] = [];
  newOrders.forEach((orderKey, index) => {
    const entry = spaces[index];
    if (!entry?.parentId) return;
    if (!canEditNativeSpaceChildren(metaByRoom.get(entry.parentId), userId)) return;
    if (orderKey === currentOrders[index]) return;
    writes.push({
      roomId: entry.parentId,
      eventType: M_SPACE_CHILD,
      stateKey: entry.roomId,
      content: { ...entry.content, order: orderKey },
    });
  });
  return writes;
};

/**
 * Computes the state writes needed to move `draggedRoom` right after `targetItem`
 * (reordering within a space, or moving into another space and updating restricted join rules).
 */
export const planNativeRoomReorder = (
  hierarchy: readonly NativeLobbySpaceGroup[],
  draggedRoom: NativeHierarchyItemRoom,
  targetItem: NativeHierarchyItem,
  metaByRoom: ReadonlyMap<string, NativeLobbyRoomMeta>
): NativeStateWrite[] => {
  if (!draggedRoom.parentId) return [];
  const targetSpaceId = 'space' in targetItem ? targetItem.roomId : targetItem.parentId;
  const writes: NativeStateWrite[] = [];

  if (draggedRoom.parentId !== targetSpaceId) {
    writes.push({
      roomId: draggedRoom.parentId,
      eventType: M_SPACE_CHILD,
      stateKey: draggedRoom.roomId,
      content: {},
    });

    const itemMeta = metaByRoom.get(draggedRoom.roomId);
    if (itemMeta?.joinRule === 'restricted' && itemMeta.joinRuleContent) {
      const existingAllow = Array.isArray(itemMeta.joinRuleContent.allow)
        ? (itemMeta.joinRuleContent.allow as NativeJoinRuleAllow[])
        : [];
      const allow = existingAllow.filter((rule) => rule.room_id !== draggedRoom.parentId);
      allow.push({ type: 'm.room_membership', room_id: targetSpaceId });
      writes.push({
        roomId: draggedRoom.roomId,
        eventType: M_ROOM_JOIN_RULES,
        stateKey: '',
        content: { ...itemMeta.joinRuleContent, allow },
      });
    }
  }

  const targetRooms = (hierarchy.find((g) => g.space.roomId === targetSpaceId)?.rooms ?? []).filter(
    (entry) => entry.roomId !== draggedRoom.roomId
  );

  const beforeId = 'space' in targetItem ? undefined : targetItem.roomId;
  const beforeIndex = beforeId ? targetRooms.findIndex((entry) => entry.roomId === beforeId) : -1;
  const insertIndex = beforeIndex + 1;

  targetRooms.splice(insertIndex, 0, {
    ...draggedRoom,
    parentId: targetSpaceId,
    content: { ...draggedRoom.content, order: undefined },
  });

  const lex = createLobbyLexicalTable();
  const currentOrders = targetRooms.map((entry) =>
    typeof entry.content.order === 'string' && lex.has(entry.content.order)
      ? entry.content.order
      : undefined
  );
  const newOrders = orderKeys(lex, currentOrders);
  if (!newOrders) return writes;

  newOrders.forEach((orderKey, index) => {
    const entry = targetRooms[index];
    if (!entry) return;
    if (orderKey === currentOrders[index] && entry.roomId !== draggedRoom.roomId) return;
    if (
      orderKey === currentOrders[index] &&
      entry.roomId === draggedRoom.roomId &&
      draggedRoom.parentId === targetSpaceId
    ) {
      return;
    }
    writes.push({
      roomId: targetSpaceId,
      eventType: M_SPACE_CHILD,
      stateKey: entry.roomId,
      content: { ...entry.content, order: orderKey },
    });
  });

  return writes;
};

// --- Sidecar reads & writes ---

const readSingleState = async (
  session: NativeSpaceLobbySession,
  roomId: string,
  eventType: string
): Promise<Record<string, unknown> | undefined> => {
  try {
    const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
      roomId,
      eventType,
      stateKey: '',
    });
    return Array.isArray(events) ? events[0] : undefined;
  } catch (err) {
    const nativeErr = asNativeError(err);
    if (nativeErr.code === 'unknown' || nativeErr.code === 'not_installed') return undefined;
    throw nativeErr;
  }
};

/** Loads power levels, room creators (v12+), and join rules for one joined room or space. */
export const fetchNativeLobbyRoomMeta = async (
  session: NativeSpaceLobbySession,
  roomId: string
): Promise<NativeLobbyRoomMeta> => {
  const [powerLevelsEvt, createEvt, joinRuleEvt] = await Promise.all([
    readSingleState(session, roomId, M_ROOM_POWER_LEVELS),
    readSingleState(session, roomId, M_ROOM_CREATE),
    readSingleState(session, roomId, M_ROOM_JOIN_RULES),
  ]);
  const joinRuleContent = isRecord(joinRuleEvt?.content) ? joinRuleEvt.content : undefined;
  const joinRule =
    typeof joinRuleContent?.join_rule === 'string' ? joinRuleContent.join_rule : 'invite';
  return {
    powerLevels: normalizePowerLevels(powerLevelsEvt?.content),
    creators: extractCreatorsFromCreateEvent(createEvt),
    joinRule,
    joinRuleContent,
  };
};

/**
 * Fetches one level of a space hierarchy via `backend_space_hierarchy`.
 * If the running sidecar does not implement `backend_space_hierarchy`, returns
 * `supported: false` with an empty map and no error so the lobby degrades gracefully
 * to joined rooms and `m.space.child` state.
 */
export const fetchNativeSpaceHierarchy = async (
  session: NativeSpaceLobbySession,
  spaceId: string
): Promise<NativeSpaceHierarchyFetchResult> => {
  const rooms = new Map<string, BackendHierarchyRoom>();
  let from: string | undefined;
  let pages = 0;

  try {
    while (pages < MAX_HIERARCHY_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const page = await session.call<BackendSpaceHierarchyPage>('backend_space_hierarchy', {
        roomId: spaceId,
        limit: HIERARCHY_PAGE_LIMIT,
        maxDepth: 1,
        ...(from ? { from } : {}),
      });
      (page.rooms ?? []).forEach((room) => {
        if (room?.roomId) rooms.set(room.roomId, room);
      });
      if (!page.nextBatch || page.nextBatch === from) break;
      from = page.nextBatch;
      pages += 1;
    }
    return { rooms, supported: true, error: null };
  } catch (err) {
    const nativeErr = asNativeError(err);
    if (nativeErr.code === 'not_installed') {
      return { rooms, supported: false, error: null };
    }
    return { rooms, supported: true, error: nativeErr };
  }
};

/** Extracts subspace IDs from a hierarchy room summary map. */
export const subspacesFromHierarchy = (
  rooms: ReadonlyMap<string, BackendHierarchyRoom>
): BackendHierarchyRoom[] => {
  const spaces: BackendHierarchyRoom[] = [];
  rooms.forEach((room) => {
    if (room.roomType === ROOM_TYPE_SPACE) spaces.push(room);
  });
  return spaces;
};

/** Extracts server name from a Matrix ID (`@user:server` or `!room:server`). */
export const serverNameFromMatrixId = (id: string | undefined): string | undefined => {
  if (!id) return undefined;
  const colon = id.indexOf(':');
  if (colon <= 0 || colon === id.length - 1) return undefined;
  return id.slice(colon + 1);
};

/** Adds existing rooms or subspaces to `parentSpaceId` via `m.space.child`. */
export const addNativeSpaceChildren = async (
  session: NativeSpaceLobbySession,
  parentSpaceId: string,
  childRoomIds: readonly string[],
  fallbackServer?: string
): Promise<void> => {
  for (let i = 0; i < childRoomIds.length; i += 1) {
    const childId = childRoomIds[i];
    const viaServer = serverNameFromMatrixId(childId) ?? fallbackServer;
    // eslint-disable-next-line no-await-in-loop
    await session.call<string>('backend_send_state', {
      roomId: parentSpaceId,
      eventType: M_SPACE_CHILD,
      stateKey: childId,
      content: {
        auto_join: false,
        suggested: false,
        via: viaServer ? [viaServer] : [],
      },
    });
  }
};

/** Removes a room or subspace from `parentSpaceId` by sending an empty `m.space.child` event. */
export const removeNativeSpaceChild = async (
  session: NativeSpaceLobbySession,
  parentSpaceId: string,
  childRoomId: string
): Promise<string> =>
  session.call<string>('backend_send_state', {
    roomId: parentSpaceId,
    eventType: M_SPACE_CHILD,
    stateKey: childRoomId,
    content: {},
  });

/** Toggles `suggested` on an existing `m.space.child` state event. */
export const toggleNativeSpaceChildSuggested = async (
  session: NativeSpaceLobbySession,
  parentSpaceId: string,
  childRoomId: string,
  currentContent: NativeHierarchyItem['content']
): Promise<string> =>
  session.call<string>('backend_send_state', {
    roomId: parentSpaceId,
    eventType: M_SPACE_CHILD,
    stateKey: childRoomId,
    content: {
      ...currentContent,
      suggested: !currentContent.suggested,
    },
  });

/** Applies a sequence of planned state writes (e.g. from drag-reorder) one after another. */
export const applyNativeStateWrites = async (
  session: NativeSpaceLobbySession,
  writes: readonly NativeStateWrite[]
): Promise<void> => {
  for (let i = 0; i < writes.length; i += 1) {
    const write = writes[i];
    // eslint-disable-next-line no-await-in-loop
    await session.call<string>('backend_send_state', {
      roomId: write.roomId,
      eventType: write.eventType,
      stateKey: write.stateKey,
      content: write.content,
    });
  }
};
