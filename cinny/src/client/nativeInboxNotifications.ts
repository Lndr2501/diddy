/**
 * Pure TypeScript logic for Inbox → Notifications on the native desktop session.
 *
 * Calls the sidecar command `backend_notifications` (backed by
 * `GET /_matrix/client/v3/notifications`, with SDK decryption of encrypted events)
 * and groups consecutive notifications by room just like the JS Notifications page.
 */
import { asNativeError } from './nativeBackendError';
import type {
  BackendNotification,
  BackendNotificationsOptions,
  BackendNotificationsPage,
} from './rustBackend';

export type NativeNotificationsSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export type NativeNotificationGroup = {
  roomId: string;
  notifications: BackendNotification[];
};

export const fetchNativeNotifications = async (
  session: NativeNotificationsSession,
  options: BackendNotificationsOptions = {}
): Promise<BackendNotificationsPage> => {
  try {
    const args: Record<string, unknown> = {};
    if (options.from) args.from = options.from;
    if (typeof options.limit === 'number') args.limit = options.limit;
    if (options.only) args.only = options.only;
    return await session.call<BackendNotificationsPage>('backend_notifications', args);
  } catch (err) {
    throw asNativeError(err);
  }
};

/**
 * Groups consecutive notifications from joined rooms by `roomId`, deduplicating by event ID
 * across pages when `seenEventIds` is supplied.
 */
export const groupNativeNotifications = (
  notifications: readonly BackendNotification[],
  allowedRooms: ReadonlySet<string>,
  seenEventIds?: Set<string>
): NativeNotificationGroup[] => {
  const groups: NativeNotificationGroup[] = [];
  notifications.forEach((notification) => {
    if (!allowedRooms.has(notification.roomId)) return;
    const eventId = notification.event?.eventId;
    if (seenEventIds && eventId) {
      const key = `${notification.roomId}\u0000${eventId}`;
      if (seenEventIds.has(key)) return;
      seenEventIds.add(key);
    }
    const last = groups[groups.length - 1];
    if (last && last.roomId === notification.roomId) {
      last.notifications.push(notification);
      return;
    }
    groups.push({
      roomId: notification.roomId,
      notifications: [notification],
    });
  });
  return groups;
};

/** Appends a page of notification groups, merging across the boundary if the room matches. */
export const appendNotificationGroups = (
  existing: readonly NativeNotificationGroup[],
  incoming: readonly NativeNotificationGroup[]
): NativeNotificationGroup[] => {
  if (incoming.length === 0) return existing.slice();
  if (existing.length === 0) {
    return incoming.map((group) => ({
      roomId: group.roomId,
      notifications: [...group.notifications],
    }));
  }
  const result = existing.map((group) => ({
    roomId: group.roomId,
    notifications: [...group.notifications],
  }));
  incoming.forEach((group) => {
    const last = result[result.length - 1];
    if (last && last.roomId === group.roomId) {
      last.notifications.push(...group.notifications);
    } else {
      result.push({
        roomId: group.roomId,
        notifications: [...group.notifications],
      });
    }
  });
  return result;
};

/** True when push actions include a `highlight` tweak (not explicitly set to `false`). */
export const notificationHasHighlight = (notification: BackendNotification): boolean =>
  Array.isArray(notification.actions) &&
  notification.actions.some(
    (action) =>
      typeof action === 'object' &&
      action !== null &&
      (action as Record<string, unknown>).set_tweak === 'highlight' &&
      (action as Record<string, unknown>).value !== false
  );

/** True when the running sidecar does not yet implement `backend_notifications`. */
export const isNotificationsUnsupportedError = (error: unknown): boolean =>
  asNativeError(error).code === 'not_installed';
