/**
 * Pure notification, unread-delta, window-title, and global-shortcut rules for the native
 * Rust backend shell (`NativeClientNonUIFeatures.tsx`). No React, DOM, or `matrix-js-sdk`
 * runtime imports, so every rule is unit-tested in plain Node
 * (`cinny/tests/nativeNotifications.test.cjs`).
 */
import type { BackendRoomEphemeral } from './backendSyncLoop';
import type { BackendMessage, BackendRoom } from './rustBackend';

export type UnreadSnapshotEntry = {
  total: number;
  highlight: number;
};

export type UnreadIncrease = {
  roomId: string;
  prevTotal: number;
  prevHighlight: number;
  nextTotal: number;
  nextHighlight: number;
  isHighlight: boolean;
};

export type UnreadDiff = {
  increased: UnreadIncrease[];
  cleared: string[];
  next: Map<string, UnreadSnapshotEntry>;
};

const POLL_START_TYPES = new Set([
  'm.poll.start',
  'org.matrix.msc3381.poll.start',
  'org.matrix.msc3381.poll.unstable.start',
]);

const PREVIEW_MAX = 120;

/** Snapshots the server-reported unread/highlight counts of all non-space joined rooms. */
export const snapshotNativeUnread = (
  roomsById: Readonly<Record<string, BackendRoom>>
): Map<string, UnreadSnapshotEntry> => {
  const map = new Map<string, UnreadSnapshotEntry>();
  Object.values(roomsById).forEach((room) => {
    if (room.isSpace) return;
    map.set(room.roomId, {
      total: room.notifications ?? 0,
      highlight: room.highlights ?? 0,
    });
  });
  return map;
};

/**
 * Compares two room snapshots to find rooms that gained notifications/highlights (excluding
 * muted rooms and spaces) and rooms whose unread count dropped back to zero.
 */
export const diffNativeUnread = (
  prev: ReadonlyMap<string, UnreadSnapshotEntry>,
  roomsById: Readonly<Record<string, BackendRoom>>,
  mutedRoomIds: ReadonlySet<string>
): UnreadDiff => {
  const next = snapshotNativeUnread(roomsById);
  const increased: UnreadIncrease[] = [];
  const cleared: string[] = [];

  next.forEach((counts, roomId) => {
    const before = prev.get(roomId) ?? { total: 0, highlight: 0 };
    if (
      !mutedRoomIds.has(roomId) &&
      (counts.total > before.total || counts.highlight > before.highlight)
    ) {
      increased.push({
        roomId,
        prevTotal: before.total,
        prevHighlight: before.highlight,
        nextTotal: counts.total,
        nextHighlight: counts.highlight,
        isHighlight: counts.highlight > before.highlight,
      });
    } else if ((before.total > 0 || before.highlight > 0) && counts.total === 0 && counts.highlight === 0) {
      cleared.push(roomId);
    }
  });

  // Rooms that disappeared (left/kicked) also clear any active toast/notification for them.
  prev.forEach((before, roomId) => {
    if (!next.has(roomId) && (before.total > 0 || before.highlight > 0)) {
      cleared.push(roomId);
    }
  });

  return { increased, cleared, next };
};

/** Whether a sidecar `BackendMessage` represents a user-facing notifying event from someone else. */
export const isNativeNotificationMessage = (
  msg: BackendMessage | undefined,
  myUserId: string | undefined
): boolean => {
  if (!msg || !msg.eventId || !msg.sender) return false;
  if (myUserId && msg.sender === myUserId) return false;
  if (msg.redacted) return false;
  if (msg.relation?.relType === 'm.replace') return false;
  return (
    msg.eventType === 'm.room.message' ||
    msg.eventType === 'm.sticker' ||
    POLL_START_TYPES.has(msg.eventType)
  );
};

const stripReplyFallback = (body: string): string => {
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && lines[i].startsWith('>')) i += 1;
  if (i > 0 && i < lines.length && lines[i].trim() === '') return lines.slice(i + 1).join('\n');
  return body;
};

const shorten = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : flat;
};

/** One-line toast preview for a `BackendMessage`, matching `messagePreview` in `toastLogic.ts`. */
export const nativeMessagePreview = (msg: BackendMessage): string => {
  if (msg.utd) return '';
  if (msg.eventType === 'm.sticker') return 'Sticker';
  if (POLL_START_TYPES.has(msg.eventType)) return msg.body ? shorten(msg.body) : 'Poll';
  if (msg.eventType !== 'm.room.message') return '';
  if (msg.msgtype === 'm.image') return 'Image';
  if (msg.msgtype === 'm.video') return 'Video';
  if (msg.msgtype === 'm.audio') return 'Audio';
  if (msg.msgtype === 'm.file') return 'File';
  if (msg.msgtype === 'm.location') return 'Location';
  if (typeof msg.formattedBody === 'string' && msg.formattedBody.includes('data-mx-spoiler')) {
    return 'Spoiler';
  }
  if (typeof msg.body !== 'string') return '';
  return shorten(stripReplyFallback(msg.body));
};

/** Room IDs where an ephemeral sync delta carries a read receipt from `myUserId`. */
export const roomsWithOwnReceipt = (
  ephemeral: readonly BackendRoomEphemeral[] | undefined,
  myUserId: string | undefined
): string[] => {
  if (!ephemeral || !myUserId) return [];
  const rooms: string[] = [];
  ephemeral.forEach((item) => {
    if (item.receipts?.some((receipt) => receipt.userId === myUserId)) {
      rooms.push(item.roomId);
    }
  });
  return rooms;
};

/** Formats the browser/window title identically to `TitleUpdater` in `ClientNonUIFeatures.tsx`. */
export const formatNativeWindowTitle = (
  roomName: string | undefined,
  spaceName: string | undefined,
  appName: string
): string => {
  const parts: string[] = [];
  if (roomName) parts.push(roomName);
  if (spaceName) parts.push(spaceName);
  parts.push(appName);
  return parts.join(' – ');
};

/** Whether a global `Escape` keydown should mark the active room as read. */
export const shouldTriggerEscapeMarkRead = (opts: {
  key: string;
  defaultPrevented: boolean;
  hasOpenPortal: boolean;
  activeRoomId: string | undefined;
}): boolean =>
  opts.key === 'Escape' && !opts.defaultPrevented && !opts.hasOpenPortal && Boolean(opts.activeRoomId);
