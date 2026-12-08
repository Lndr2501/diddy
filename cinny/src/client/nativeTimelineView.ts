/**
 * What the chat shows for the native session (issue #297, #300): the flat list of events the
 * sidecar returns, folded into display items. Pure TypeScript, no React and no matrix-js-sdk, so
 * the folding is tested on its own (cinny/tests/nativeTimelineView.test.cjs).
 *
 * - Edits (`m.replace`) are not items: the latest edit of the same sender replaces the text of the
 *   original and marks it edited. An edit that is redacted, from someone else or without a loaded
 *   original changes nothing.
 * - Reactions (`m.annotation`) are not items either: they are counted per key on the event they
 *   answer. A redacted reaction is a removed one.
 * - Redactions show as "deleted"; state events, redaction events and event types the chat has no
 *   rendering for are left out.
 * - Reply fallbacks (`> <@a> quoted`, `<mx-reply>`) are cut from the text; the reply shows its
 *   target as a preview instead.
 * - Thread replies (`m.thread`) belong to their thread: the main timeline (`scope: 'main'`) leaves
 *   them out and shows a summary (`threadSummary`) on the root; the thread panel asks for
 *   `scope: { threadRootId }` and gets the root followed by its replies.
 * - Our own unconfirmed sends come in with the `local:<txnId>` event id of the timeline's local
 *   echo and carry their sending/failed status.
 */
import type { BackendMediaSource, BackendMessage, BackendThreadSummary } from './rustBackend';
import type { LocalEcho } from './nativeRoomTimeline';

const LOCAL_ID_PREFIX = 'local:';

export type NativeItemKind =
  | 'text'
  | 'notice'
  | 'emote'
  | 'image'
  | 'video'
  | 'audio'
  | 'file'
  | 'undecryptable'
  | 'redacted'
  | 'unsupported';

export type NativeReaction = {
  key: string;
  count: number;
  /** User ids, in the order their reactions arrived. */
  senders: string[];
  /** Whether we reacted with this key. */
  mine: boolean;
  /** Our reaction's event id: what takes it back. Absent when we did not react. */
  mineEventId?: string;
};

export type NativeMedia = {
  source: BackendMediaSource;
  mimetype: string;
  filename: string;
  size?: number;
  width?: number;
  height?: number;
};

export type NativeReplyPreview = {
  eventId: string;
  /** Absent when the answered event is not loaded (older than the loaded history). */
  sender?: string;
  body?: string;
  kind?: NativeItemKind;
};

/** The thread a root starts: the server's count, raised by the replies that are loaded. */
export type NativeThreadSummary = BackendThreadSummary;

export type NativeTimelineItem = {
  eventId: string;
  eventType: string;
  sender: string;
  timestampMs: number | null;
  kind: NativeItemKind;
  body: string;
  /** Sanitised by the renderer; absent for plain text. */
  formattedBody?: string;
  edited: boolean;
  mine: boolean;
  replyTo?: NativeReplyPreview;
  /** Set for a message in a thread: the thread's root. */
  threadRootId?: string;
  /** Set on a thread's root: how many replies it has and who answered last. */
  threadSummary?: NativeThreadSummary;
  media?: NativeMedia;
  reactions: NativeReaction[];
  /** Same sender as the item before and close in time: the view may skip the name. */
  collapse: boolean;
  /** Only for our own unconfirmed sends. */
  status?: 'sending' | 'failed';
  error?: string;
  txnId?: string;
};

/**
 * Which items to build: `all` keeps every message (the default), `main` leaves thread replies out
 * (their roots stay and carry the summary), `{ threadRootId }` is one thread: the root and replies.
 */
export type TimelineScope = 'all' | 'main' | { threadRootId: string };

export type BuildOptions = {
  scope?: TimelineScope;
  /** The signed-in user id: marks our messages and reactions. */
  userId: string;
  /** Unconfirmed sends by transaction id (`NativeRoomTimelineState.pending`). */
  pending?: Record<string, LocalEcho>;
  /** Messages by the same sender within this window collapse (default 5 minutes). */
  collapseWindowMs?: number;
};

const REPLACE = 'm.replace';
const ANNOTATION = 'm.annotation';
const THREAD = 'm.thread';

const isRelationEvent = (message: BackendMessage): boolean =>
  message.eventType === 'm.reaction' || message.relation?.relType === REPLACE;

/** Cuts the plain-text reply fallback: the `> ` quote lines and the blank line after them. */
export const stripReplyFallback = (body: string): string => {
  if (!body.startsWith('> ')) return body;
  const lines = body.split('\n');
  let index = 0;
  while (index < lines.length && lines[index].startsWith('>')) index += 1;
  if (lines[index] === '') index += 1;
  return lines.slice(index).join('\n');
};

/** Cuts the HTML reply fallback (`<mx-reply>`). */
export const stripReplyFallbackHtml = (html: string): string =>
  html.replace(/^\s*<mx-reply>[\s\S]*?<\/mx-reply>/, '');

/**
 * The text of an edit event: its `body` carries a `* ` marker for clients without edit support.
 * Only the marker at the very start goes; a `* ` inside the text stays.
 */
