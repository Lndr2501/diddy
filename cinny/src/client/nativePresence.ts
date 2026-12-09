import type { NativeSession } from './nativeSession';
import type { PresenceForStatus } from '../app/plugins/diddy/dnd';

/**
 * Matrix presence on the native backend. The sidecar command `backend_set_presence` sets the
 * presence the sync loop announces (`set_presence` of `/sync`) and sends `PUT /presence/{user}/status`
 * with the optional status message, like the JS shell's `applyPresence`. Until `rust-core/` serves
 * it, `NativeSession.call` rejects with `not_installed`.
 */
export type BackendSetPresenceRequest = PresenceForStatus;

export const setNativePresence = (
  session: NativeSession,
  presence: PresenceForStatus
): Promise<unknown> =>
  session.call('backend_set_presence', {
    presence: presence.presence,
    ...(presence.statusMsg ? { statusMsg: presence.statusMsg } : {}),
  });
