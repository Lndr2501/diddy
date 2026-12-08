import React, {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSetAtom } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import type { NativeSession } from '../../client/nativeSession';
import {
  NativeRoomListState,
  NativeRoomListStore,
} from '../../client/nativeRoomListStore';
import { downloadNativeMedia } from '../../client/nativeMedia';
import { allRoomsAtom } from '../state/room-list/roomList';
import { allInvitesAtom } from '../state/room-list/inviteList';
import { mDirectAtom } from '../state/mDirectList';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { roomToUnreadAtom } from '../state/room/roomToUnread';
import { favouriteRoomsAtom } from '../state/room/favouriteRooms';
import { roomIdToTypingMembersAtom } from '../state/typingMembers';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { createNativeRoomAdapter } from '../utils/nativeRoomAdapter';
import type { RoomToParents, UnreadInfo } from '../../types/matrix/room';
import { useNativeSession } from './useMatrixSession';

type NativeRoomListContextValue = {
  store: NativeRoomListStore;
  state: NativeRoomListState;
  getRoomAdapter: (roomId: string | undefined) => Room | undefined;
};

const NativeRoomListContext = createContext<NativeRoomListContextValue | null>(null);

const cloneParentsMap = (
  source: ReadonlyMap<string, ReadonlySet<string>>
): RoomToParents => {
  const map: RoomToParents = new Map();
  source.forEach((parents, childId) => {
    map.set(childId, new Set(parents));
  });
  return map;
};

/**
 * Mounts a `NativeRoomListStore` for the active `NativeSession` and mirrors its
 * derived state into Cinny's existing Jotai room-list atoms so every sidebar badge,
 * unread indicator, favourite list, and typing indicator works identically.
 */
export function NativeRoomListProvider({
  session,
  children,
}: {
  session: NativeSession;
  children: ReactNode;
}) {
  const store = useMemo(() => new NativeRoomListStore(session), [session]);
  const [state, setState] = useState<NativeRoomListState>(() => store.getState());

  const setMDirect = useSetAtom(mDirectAtom);
  const setAllInvites = useSetAtom(allInvitesAtom);
  const setAllRooms = useSetAtom(allRoomsAtom);
  const setRoomToParents = useSetAtom(roomToParentsAtom);
  const setRoomToUnread = useSetAtom(roomToUnreadAtom);
  const setFavouriteRooms = useSetAtom(favouriteRoomsAtom);
  const setTypingMembers = useSetAtom(roomIdToTypingMembersAtom);
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  const prevTypingRef = useRef<Readonly<Record<string, readonly string[]>>>({});

  useEffect(() => {
    setState(store.getState());
    const unsub = store.subscribe((next) => setState(next));
    store.load().catch(() => undefined);
    return () => {
      unsub();
      store.dispose();
    };
  }, [store]);

  // Mirror native room-list state into the shared Jotai atoms.
  // Order matters: roomToParents must be set before roomToUnread so space aggregation sees parents.
  useEffect(() => {
    setMDirect({ type: 'UPDATE', rooms: new Set(state.directRoomIds) });
    setAllInvites({ type: 'INITIALIZE', rooms: [...state.inviteIds] });
    setAllRooms({ type: 'INITIALIZE', rooms: [...state.roomIds] });
    setRoomToParents({ type: 'INITIALIZE', roomToParents: cloneParentsMap(state.roomToParents) });

    const unreadInfos: UnreadInfo[] = [];
    state.unreadByRoom.forEach((unread, roomId) => {
      if (state.roomsById[roomId]?.isSpace) return;
      unreadInfos.push({ roomId, total: unread.total, highlight: unread.highlight });
    });
    setRoomToUnread({ type: 'RESET', unreadInfos });
    setFavouriteRooms({ type: 'RESET', rooms: new Set(state.favouriteRoomIds) });
  }, [
    state,
    setMDirect,
    setAllInvites,
    setAllRooms,
    setRoomToParents,
    setRoomToUnread,
    setFavouriteRooms,
  ]);

  // Mirror ephemeral typing lists into `roomIdToTypingMembersAtom`.
  useEffect(() => {
    const prev = prevTypingRef.current;
    const next = hideActivity ? {} : state.typingByRoom;
    const roomIds = new Set([...Object.keys(prev), ...Object.keys(next)]);
    const now = Date.now();
    roomIds.forEach((roomId) => {
      const oldUsers = new Set(prev[roomId] ?? []);
      const newUsers = new Set(next[roomId] ?? []);
      oldUsers.forEach((userId) => {
        if (!newUsers.has(userId)) {
          setTypingMembers({ type: 'DELETE', roomId, userId });
        }
      });
      newUsers.forEach((userId) => {
        if (!oldUsers.has(userId)) {
          setTypingMembers({ type: 'PUT', roomId, userId, ts: now });
        }
      });
    });
    prevTypingRef.current = next;
  }, [state.typingByRoom, hideActivity, setTypingMembers]);

  // Cache Room adapters per snapshot so unchanged rooms keep stable object identity.
  const adaptersById = useMemo(() => {
    const map = new Map<string, Room>();
    Object.values(state.roomsById).forEach((summary) => {
      map.set(
        summary.roomId,
        createNativeRoomAdapter(summary, {
          spaceChildren: state.spaceChildrenBySpace[summary.roomId],
          isFavourite: state.favouriteRoomIds.has(summary.roomId),
          activityTs: state.activityTsByRoom[summary.roomId],
        })
      );
    });
    return map;
  }, [
    state.roomsById,
    state.spaceChildrenBySpace,
    state.favouriteRoomIds,
    state.activityTsByRoom,
  ]);

  const getRoomAdapter = useCallback(
    (roomId: string | undefined): Room | undefined => (roomId ? adaptersById.get(roomId) : undefined),
    [adaptersById]
  );

  const value = useMemo(
    () => ({ store, state, getRoomAdapter }),
    [store, state, getRoomAdapter]
  );
  return <NativeRoomListContext.Provider value={value}>{children}</NativeRoomListContext.Provider>;
}