export const stripEditMarker = (text: string): string =>
  text.startsWith('* ') ? text.slice(2) : text;

const kindOf = (message: BackendMessage): NativeItemKind => {
  if (message.redacted) return 'redacted';
  if (message.utd) return 'undecryptable';
  if (message.eventType === 'm.sticker') return 'image';
  if (message.eventType !== 'm.room.message') return 'unsupported';
  switch (message.msgtype) {
    case 'm.text':
    case undefined:
    case null:
      return 'text';
    case 'm.notice':
      return 'notice';
    case 'm.emote':
      return 'emote';
    case 'm.image':
      return message.media ? 'image' : 'unsupported';
    case 'm.video':
      return message.media ? 'video' : 'unsupported';
    case 'm.audio':
      return message.media ? 'audio' : 'unsupported';
    case 'm.file':
      return message.media ? 'file' : 'unsupported';
    default:
      return 'unsupported';
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The attachment of an event, as `backend_media_download` takes it; `undefined` when it has none. */
export const mediaOf = (message: BackendMessage): NativeMedia | undefined => {
  const {media} = message;
  if (!isRecord(media)) return undefined;
  let source: BackendMediaSource | undefined;
  if (isRecord(media.file)) source = { file: media.file };
  else if (typeof media.url === 'string' && media.url.startsWith('mxc://')) {
    source = { url: media.url };
  }
  if (!source) return undefined;
  const info = isRecord(media.info) ? media.info : {};
  const filename = (typeof media.filename === 'string' && media.filename) || message.body || 'file';
  return {
    source,
    mimetype: typeof info.mimetype === 'string' ? info.mimetype : 'application/octet-stream',
    filename,
    size: numberOf(info.size),
    width: numberOf(info.w),
    height: numberOf(info.h),
  };
};

type EditOf = { message: BackendMessage; order: number };

const timeOf = (message: BackendMessage): number =>
  typeof message.timestampMs === 'number' ? message.timestampMs : Number.MAX_SAFE_INTEGER;

/** The newest edit of each event, from the edit's sender being the original's sender. */
const latestEdits = (messages: readonly BackendMessage[]): Map<string, BackendMessage> => {
  const senderOf = new Map<string, string>();
  messages.forEach((message) => senderOf.set(message.eventId, message.sender));
  const latest = new Map<string, EditOf>();
  messages.forEach((message, order) => {
    const target = message.relation?.eventId;
    if (message.relation?.relType !== REPLACE || !target || message.redacted || message.utd) return;
    if (message.eventType !== 'm.room.message') return;
    if (senderOf.get(target) !== message.sender) return;
    const prior = latest.get(target);
    if (!prior || timeOf(message) >= timeOf(prior.message)) latest.set(target, { message, order });
  });
  const result = new Map<string, BackendMessage>();
  latest.forEach((edit, target) => result.set(target, edit.message));
  return result;
};

/** Reactions per answered event: unique sender and key pairs, redacted ones gone. */
const reactionsByTarget = (
  messages: readonly BackendMessage[],
  userId: string
): Map<string, NativeReaction[]> => {
  const result = new Map<string, NativeReaction[]>();
  const seen = new Set<string>();
  messages.forEach((message) => {
    const {relation} = message;
    if (message.eventType !== 'm.reaction' || message.redacted) return;
    if (relation?.relType !== ANNOTATION || !relation.eventId || !relation.key) return;
    const dedupe = `${relation.eventId}\u0000${relation.key}\u0000${message.sender}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    const list = result.get(relation.eventId) ?? [];
    let reaction = list.find((r) => r.key === relation.key);
    if (!reaction) {
      reaction = { key: relation.key, count: 0, senders: [], mine: false };
      list.push(reaction);
    }
    reaction.count += 1;
    reaction.senders.push(message.sender);
    if (message.sender === userId) {
      reaction.mine = true;
      reaction.mineEventId = message.eventId;
    }
    result.set(relation.eventId, list);
  });
  return result;
};

const previewOf = (
  eventId: string,
  byId: Map<string, BackendMessage>,
  edits: Map<string, BackendMessage>
): NativeReplyPreview => {
  const target = byId.get(eventId);
  if (!target) return { eventId };
  const kind = kindOf(target);
  const edit = edits.get(eventId);
  const source = edit ?? target;
  const text = edit ? stripEditMarker(source.body ?? '') : stripReplyFallback(source.body ?? '');
  return { eventId, sender: target.sender, kind, body: kind === 'redacted' ? undefined : text };
};

const threadRootOf = (message: BackendMessage): string | undefined =>
  message.relation?.relType === THREAD && !message.redacted
    ? message.relation.eventId ?? undefined
    : undefined;

/** Per thread root: the replies that are loaded and the newest of them. */
const loadedReplies = (
  messages: readonly BackendMessage[]
): Map<string, { count: number; latest: BackendMessage }> => {
  const result = new Map<string, { count: number; latest: BackendMessage }>();
  messages.forEach((message) => {
    const root = threadRootOf(message);
    if (!root || message.eventType !== 'm.room.message') return;
    const entry = result.get(root);
    if (!entry) result.set(root, { count: 1, latest: message });
    else {
      entry.count += 1;
      if (timeOf(message) >= timeOf(entry.latest)) entry.latest = message;
    }
  });
  return result;
};

/** The summary of a root: the server's bundled count, or more when more replies are loaded. */
const summaryOf = (
  bundled: BackendThreadSummary | undefined,
  loaded: { count: number; latest: BackendMessage } | undefined,
  userId: string
): NativeThreadSummary | undefined => {
  if (!bundled && !loaded) return undefined;
  const count = Math.max(bundled?.count ?? 0, loaded?.count ?? 0);
  if (count === 0) return undefined;
  const newer =
    loaded && (bundled?.latestTs === undefined || timeOf(loaded.latest) > bundled.latestTs);
  const latest = newer ? loaded.latest : undefined;
  const mine = loaded?.latest.sender === userId && newer;
  return {
    count,
    participated: bundled?.participated === true || mine === true,
    latestSender: latest ? latest.sender || userId : bundled?.latestSender,
    latestTs:
      latest && typeof latest.timestampMs === 'number' ? latest.timestampMs : bundled?.latestTs,
  };
};

/** Folds the loaded events (oldest first) and the unconfirmed sends into display items. */
export const buildTimelineItems = (
  messages: readonly BackendMessage[],
  options: BuildOptions
): NativeTimelineItem[] => {
  const { userId, pending = {}, collapseWindowMs = 5 * 60 * 1000, scope = 'all' } = options;
  const byId = new Map<string, BackendMessage>();
  messages.forEach((message) => byId.set(message.eventId, message));
  const edits = latestEdits(messages);
  const reactions = reactionsByTarget(messages, userId);
  const replies = loadedReplies(messages);

  const items: NativeTimelineItem[] = [];
  messages.forEach((message) => {
    if (message.stateKey !== undefined) return;
    if (isRelationEvent(message)) return;
    if (message.eventType === 'm.room.redaction') return;
    const kind = kindOf(message);
    if (kind === 'unsupported' && message.eventType !== 'm.room.message') return;

    const local = message.eventId.startsWith(LOCAL_ID_PREFIX);
    const echo = local ? pending[message.eventId.slice(LOCAL_ID_PREFIX.length)] : undefined;
    const edit = edits.get(message.eventId);
    const {relation} = message;
    // In a thread the reply relation only keeps old clients working, unless the sender chose a
    // message to answer (`is_falling_back: false`).
    const answered =
      relation?.relType === THREAD && relation.isFallingBack === true
        ? undefined
        : relation?.inReplyTo ?? undefined;
    const threadRootId = threadRootOf(message);
    if (scope === 'main' && threadRootId) return;
    if (
      typeof scope === 'object' &&
      threadRootId !== scope.threadRootId &&
      message.eventId !== scope.threadRootId
    ) {
      return;
    }

    let body = message.body ?? '';
    let {formattedBody} = message;
    if (edit) {
      body = stripEditMarker(edit.body ?? '');
      formattedBody =
        edit.formattedBody === undefined ? undefined : stripEditMarker(edit.formattedBody);
    } else if (answered) {
      body = stripReplyFallback(body);
      if (formattedBody !== undefined) formattedBody = stripReplyFallbackHtml(formattedBody);
    }

    const redacted = kind === 'redacted';
    items.push({
      eventId: message.eventId,
      eventType: message.eventType,
      sender: local ? userId : message.sender,
      timestampMs: message.timestampMs,
      kind,
      body: redacted ? '' : body,
      formattedBody: redacted || kind === 'undecryptable' ? undefined : formattedBody,
      edited: edit !== undefined && !redacted,
      mine: local || message.sender === userId,
      replyTo: answered && !redacted ? previewOf(answered, byId, edits) : undefined,
      threadRootId,
      threadSummary: redacted ? undefined : summaryOf(message.thread, replies.get(message.eventId), userId),
      media: redacted || message.utd ? undefined : mediaOf(message),
      reactions: reactions.get(message.eventId) ?? [],
      collapse: false,
      status: echo?.status,
      error: echo?.status === 'failed' ? echo.error : undefined,
      txnId: message.txnId ?? echo?.txnId,
    });
  });

  items.forEach((item, index) => {
    const previous = items[index - 1];
    if (
      previous &&
      previous.sender === item.sender &&
      previous.threadRootId === item.threadRootId &&
      !item.replyTo &&
      item.timestampMs !== null &&
      previous.timestampMs !== null &&
      item.timestampMs - previous.timestampMs < collapseWindowMs &&
      item.timestampMs >= previous.timestampMs
    ) {
      // eslint-disable-next-line no-param-reassign -- the items are this function's own copies
      item.collapse = true;
    }
  });
  return items;
};

/**
 * The event a read receipt goes to: the newest confirmed event of the room (any type: receipts
 * cover everything before the event). `undefined` when the room has no confirmed event.
 */
export const receiptTarget = (messages: readonly BackendMessage[]): string | undefined => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const { eventId } = messages[index];
    if (!eventId.startsWith(LOCAL_ID_PREFIX) && eventId.startsWith('$')) return eventId;
  }
  return undefined;
};
