/**
 * Pure TypeScript helpers for saved messages on the native desktop session.
 *
 * The list itself lives in global account data `app.diddy.saved_messages`
 * (handled by `nativeAccountData.ts` + `useSavedMessages.ts`). This module
 * resolves the referenced events for the Inbox → Saved view:
 *   1. checks already-loaded timeline messages for the room (zero IPC),
 *   2. calls `backend_room_event` when the sidecar supports it,
 *   3. falls back to recent `backend_room_messages` on older sidecars so
 *      recently saved messages still render without `backend_room_event`.
 */
import { asNativeError } from './nativeBackendError';
import type { BackendMessage } from './rustBackend';
import { savedMessagePreview } from '../app/utils/savedMessages';

export type NativeSavedMessageSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export type NativeSavedMessageLookupResult =
  | { status: 'found'; message: BackendMessage }
  | { status: 'missing' }
  | { status: 'unavailable' };

const RECENT_FALLBACK_LIMIT = 100;

/**
 * Looks up `eventId` in a list of room messages, folding any newer `m.replace` edit
 * or `m.room.redaction` targeting the event in the same slice.
 */
export const findSavedMessageInList = (
  messages: readonly BackendMessage[] | undefined,
  eventId: string
): BackendMessage | undefined => {
  if (!messages || messages.length === 0) return undefined;
  let base: BackendMessage | undefined;
  let redacted = false;
  let latestEdit: BackendMessage | undefined;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.eventId === eventId) {
      base = msg;
      if (msg.redacted) redacted = true;
    } else if (msg.eventType === 'm.room.redaction' && msg.redacts === eventId) {
      redacted = true;
    } else if (
      msg.relation?.relType === 'm.replace' &&
      msg.relation.eventId === eventId &&
      !msg.redacted
    ) {
      if (!latestEdit || (msg.timestampMs ?? 0) >= (latestEdit.timestampMs ?? 0)) {
        latestEdit = msg;
      }
    }
  }

  if (!base) return undefined;
  if (redacted) return { ...base, redacted: true };
  if (latestEdit && latestEdit.sender === base.sender) {
    const replacement = latestEdit.newContent;
    const editedBody =
      typeof replacement?.body === 'string' ? replacement.body : latestEdit.body ?? base.body;
    const editedMsgtype =
      typeof replacement?.msgtype === 'string' ? replacement.msgtype : base.msgtype;
    return {
      ...base,
      body: editedBody,
      msgtype: editedMsgtype,
    };
  }
  return base;
};

/**
 * Resolves a single saved message event on the native backend.
 */
export const loadNativeSavedMessage = async (
  session: NativeSavedMessageSession,
  roomId: string,
  eventId: string,
  cachedMessages?: readonly BackendMessage[]
): Promise<NativeSavedMessageLookupResult> => {
  const cached = findSavedMessageInList(cachedMessages, eventId);
  if (cached) {
    return cached.redacted ? { status: 'missing' } : { status: 'found', message: cached };
  }

  try {
    const event = await session.call<BackendMessage | null>('backend_room_event', {
      roomId,
      eventId,
    });
    if (!event || event.redacted) return { status: 'missing' };
    return { status: 'found', message: event };
  } catch (err) {
    const nativeErr = asNativeError(err);
    if (nativeErr.code === 'not_installed') {
      try {
        const recent = await session.call<BackendMessage[]>('backend_room_messages', {
          roomId,
          limit: RECENT_FALLBACK_LIMIT,
        });
        const match = findSavedMessageInList(recent, eventId);
        if (!match) return { status: 'unavailable' };
        return match.redacted ? { status: 'missing' } : { status: 'found', message: match };
      } catch {
        return { status: 'unavailable' };
      }
    }
    if (
      nativeErr.code === 'forbidden' ||
      nativeErr.errcode === 'M_NOT_FOUND' ||
      nativeErr.status === 404
    ) {
      return { status: 'missing' };
    }
    if (nativeErr.retryable || nativeErr.code === 'stale_session') {
      return { status: 'unavailable' };
    }
    return { status: 'missing' };
  }
};

/** Formats a short plain-text preview for a native `BackendMessage`, matching `savedMessagePreview`. */
export const nativeSavedMessagePreview = (message: BackendMessage): string => {
  if (message.utd) return 'Encrypted message';
  const content: Record<string, unknown> = {
    ...(message.media ?? {}),
    ...(message.msgtype ? { msgtype: message.msgtype } : {}),
    ...(message.body !== null ? { body: message.body } : {}),
  };
  return savedMessagePreview(message.eventType, content);
};
