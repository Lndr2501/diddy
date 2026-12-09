/**
 * Reactive React hooks and per-session cache for Diddy profiles, status, options rooms and
 * badges on the native desktop session (Rust sidecar).
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { NativeSession } from '../../../client/nativeSession';
import type { BackendRoom } from '../../../client/rustBackend';
import {
  adoptNativeOptionsRoom,
  awardNativeBadge,
  createNativeCustomBadge,
  createNativeOptionsRoom,
  deleteNativeBadgeDef,
  loadNativeDiddySnapshot,
  NativeAwardedBadge,
  NativeDiddyDebugRoom,
  NativeOptionsRoom,
  NativeDiddySnapshot,
  patchNativeOwnProfile,
  readNativeOwnProfile,
  revokeNativeBadge,
  writeNativeOwnProfile,
} from '../../../client/nativeDiddyProfile';
import { getNativeAccountNotifier } from '../../../client/nativeAccountData';
import { APP_VERSION } from '../../appInfo';
import { getShareVersion } from '../../state/versionShare';
import { getLocalStatus, storeLocalStatus } from './status';
import { resolveMyStatus } from './dnd';
import { getLightRoomIds, LIGHT_ROOMS_EVENT } from './optionsRoom';
import { OWN_PROFILE_EVENT } from './ownProfileBackup';
import { usePreviewOverride } from './previewOverride';
import { BadgeDef, DiddyProfile, DiddyStatus, GLOBAL_BADGES, MAX_SHOWN_BADGES } from './types';
import { useNativeRoomListState } from '../../hooks/useNativeRoomList';

type StoreState = {
  loaded: boolean;
  snapshot: NativeDiddySnapshot;
};

const EMPTY_SNAPSHOT: NativeDiddySnapshot = {
  ownBackup: undefined,
  optionsRooms: [],
  profilesByUser: {},
  allBadgeDefs: GLOBAL_BADGES,
  awardedByUser: {},
  debugRooms: [],
};

const NO_BADGES: NativeAwardedBadge[] = [];

class NativeDiddyStore {
  private readonly session: NativeSession;

  private state: StoreState = { loaded: false, snapshot: EMPTY_SNAPSHOT };

  private readonly listeners = new Set<() => void>();

  private rooms: readonly BackendRoom[] = [];

  private inflight: Promise<void> | undefined;

  private initialOwnLoaded = false;

  private unsubAccount: (() => void) | undefined;

  private unsubSession: (() => void) | undefined;

  private unsubLight: (() => void) | undefined;

  constructor(session: NativeSession) {
    this.session = session;
    this.attach();
    this.loadOwnProfileQuick().catch(() => undefined);
  }

  private attach() {
    const notifier = getNativeAccountNotifier(this.session);
    this.unsubAccount = notifier.subscribeAccountData(OWN_PROFILE_EVENT, undefined, () => {
      this.refresh().catch(() => undefined);
    });
    this.unsubSession = this.session.subscribe((evt) => {
      if (evt.type === 'stopped') {
        this.state = { loaded: false, snapshot: EMPTY_SNAPSHOT };
        this.initialOwnLoaded = false;
        this.emit();
      } else if (evt.type === 'sync' && evt.accountData?.includes(OWN_PROFILE_EVENT)) {
        this.refresh().catch(() => undefined);
      }
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onLight = () => {
        this.refresh().catch(() => undefined);
      };
      window.addEventListener(LIGHT_ROOMS_EVENT, onLight);
      this.unsubLight = () => window.removeEventListener(LIGHT_ROOMS_EVENT, onLight);
    }
  }

  dispose() {
    this.unsubAccount?.();
    this.unsubSession?.();
    this.unsubLight?.();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getState = (): StoreState => this.state;

  private emit() {
    this.listeners.forEach((l) => {
      try {
        l();
      } catch {
        // Keep notifying remaining listeners.
      }
    });
  }

  /** Fast first read of `app.diddy.my_profile` so the user panel status is available immediately. */
  private async loadOwnProfileQuick() {
    const userId = this.session.identity()?.userId;
    if (!userId || this.initialOwnLoaded) return;
    this.initialOwnLoaded = true;
    try {
      const own = await readNativeOwnProfile(this.session);
      if (own && !this.state.loaded) {
        if (own.status) storeLocalStatus(own.status);
        this.state = {
          loaded: true,
          snapshot: {
            ...this.state.snapshot,
            profilesByUser: { ...this.state.snapshot.profilesByUser, [userId]: own },
          },
        };
        this.emit();
      } else if (!this.state.loaded) {
        this.state = { ...this.state, loaded: true };
        this.emit();
      }
    } catch {
      if (!this.state.loaded) {
        this.state = { ...this.state, loaded: true };
        this.emit();
      }
    }
  }

  setRooms(rooms: readonly BackendRoom[]) {
    const prevKey = this.rooms.map((r) => r.roomId).join('\u0000');
    const nextKey = rooms.map((r) => r.roomId).join('\u0000');
    this.rooms = rooms;
    if (prevKey !== nextKey || !this.state.loaded) {
      this.refresh().catch(() => undefined);
    }
  }

  async refresh(): Promise<void> {
    const userId = this.session.identity()?.userId;
    if (!userId) return;
    const run = (async () => {
      try {
        const snapshot = await loadNativeDiddySnapshot(
          this.session,
          userId,
          this.rooms,
          getLightRoomIds()
        );
        const ownStatus = snapshot.profilesByUser[userId]?.status;
        if (ownStatus) storeLocalStatus(ownStatus);
        this.state = { loaded: true, snapshot };
        this.emit();
      } catch {
        if (!this.state.loaded) {
          this.state = { ...this.state, loaded: true };
          this.emit();
        }
      }
    })();
    this.inflight = run;
    await run;
    if (this.inflight === run) this.inflight = undefined;
  }

  applyLocalOwnProfile(userId: string, profile: DiddyProfile) {
    if (profile.status) storeLocalStatus(profile.status);
    this.state = {
      loaded: true,
      snapshot: {
        ...this.state.snapshot,
        profilesByUser: {
          ...this.state.snapshot.profilesByUser,
          [userId]: profile,
        },
      },
    };
    this.emit();
  }
}