export function useNativeRoomListStore(): NativeRoomListStore | undefined {
  return useContext(NativeRoomListContext)?.store;
}

export function useNativeRoomListState(): NativeRoomListState | undefined {
  return useContext(NativeRoomListContext)?.state;
}

export function useNativeRoomAdapter(): (roomId: string | undefined) => Room | undefined {
  const ctx = useContext(NativeRoomListContext);
  return useCallback((roomId: string | undefined) => ctx?.getRoomAdapter(roomId), [ctx]);
}

/** Per-session avatar object URL cache so scrolling room lists never re-fetches thumbnails. */
const avatarCacheBySession = new WeakMap<
  NativeSession,
  Map<string, string | Promise<string | undefined>>
>();

/**
 * Resolves an `mxc://` avatar URL through the sidecar's authenticated media transfer
 * when running on the native path. Always returns `undefined` on the JS path.
 */
export function useNativeAvatarUrl(
  mxcUrl: string | null | undefined,
  size = 96
): string | undefined {
  const session = useNativeSession();
  const key = mxcUrl && mxcUrl.startsWith('mxc://') ? `${mxcUrl}|${size}` : undefined;

  const [url, setUrl] = useState<string | undefined>(() => {
    if (!session || !key) return undefined;
    const cached = avatarCacheBySession.get(session)?.get(key);
    return typeof cached === 'string' ? cached : undefined;
  });

  useEffect(() => {
    if (!session || !key || !mxcUrl || !session.capabilities.media) {
      setUrl(undefined);
      return undefined;
    }

    let cache = avatarCacheBySession.get(session);
    if (!cache) {
      cache = new Map();
      avatarCacheBySession.set(session, cache);
    }

    const existing = cache.get(key);
    if (typeof existing === 'string') {
      setUrl(existing);
      return undefined;
    }

    let cancelled = false;
    const promise =
      existing ??
      downloadNativeMedia(session, { url: mxcUrl }, 'image/*', {
        thumbnail: { width: size, height: size, method: 'crop' },
      })
        .then((blob) => {
          const objectUrl = URL.createObjectURL(blob);
          cache?.set(key, objectUrl);
          return objectUrl;
        })
        .catch(() => {
          cache?.delete(key);
          return undefined;
        });

    if (!existing) {
      cache.set(key, promise);
    }

    promise.then((resolved) => {
      if (!cancelled) setUrl(resolved);
    });

    return () => {
      cancelled = true;
    };
  }, [session, key, mxcUrl, size]);

  return url;
}
