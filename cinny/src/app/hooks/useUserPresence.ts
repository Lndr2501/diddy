import { useEffect, useState } from 'react';
import { User, UserEvent, UserEventHandlerMap } from 'matrix-js-sdk';
import { useMatrixClientOptional } from './useMatrixClient';

export enum Presence {
  Online = 'online',
  Unavailable = 'unavailable',
  Offline = 'offline',
}

export type UserPresence = {
  presence: Presence;
  status?: string;
  active: boolean;
  lastActiveTs?: number;
};

const getUserPresence = (user: User): UserPresence => ({
  presence: user.presence as Presence,
  status: user.presenceStatusMsg,
  active: user.currentlyActive,
  lastActiveTs: user.getLastActiveTs(),
});

/** Same presence data: setting it again would only draw the same row once more. */
export const equalPresence = (a: UserPresence | undefined, b: UserPresence | undefined): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.presence === b.presence &&
    a.status === b.status &&
    a.active === b.active &&
    a.lastActiveTs === b.lastActiveTs);

/** `next`, or `prev` when it holds the same data (React then skips the render). */
const keepPresence = (
  prev: UserPresence | undefined,
  next: UserPresence | undefined
): UserPresence | undefined => (equalPresence(prev, next) ? prev : next);

type PresenceSnapshot = {
  user: User | null;
  value: UserPresence | undefined;
};

export const useUserPresence = (userId: string | undefined): UserPresence | undefined => {
  const mx = useMatrixClientOptional();
  const user = mx && userId ? mx.getUser(userId) : null;

  const [snapshot, setSnapshot] = useState<PresenceSnapshot>(() => ({
    user,
    value: user ? getUserPresence(user) : undefined,
  }));

  useEffect(() => {
    // the same component can be reused for another user (virtualized lists)
    // (no second render on mount when nothing changed since the first read)
    const sync = () => {
      const next = user ? getUserPresence(user) : undefined;
      setSnapshot((prev) => {
        if (prev.user === user && equalPresence(prev.value, next)) return prev;
        return { user, value: prev.user === user ? keepPresence(prev.value, next) : next };
      });
    };
    sync();
    const updatePresence: UserEventHandlerMap[UserEvent.Presence] = (_event, u) => {
      if (u.userId === user?.userId) sync();
    };
    user?.on(UserEvent.Presence, updatePresence);
    user?.on(UserEvent.CurrentlyActive, updatePresence);
    user?.on(UserEvent.LastPresenceTs, updatePresence);
    return () => {
      user?.removeListener(UserEvent.Presence, updatePresence);
      user?.removeListener(UserEvent.CurrentlyActive, updatePresence);
      user?.removeListener(UserEvent.LastPresenceTs, updatePresence);
    };
  }, [user]);

  if (snapshot.user === user) return snapshot.value;
  return user ? getUserPresence(user) : undefined;
};
