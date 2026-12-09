import { useMemo, useRef } from 'react';
import { useMatrixClientOptional } from './useMatrixClient';
import { useUserPresence } from './useUserPresence';
import { useDiddyProfile } from '../plugins/diddy/profiles';
import { usePreviewOverride } from '../plugins/diddy/previewOverride';
import {
  PresenceState,
  presenceMessage,
  resolvePresenceState,
  sameShownPresence,
} from '../utils/presenceState';

export type ShownPresence = {
  state: PresenceState;
  /** the user's own status message, if any */
  message?: string;
};

/**
 * The online state every view shows for a user (DM list, room header, member list, profile
 * card): Matrix presence combined with the status picked in Diddy. Undefined while unknown.
 */
export const usePresenceState = (userId: string | undefined): ShownPresence | undefined => {
  const mx = useMatrixClientOptional();
  const presence = useUserPresence(userId);
  const chosen = useDiddyProfile(mx ?? undefined, userId)?.status;
  // the profile editor's previews show the state the draft status will give (#105)
  const override = usePreviewOverride(userId)?.presence;

  // the previous object while state and message stay (a new lastActiveTs alone changes neither)
  const lastRef = useRef<ShownPresence | undefined>(undefined);
  const live = useMemo(() => {
    if (!presence) return undefined;
    const state = resolvePresenceState({
      presence: presence.presence,
      statusMsg: presence.status,
      lastActiveTs: presence.lastActiveTs,
      chosen,
    });
    if (!state) return undefined;
    const next: ShownPresence = { state, message: presenceMessage(presence.status) };
    return sameShownPresence(lastRef.current, next) ? lastRef.current : next;
  }, [presence, chosen]);
  lastRef.current = live;
  return override ?? live;
};
