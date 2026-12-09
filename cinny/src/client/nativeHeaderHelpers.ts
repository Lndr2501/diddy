/**
 * Pure helpers for native room header parity features:
 * - mapping sidecar `BackendMessage` attachments to `MediaItem` (Media & Files),
 * - finding / scanning room history by timestamp (Jump to Time),
 * - parsing `?rooms=` search params for room-scoped message search,
 * - computing `via` servers for `matrix.to` room links.
 *
 * Pure TypeScript, unit-tested in tests/nativeHeaderHelpers.test.cjs.
 */
import type { BackendHistoryPage, BackendMessage, BackendRoomMember } from './rustBackend';
import type { NativePowerLevels } from './nativeRoomSettings';
import { mergeChronologicalMessages } from './nativeTimelineStore';
import { MediaItem, mediaItemFromEvent } from '../app/plugins/mediaOverview';

export type HistoryScanSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Converts a sidecar `BackendMessage` to a `MediaItem` for the Media & Files overview.
 * Returns `undefined` for non-media, redacted, undecryptable, or edit (`m.replace`) events.
 */
export const mediaItemFromBackendMessage = (message: BackendMessage): MediaItem | undefined => {
  if (message.redacted || message.utd) return undefined;
  if (!isRecord(message.media) || typeof message.msgtype !== 'string') return undefined;
  const content: Record<string, unknown> = {
    msgtype: message.msgtype,
    body: message.body ?? '',
    ...message.media,
  };
  return mediaItemFromEvent({
    eventId: message.eventId,
    type: message.eventType,
    sender: message.sender,
    ts: message.timestampMs ?? undefined,
    content,
    redacted: message.redacted,
    relType: message.relation?.relType ?? undefined,
  });
};

const isJumpableMessage = (message: BackendMessage): boolean => {
  if (!message.eventId || message.eventId.startsWith('local:')) return false;
  if (message.redacted) return false;
  if (message.relation?.relType === 'm.replace') return false;
  if (message.eventType !== 'm.room.message' && message.eventType !== 'm.sticker') return false;
  return typeof message.timestampMs === 'number' && Number.isFinite(message.timestampMs);
};

/**
 * Finds the best message event ID for a target timestamp (Matrix `Direction.Forward` semantics):
 * the earliest visible message with `timestampMs >= targetTs`, or — when every message is older
 * than `targetTs` — the newest visible message so jumping to "now" lands on the latest message.
 */
export const findEventAtTimestamp = (
  messages: readonly BackendMessage[],
  targetTs: number
): string | undefined => {
  const candidates = messages
    .filter(isJumpableMessage)
    .sort((a, b) => (a.timestampMs as number) - (b.timestampMs as number));
  if (candidates.length === 0) return undefined;
  const atOrAfter = candidates.find((msg) => (msg.timestampMs as number) >= targetTs);
  if (atOrAfter) return atOrAfter.eventId;
  return candidates[candidates.length - 1].eventId;
};

const oldestTimestampOf = (messages: readonly BackendMessage[]): number | undefined => {
  let oldest: number | undefined;
  messages.forEach((msg) => {
    if (typeof msg.timestampMs === 'number' && Number.isFinite(msg.timestampMs)) {
      if (oldest === undefined || msg.timestampMs < oldest) oldest = msg.timestampMs;
    }
  });
  return oldest;
};

export type TimestampScanOptions = {
  maxPages?: number;
  pageSize?: number;
};

export type TimestampScanResult = {
  eventId?: string;
  messages: BackendMessage[];
  reachedStart: boolean;
  /** True when the scan cap was hit while the oldest message was still newer than `targetTs`. */
  truncated: boolean;
};

/**
 * Scans loaded room messages and, if needed, paginates backward through `backend_room_history`
 * until the history covers `targetTs` or the start of the room (or `maxPages`) is reached.
 */
