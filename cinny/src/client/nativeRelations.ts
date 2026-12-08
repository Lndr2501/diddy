/**
 * Reply, edit and reaction events for the native session (issue #309). The
 * sidecar already has a generic `backend_send_event` (encrypted in encrypted
 * rooms — except `m.reaction`, which matrix-sdk never encrypts, so its
 * `m.relates_to` stays readable to the server) and `backend_redact`, so the
 * relation payloads are built here, typed and validated, and sent through it.
 *
 * The shapes are the ones the composer (`RoomInput.getReplyContent`), the
 * message editor (`MessageEditor`) and `getReactionContent` (`utils/room.ts`)
 * send through matrix-js-sdk today. Deleting is `backendRedact`.
 * Tested in cinny/tests/nativeRelations.test.cjs.
 *
 * Input errors name the offending field, never its value, and message bodies
 * are never put into an error text.
 */

export type RelationSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

/** A message body as the composer builds it: `body` plus optional rich text and mentions. */
export type RelationMessageContent = {
  msgtype: string;
  body: string;
  format?: string;
  formatted_body?: string;
  'm.mentions'?: { user_ids?: string[]; room?: boolean };
  [key: string]: unknown;
};

export class RelationInputError extends Error {
  readonly field: string;

  constructor(field: string, problem: string) {
    super(`${field} ${problem}`);
    this.name = 'RelationInputError';
    this.field = field;
  }
}

const requireText = (field: string, value: unknown): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RelationInputError(field, 'must be a non-empty string');
  }
  return value;
};

const requireContent = (content: RelationMessageContent): RelationMessageContent => {
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    throw new RelationInputError('content', 'must be an object');
  }
  requireText('msgtype', content.msgtype);
  requireText('body', content.body);
  return content;
};

export type ReplyTarget = {
  /** The event being answered. */
  eventId: string;
  /** Set when the answer goes into a thread: the thread's root event. */
  threadRootId?: string;
  /**
   * Only with `threadRootId`: the answered event is just the newest of the thread (a plain thread
   * message), not a message the user chose to answer. Sent as `is_falling_back: true`.
   */
  fallback?: boolean;
};

/**
 * A reply: the message plus `m.in_reply_to`. In a thread the relation is
 * `m.thread` on the root with `is_falling_back: false`, as the composer sends it.
 */
export const replyRelation = (target: ReplyTarget): Record<string, unknown> => {
  const relatesTo: Record<string, unknown> = {
    'm.in_reply_to': { event_id: requireText('replyToEventId', target?.eventId) },
  };
  if (target.threadRootId !== undefined) {
    relatesTo.event_id = requireText('threadRootId', target.threadRootId);
    relatesTo.rel_type = 'm.thread';
    relatesTo.is_falling_back = target.fallback === true;
  }
  return relatesTo;
};

/** The reply (or thread) relation of a message: the content plus `m.relates_to`. */
export const buildReplyContent = (
  content: RelationMessageContent,
  target: ReplyTarget
): Record<string, unknown> => {
  const message = requireContent(content);
  return { ...message, 'm.relates_to': replyRelation(target) };
};

/**
 * An edit: the new content under `m.new_content`, the fallback body with a
 * `* ` prefix for clients that cannot show edits, and `m.replace` on the
 * original event.
 */
export const buildEditContent = (
  eventId: string,
  newContent: RelationMessageContent
): Record<string, unknown> => {
  const target = requireText('eventId', eventId);
  const replacement = requireContent(newContent);
  return {
    ...replacement,
    body: `* ${replacement.body}`,
    'm.new_content': replacement,
    'm.relates_to': { event_id: target, rel_type: 'm.replace' },
  };
};

/** A reaction: `m.annotation` on the event, with the emoji (or custom key) and an optional shortcode. */
export const buildReactionContent = (
  eventId: string,
  key: string,
  shortcode?: string
): Record<string, unknown> => ({
  'm.relates_to': {
    event_id: requireText('eventId', eventId),
    key: requireText('key', key),
    rel_type: 'm.annotation',
  },
  ...(shortcode ? { shortcode } : {}),
});

const send = (
  session: RelationSession,
  roomId: string,
  eventType: string,
  content: Record<string, unknown>,
  txnId?: string
): Promise<string> =>
  session.call<string>('backend_send_event', {
    roomId: requireText('roomId', roomId),
    eventType,
    content,
    txnId,
  });

/** Sends a reply; resolves to the new event id. `txnId` makes a retry the same send. */
export const sendReply = async (
  session: RelationSession,
  roomId: string,
  content: RelationMessageContent,
  target: ReplyTarget,
  txnId?: string
): Promise<string> => {
  const built = buildReplyContent(content, target);
  return send(session, roomId, 'm.room.message', built, txnId);
};

/** Sends an edit of `eventId`; resolves to the id of the edit event. */
export const sendEdit = async (
  session: RelationSession,
  roomId: string,
  eventId: string,
  newContent: RelationMessageContent,
  txnId?: string
): Promise<string> =>
  send(session, roomId, 'm.room.message', buildEditContent(eventId, newContent), txnId);

/** Sends a reaction to `eventId`; resolves to the reaction event id (what `backend_redact` takes to undo it). */
export const sendReaction = async (
  session: RelationSession,
  roomId: string,
  eventId: string,
  key: string,
  shortcode?: string,
  txnId?: string
): Promise<string> =>
  send(session, roomId, 'm.reaction', buildReactionContent(eventId, key, shortcode), txnId);