const stores = new WeakMap<NativeSession, NativeDiddyStore>();

export const getNativeDiddyStore = (session: NativeSession): NativeDiddyStore => {
  let store = stores.get(session);
  if (!store) {
    store = new NativeDiddyStore(session);
    stores.set(session, store);
  }
  return store;
};

const useNativeDiddyStoreState = (session: NativeSession | undefined): StoreState => {
  const store = useMemo(() => (session ? getNativeDiddyStore(session) : undefined), [session]);
  const roomState = useNativeRoomListState();
  const rooms = useMemo(
    () => (roomState ? Object.values(roomState.roomsById) : []),
    [roomState]
  );

  useEffect(() => {
    if (store && rooms.length > 0) {
      store.setRooms(rooms);
    }
  }, [store, rooms]);

  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : () => undefined),
    [store]
  );
  const getSnapshot = useCallback(
    () => (store ? store.getState() : { loaded: false, snapshot: EMPTY_SNAPSHOT }),
    [store]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
};

/** A user's Diddy profile on the native session (respects ProfilePreviewProvider overrides). */
export const useNativeDiddyProfile = (
  session: NativeSession | undefined,
  userId: string | undefined
): DiddyProfile | undefined => {
  const state = useNativeDiddyStoreState(session);
  const override = usePreviewOverride(userId);
  if (override) return override.profile;
  return userId ? state.snapshot.profilesByUser[userId] : undefined;
};

/** Whether your own profile has finished its initial read from the native backend. */
export const useNativeOwnProfileKnown = (session: NativeSession | undefined): boolean =>
  useNativeDiddyStoreState(session).loaded;

/** Your own status on the native session, backed by `app.diddy.my_profile` + localStorage. */
export const useNativeMyStatus = (session: NativeSession | undefined): DiddyStatus => {
  const userId = session?.identity()?.userId;
  const profile = useNativeDiddyProfile(session, userId);
  return resolveMyStatus(profile?.status, getLocalStatus());
};

/** Joined Diddy Options rooms on the native session. */
export const useNativeOptionsRooms = (session: NativeSession | undefined): NativeOptionsRoom[] =>
  useNativeDiddyStoreState(session).snapshot.optionsRooms;

/** Global + custom badge definitions on the native session. */
export const useNativeBadgeDefs = (session: NativeSession | undefined): BadgeDef[] =>
  useNativeDiddyStoreState(session).snapshot.allBadgeDefs;

/** Awarded badges for a user on the native session. */
export const useNativeUserBadges = (
  session: NativeSession | undefined,
  userId: string | undefined
): NativeAwardedBadge[] => {
  const state = useNativeDiddyStoreState(session);
  if (!userId) return NO_BADGES;
  return state.snapshot.awardedByUser[userId] ?? NO_BADGES;
};

/** Badges chosen to be displayed next to a user's name on the native session. */
export const useNativeShownBadges = (
  session: NativeSession | undefined,
  userId: string | undefined
): NativeAwardedBadge[] => {
  const profile = useNativeDiddyProfile(session, userId);
  const owned = useNativeUserBadges(session, userId);
  return useMemo(() => {
    const ids = profile?.shownBadges ?? [];
    return ids
      .map((id) => owned.find((b) => b.id === id))
      .filter((b): b is NativeAwardedBadge => !!b)
      .slice(0, MAX_SHOWN_BADGES);
  }, [profile, owned]);
};

