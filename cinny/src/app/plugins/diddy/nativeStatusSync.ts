import { useEffect, useRef } from 'react';
import type { NativeSession } from '../../../client/nativeSession';
import { setNativePresence } from '../../../client/nativePresence';
import { APP_VERSION } from '../../appInfo';
import { useShareVersion } from '../../state/versionShare';
import { clientVersionOutdated } from './clientVersion';
import { presenceForStatus, resolveMyStatus } from './dnd';
import {
  patchNativeMyProfile,
  useNativeDiddyProfile,
  useNativeOptionsRooms,
  useNativeOwnProfileKnown,
} from './nativeProfiles';
import { getLocalStatus, storeLocalStatus } from './status';

/**
 * The native counterparts of `useDiddyStatusSync` and `useClientVersionSync`:
 *  - keeps this device's copy of your status in step with the synced profile (so Do Not Disturb
 *    chosen on another device silences sounds and notifications here too, #71),
 *  - announces the status as Matrix presence (`backend_set_presence`) once the own profile is
 *    read and whenever the status changes,
 *  - writes the Diddy version into your profile after an update or when you switch sharing,
 *    once per version in a row so a failing write never loops.
 */
export const useNativeStatusSync = (session: NativeSession): void => {
  const userId = session.identity()?.userId;
  const profile = useNativeDiddyProfile(session, userId);
  const known = useNativeOwnProfileKnown(session);
  const optionsRooms = useNativeOptionsRooms(session);
  const share = useShareVersion();
  const profileStatus = profile?.status;
  const appliedPresence = useRef<{ session: NativeSession; status: string }>();
  const attemptedVersion = useRef<string>();

  useEffect(() => {
    if (profileStatus) storeLocalStatus(profileStatus);
  }, [profileStatus]);

  useEffect(() => {
    if (!known) return;
    const status = resolveMyStatus(profileStatus, getLocalStatus());
    if (appliedPresence.current?.session === session && appliedPresence.current.status === status) {
      return;
    }
    const entry = { session, status };
    appliedPresence.current = entry;
    // presence may be disabled on the server, or missing in an older helper: the profile stays
    setNativePresence(session, presenceForStatus(status)).catch(() => {
      if (appliedPresence.current === entry) appliedPresence.current = undefined;
    });
  }, [session, known, profileStatus]);

  const hasOptionsRoom = optionsRooms.length > 0;
  useEffect(() => {
    // the stored profile is only known once its first read is through; writing earlier would
    // wipe it. Without an options room the profile lives in account data only: nothing to stamp.
    if (!known || !hasOptionsRoom) return;
    const version = share ? APP_VERSION : undefined;
    if (!clientVersionOutdated(profile, version)) return;
    const key = version ?? 'hidden';
    if (attemptedVersion.current === key) return;
    attemptedVersion.current = key;
    // the write stamps the version (or removes it), everything else stays as it is
    patchNativeMyProfile(session, {}).catch(() => undefined);
  }, [session, known, hasOptionsRoom, share, profile]);
};
