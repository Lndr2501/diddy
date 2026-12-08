import { useCallback, useEffect, useMemo, useState } from 'react';
import type { NativeSession } from '../../client/nativeSession';
import type { BackendRoomMember } from '../../client/rustBackend';
import {
  NativeRoomSnapshot,
  fetchNativeRoomMembers,
  fetchNativeRoomSnapshot,
} from '../../client/nativeRoomSettings';

export type NativeRoomSettingsState = {
  snapshot: NativeRoomSnapshot | undefined;
  loading: boolean;
  error: unknown;
  refresh: () => void;
};

/** Loads room settings snapshot from the native sidecar and refreshes on room sync deltas. */
export function useNativeRoomSnapshot(
  session: NativeSession | undefined,
  roomId: string | undefined
): NativeRoomSettingsState {
  const [snapshot, setSnapshot] = useState<NativeRoomSnapshot | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(!!session && !!roomId);
  const [error, setError] = useState<unknown>(undefined);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision((r) => r + 1);
  }, []);

  useEffect(() => {
    if (!session || !roomId) {
      setSnapshot(undefined);
      setLoading(false);
      setError(undefined);
      return undefined;
    }
    let active = true;
    setLoading(true);
    fetchNativeRoomSnapshot(session, roomId)
      .then((next) => {
        if (!active) return;
        setSnapshot(next);
        setError(undefined);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session, roomId, revision]);

  useEffect(() => {
    if (!session || !roomId) return undefined;
    return session.subscribe((evt) => {
      if (evt.type === 'sync' && evt.roomIds.includes(roomId)) {
        refresh();
      }
    });
  }, [session, roomId, refresh]);

  return { snapshot, loading, error, refresh };
}

export type NativeRoomMembersState = {
  members: BackendRoomMember[];
  loading: boolean;
  error: unknown;
  refresh: () => void;
};

/** Loads room members (with power levels) from the native sidecar and refreshes on sync deltas. */
export function useNativeRoomMembers(
  session: NativeSession | undefined,
  roomId: string | undefined
): NativeRoomMembersState {
  const [members, setMembers] = useState<BackendRoomMember[]>([]);
  const [loading, setLoading] = useState<boolean>(!!session && !!roomId);
  const [error, setError] = useState<unknown>(undefined);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision((r) => r + 1);
  }, []);

  useEffect(() => {
    if (!session || !roomId) {
      setMembers([]);
      setLoading(false);
      setError(undefined);
      return undefined;
    }
    let active = true;
    setLoading(true);
    fetchNativeRoomMembers(session, roomId)
      .then((list) => {
        if (!active) return;
        setMembers(list);
        setError(undefined);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session, roomId, revision]);

  useEffect(() => {
    if (!session || !roomId) return undefined;
    return session.subscribe((evt) => {
      if (evt.type === 'sync' && evt.roomIds.includes(roomId)) {
        refresh();
      }
    });
  }, [session, roomId, refresh]);

  return { members, loading, error, refresh };
}

export type NativeRoomMemberLookup = {
  membersById: ReadonlyMap<string, BackendRoomMember>;
  displayNameOf: (userId: string, fallback?: string) => string;
  avatarMxcOf: (userId: string) => string | undefined;
};

/**
 * Lightweight member lookup hook for views (such as the native room timeline)
 * that only need display names and avatar MXCs from `backend_room_members`.
 */
export function useNativeRoomMemberLookup(
  session: NativeSession | undefined,
  roomId: string | undefined
): NativeRoomMemberLookup {
  const { members } = useNativeRoomMembers(session, roomId);

  const membersById = useMemo(() => {
    const map = new Map<string, BackendRoomMember>();
    members.forEach((member) => {
      map.set(member.userId, member);
    });
    return map;
  }, [members]);

  const displayNameOf = useCallback(
    (userId: string, fallback?: string): string => {
      const name = membersById.get(userId)?.displayName?.trim();
      if (name) return name;
      return fallback ?? userId;
    },
    [membersById]
  );

  const avatarMxcOf = useCallback(
    (userId: string): string | undefined => membersById.get(userId)?.avatarUrl ?? undefined,
    [membersById]
  );

  return { membersById, displayNameOf, avatarMxcOf };
}