export const scanHistoryForTimestamp = async (
  session: HistoryScanSession,
  roomId: string,
  targetTs: number,
  loadedMessages: readonly BackendMessage[] = [],
  initialPrevBatch: string | null = null,
  options: TimestampScanOptions = {}
): Promise<TimestampScanResult> => {
  let collected: BackendMessage[] = [...loadedMessages];
  let from: string | null = initialPrevBatch;
  const maxPages = Math.max(1, options.maxPages ?? 15);
  const limit = Math.max(1, options.pageSize ?? 100);

  let oldest = oldestTimestampOf(collected);
  let reachedStart = collected.length > 0 && from === null;

  // If no messages are loaded yet, fetch from the newest page first (`from: null`).
  let shouldStartFromNewest = collected.length === 0 && from === null;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (!shouldStartFromNewest && (reachedStart || (oldest !== undefined && oldest <= targetTs))) {
      break;
    }
    if (!shouldStartFromNewest && from === null) {
      reachedStart = true;
      break;
    }
    shouldStartFromNewest = false;
    // eslint-disable-next-line no-await-in-loop
    const page: BackendHistoryPage = await session.call<BackendHistoryPage>(
      'backend_room_history',
      {
        roomId,
        from,
        limit,
      }
    );
    const pageMessages = Array.isArray(page?.messages) ? page.messages : [];
    if (pageMessages.length > 0) {
      collected = mergeChronologicalMessages(collected, pageMessages);
      oldest = oldestTimestampOf(collected);
    }
    const nextFrom: string | null = page?.prevBatch ?? null;
    if (!nextFrom || nextFrom === from) {
      reachedStart = true;
      from = null;
      break;
    }
    from = nextFrom;
  }

  const truncated = !reachedStart && oldest !== undefined && oldest > targetTs;
  const eventId = truncated ? undefined : findEventAtTimestamp(collected, targetTs);
  return { eventId, messages: collected, reachedStart, truncated };
};

/** Parses the comma-separated `rooms` query parameter into unique non-empty room IDs. */
export const parseRoomsSearchParam = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  const seen = new Set<string>();
  const rooms: string[] = [];
  raw.split(',').forEach((entry) => {
    const trimmed = entry.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      rooms.push(trimmed);
    }
  });
  return rooms;
};

const mxIdServer = (userId: string): string | undefined => {
  const colon = userId.indexOf(':');
  if (colon <= 0 || colon >= userId.length - 1) return undefined;
  return userId.slice(colon + 1);
};

/**
 * Computes up to 3 `via` servers for a `matrix.to` room link on the native backend,
 * matching `plugins/via-servers.ts` (highest-power / creator server first, then top servers).
 */
export const viaServersFromNativeRoom = (
  creators: ReadonlySet<string> | undefined,
  powerLevels: NativePowerLevels | undefined,
  members: readonly Pick<BackendRoomMember, 'userId'>[] | undefined
): string[] => {
  let leadUserId: string | undefined;
  if (creators && creators.size > 0) {
    [leadUserId] = Array.from(creators);
  } else if (powerLevels?.users) {
    const defaultLevel = powerLevels.users_default ?? 0;
    Object.entries(powerLevels.users).forEach(([userId, level]) => {
      if (typeof level !== 'number' || level <= defaultLevel) return;
      if (!leadUserId || level > (powerLevels.users?.[leadUserId] ?? defaultLevel)) {
        leadUserId = userId;
      }
    });
  }

  const population: Record<string, number> = {};
  (members ?? []).forEach((member) => {
    const server = mxIdServer(member.userId);
    if (!server) return;
    population[server] = (population[server] ?? 0) + 1;
  });

  const sorted = Object.keys(population).sort((a, b) => population[b] - population[a]);
  const top3 = sorted.slice(0, 3);
  const leadServer = leadUserId ? mxIdServer(leadUserId) : undefined;
  if (!leadServer) return top3;
  const rest = top3.filter((server) => server !== leadServer);
  return [leadServer, ...rest.slice(0, 2)];
};