export const getNativeDiddyDebugRooms = (
  session: NativeSession
): NativeDiddyDebugRoom[] => getNativeDiddyStore(session).getState().snapshot.debugRooms;

export const refreshNativeDiddyStore = (session: NativeSession): Promise<void> =>
  getNativeDiddyStore(session).refresh();

export const setNativeMyProfile = async (
  session: NativeSession,
  profile: DiddyProfile
): Promise<void> => {
  const userId = session.identity()?.userId;
  if (!userId) throw new Error('Not signed in.');
  const store = getNativeDiddyStore(session);
  const saved = await writeNativeOwnProfile(session, userId, profile, {
    optionsRooms: store.getState().snapshot.optionsRooms,
    shareVersion: getShareVersion() ? APP_VERSION : undefined,
  });
  store.applyLocalOwnProfile(userId, saved);
};

export const patchNativeMyProfile = async (
  session: NativeSession,
  patch: Partial<DiddyProfile>
): Promise<void> => {
  const userId = session.identity()?.userId;
  if (!userId) throw new Error('Not signed in.');
  const store = getNativeDiddyStore(session);
  const current = store.getState().snapshot.profilesByUser[userId];
  const saved = await patchNativeOwnProfile(session, userId, patch, {
    current,
    optionsRooms: store.getState().snapshot.optionsRooms,
    shareVersion: getShareVersion() ? APP_VERSION : undefined,
  });
  store.applyLocalOwnProfile(userId, saved);
};

/**
 * Sets your Diddy status natively: persists in localStorage and `app.diddy.my_profile`
 * account data (plus any options rooms). Note: Matrix presence (`PUT /presence`) is not
 * yet exposed by the sidecar.
 */
export const setNativeMyStatus = async (
  session: NativeSession,
  status: DiddyStatus
): Promise<void> => {
  storeLocalStatus(status);
  const userId = session.identity()?.userId;
  if (!userId) return;
  const store = getNativeDiddyStore(session);
  const current = store.getState().snapshot.profilesByUser[userId] ?? { v: 1 as const };
  // Optimistically update the store right away so every view reflects the new status.
  store.applyLocalOwnProfile(userId, { ...current, status });
  try {
    await patchNativeMyProfile(session, { status });
  } catch {
    // Local copy is already updated.
  }
};

export const createNativeOptionsRoomAction = async (
  session: NativeSession,
  spaceId?: string,
  name?: string
): Promise<string> => {
  const userId = session.identity()?.userId ?? '';
  const domain = userId.split(':').slice(1).join(':') || '';
  const roomId = await createNativeOptionsRoom(session, domain, spaceId, name);
  await getNativeDiddyStore(session).refresh();
  return roomId;
};

export const adoptNativeOptionsRoomAction = async (
  session: NativeSession,
  roomId: string,
  tagTopic: boolean
): Promise<void> => {
  await adoptNativeOptionsRoom(session, roomId, tagTopic);
  await getNativeDiddyStore(session).refresh();
};

export const createNativeCustomBadgeAction = async (
  session: NativeSession,
  def: Omit<BadgeDef, 'id' | 'createdBy' | 'global'>
): Promise<string> => {
  const userId = session.identity()?.userId;
  if (!userId) throw new Error('Not signed in.');
  const store = getNativeDiddyStore(session);
  const id = await createNativeCustomBadge(
    session,
    userId,
    store.getState().snapshot.optionsRooms,
    def
  );
  await store.refresh();
  return id;
};

export const deleteNativeBadgeDefAction = async (
  session: NativeSession,
  badge: BadgeDef
): Promise<void> => {
  const userId = session.identity()?.userId;
  if (!userId) throw new Error('Not signed in.');
  const store = getNativeDiddyStore(session);
  await deleteNativeBadgeDef(session, userId, store.getState().snapshot.optionsRooms, badge);
  await store.refresh();
};

export const awardNativeBadgeAction = async (
  session: NativeSession,
  badgeId: string,
  targetUserId: string
): Promise<void> => {
  const userId = session.identity()?.userId;
  if (!userId) throw new Error('Not signed in.');
  const store = getNativeDiddyStore(session);
  await awardNativeBadge(
    session,
    userId,
    store.getState().snapshot.optionsRooms,
    badgeId,
    targetUserId
  );
  await store.refresh();
};

export const revokeNativeBadgeAction = async (
  session: NativeSession,
  badgeId: string,
  targetUserId: string
): Promise<void> => {
  const store = getNativeDiddyStore(session);
  await revokeNativeBadge(session, store.getState().snapshot.optionsRooms, badgeId, targetUserId);
  await store.refresh();
};
