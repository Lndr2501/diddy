import type { NativeSession } from './nativeSession';

/**
 * Contact details and email notifications on the native backend. The wire shapes follow the
 * Matrix endpoints (`GET /account/3pid`, `GET /pushers`, `POST /pushers/set`); the sidecar
 * commands `backend_threepids`, `backend_pushers` and `backend_set_pusher` serve them. Until
 * `rust-core/` has them, `NativeSession.call` rejects with `not_installed`.
 */

export type BackendThreePid = {
  medium: string;
  address: string;
  validatedAt?: number;
  addedAt?: number;
};

export type BackendPusher = {
  pushkey: string;
  kind: string;
  app_id: string;
  app_display_name?: string;
  device_display_name?: string;
  lang?: string;
  data?: Record<string, unknown>;
};

/** `kind: null` removes the pusher. */
export type BackendPusherRequest = Omit<BackendPusher, 'kind'> & { kind: string | null };

export type EmailNotificationState = { enabled: boolean; email?: string };

export const listNativeThreePids = async (session: NativeSession): Promise<BackendThreePid[]> => {
  const result = await session.call<{ threepids?: BackendThreePid[] }>('backend_threepids');
  return result.threepids ?? [];
};

export const listNativePushers = async (session: NativeSession): Promise<BackendPusher[]> => {
  const result = await session.call<{ pushers?: BackendPusher[] }>('backend_pushers');
  return result.pushers ?? [];
};

export const setNativePusher = (
  session: NativeSession,
  pusher: BackendPusherRequest
): Promise<unknown> => session.call('backend_set_pusher', { pusher });

/** The email addresses on the account. */
export const emailAddressesOf = (threepids: BackendThreePid[]): string[] =>
  threepids.filter((id) => id.medium === 'email').map((id) => id.address);

/** Same rule as the JS shell's `useEmailNotifications`: the email pusher of one of the addresses. */
export const emailNotificationState = (
  threepids: BackendThreePid[],
  pushers: BackendPusher[]
): EmailNotificationState => {
  const emails = emailAddressesOf(threepids);
  if (emails.length === 0) return { enabled: false };
  const emailPusher = pushers.find(
    (pusher) => pusher.app_id === 'm.email' && emails.includes(pusher.pushkey)
  );
  if (emailPusher?.pushkey) return { enabled: true, email: emailPusher.pushkey };
  return { enabled: false, email: emails[0] };
};

/** The pusher the JS shell sets for an address (the same body, so both shells agree). */
export const emailPusherRequest = (email: string, enable: boolean): BackendPusherRequest =>
  enable
    ? {
        kind: 'email',
        app_id: 'm.email',
        pushkey: email,
        app_display_name: 'Email Notifications',
        device_display_name: email,
        lang: 'en',
        data: { brand: 'Diddy' },
      }
    : { pushkey: email, app_id: 'm.email', kind: null };
