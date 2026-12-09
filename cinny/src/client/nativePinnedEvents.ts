/**
 * Pinned messages on the native desktop session (Rust sidecar).
 *
 * Reads `m.room.pinned_events` via `backend_room_state`, resolves the pinned
 * events from already-loaded timeline messages and bounded `backend_room_history`
 * pages (the sidecar has no single-event fetch command yet), and unpins via
 * `backend_send_state`. Pure TypeScript; unit-tested in tests/nativePinnedEvents.test.cjs.
 */
import { asNativeError } from './nativeBackendError';
import { mergeChronologicalMessages } from './nativeTimelineStore';
import type { BackendHistoryPage, BackendMessage } from './rustBackend';

export type PinnedEventsSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

const PINNED_EVENTS_TYPE = 'm.room.pinned_events';
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 6;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Extracts unique, non-empty pinned event IDs from `m.room.pinned_events` state events. */
export const parsePinnedEventIds = (
  stateEvents: readonly Record<string, unknown>[] | undefined | null
): string[] => {
  if (!Array.isArray(stateEvents) || stateEvents.length === 0) return [];
  const first = stateEvents[0];
  const content = isRecord(first?.content) ? first.content : undefined;
  const raw = content?.pinned;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  raw.forEach((item) => {
    if (typeof item === 'string' && item.trim() && !seen.has(item)) {
      seen.add(item);
      ids.push(item);
    }
  });
  return ids;
};

/** Reads `m.room.pinned_events` from the sidecar for one room. */
export const fetchNativePinnedEventIds = async (
  session: PinnedEventsSession,
  roomId: string
): Promise<string[]> => {
  try {
    const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
      roomId,
      eventType: PINNED_EVENTS_TYPE,
      stateKey: '',
    });
    return parsePinnedEventIds(events);
  } catch (err) {
    const nativeErr = asNativeError(err);
    if (nativeErr.code === 'unknown' || nativeErr.code === 'not_installed') return [];
    throw nativeErr;
  }
};

export type ResolvePinnedOptions = {
  maxPages?: number;
  pageSize?: number;
};

export type ResolvedPinnedResult = {
  /** Chronological messages collected (including edits/redactions/replies for folding). */
  messages: BackendMessage[];
  /** Pinned event IDs that were not found within the loaded messages and scanned history pages. */
  missingIds: Set<string>;
};

/**
 * Resolves pinned event IDs against already-loaded messages first, then scans
 * backward through `backend_room_history` (up to `maxPages`) until every pinned
 * event is found or the beginning of the room is reached.
 */
export const resolveNativePinnedMessages = async (
  session: PinnedEventsSession,
  roomId: string,
  pinnedIds: readonly string[],
  existingMessages: readonly BackendMessage[] = [],
  options: ResolvePinnedOptions = {}
): Promise<ResolvedPinnedResult> => {
  const wanted = new Set(pinnedIds);
  let collected: BackendMessage[] = [...existingMessages];
  if (wanted.size === 0) {
    return { messages: collected, missingIds: new Set() };
  }

  const foundIds = new Set<string>();
  collected.forEach((msg) => {
    if (wanted.has(msg.eventId)) foundIds.add(msg.eventId);
  });

  if (foundIds.size < wanted.size) {
    const maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES);
    const limit = Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE);
    let from: string | null = null;
    for (let pageIndex = 0; pageIndex < maxPages && foundIds.size < wanted.size; pageIndex += 1) {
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
        pageMessages.forEach((msg) => {
          if (wanted.has(msg.eventId)) foundIds.add(msg.eventId);
        });
      }
      const nextFrom: string | null = page?.prevBatch ?? null;
      if (!nextFrom || nextFrom === from) break;
      from = nextFrom;
    }
  }

  const missingIds = new Set<string>();
  wanted.forEach((id) => {
    if (!foundIds.has(id)) missingIds.add(id);
  });

  return { messages: collected, missingIds };
};

/** Removes one event ID from `m.room.pinned_events` and writes the updated state event. */
export const unpinNativeEvent = async (
  session: PinnedEventsSession,
  roomId: string,
  eventId: string
): Promise<string[]> => {
  try {
    const current = await fetchNativePinnedEventIds(session, roomId);
    const next = current.filter((id) => id !== eventId);
    await session.call<string>('backend_send_state', {
      roomId,
      eventType: PINNED_EVENTS_TYPE,
      stateKey: '',
      content: { pinned: next },
    });
    return next;
  } catch (err) {
    throw asNativeError(err);
  }
};
