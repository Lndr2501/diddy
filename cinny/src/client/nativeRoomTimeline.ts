/**
 * The chat view's data on the native session (issue #297): the open room's
 * timeline, backward pagination with the backend's cursor, live updates from
 * sync, re-decryption when keys arrive, and text sending with a transaction
 * id, local echo and retry. Built on the pure state of
 * `nativeTimelineStore.ts`; tested against a fake session in
 * cinny/tests/nativeRoomTimeline.test.cjs.
 *
 * - Every answer is tagged with the epoch of the room it was requested for
 *   (`switchActiveRoom`), so a slow page of the previous room never lands in
 *   the new one.
 * - `prevBatch` is the backend's token for the page before the oldest loaded
 *   one; `null` means the start of the room. A page request for a token that
 *   is already loading is not sent twice.
 * - Sync refreshes only re-read the newest page (`updatesHasMore: false`), so
 *   they never end the pagination of a room early.
 * - A send gets a transaction id first. A retry reuses it, so the server
 *   treats it as the same send and the message is never posted twice; the
 *   local echo is replaced by the confirmed event (`reconcileLocalEcho`).
 */
import type { MatrixBackendEvent } from './matrixBackendContract';
import type { BackendHistoryPage, BackendMessage, BackendRoom } from './rustBackend';
import { asNativeError } from './nativeBackendError';
import {
  RelationMessageContent,
  ReplyTarget,
  buildReplyContent,
  replyRelation,
  sendEdit,
  sendReaction,
} from './nativeRelations';
import {
  NativeTimelineState,
  applyRoomList,
  applyRoomMessages,
  clampRoomMessagesLimit,
  createNativeTimelineState,
  reconcileLocalEcho,
  switchActiveRoom,
} from './nativeTimelineStore';

/** The part of `NativeSession` the timeline uses. */
export type TimelineSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
};

export type LocalEcho = {
  txnId: string;
  roomId: string;
  body: string;
  /**
   * The full message content of a rich send (HTML, reply, emote). Without it the echo is plain
   * text and goes out through `backend_send_message`.
   */
  content?: Record<string, unknown>;
  /** The event type of a rich send; `m.room.message` without it (a sticker is `m.sticker`). */
  eventType?: string;
  status: 'sending' | 'failed';
  /** The text of the failure, kept with the echo so the view can show why it did not go out. */
  error?: string;
};

/** The last failure of a background read (sync refresh, room list), for the view to show. */
export type TimelineFailure = {
  code: string;
  message: string;
  retryable: boolean;
  /** Which read failed: the open room's messages or the room list. A success clears its own source only. */
  source: 'messages' | 'rooms';
};

export type NativeRoomTimelineState = NativeTimelineState & {
  /** Token for the page before the oldest loaded message; `null` at the start of the room. */
  prevBatchByRoom: Record<string, string | null>;
  /** Sends that are not confirmed yet, by transaction id. */
  pending: Record<string, LocalEcho>;
  /**
   * The newest failure of a read nobody awaits (sync refresh, room list). `null` after the next
   * success. Failures of awaited calls reject to the caller instead.
   */
  lastError: TimelineFailure | null;
};

/** Event id prefix of an unconfirmed send; the rest is its transaction id. */
export const LOCAL_PREFIX = 'local:';

let txnCounter = 0;
/** A transaction id unique for this page: time, a counter and randomness. */
export const newTxnId = (): string => {
  txnCounter += 1;
  const random = Math.random().toString(36).slice(2, 10);
  return `diddy-${Date.now().toString(36)}-${txnCounter}-${random}`;
};

const withKey = <T>(record: Record<string, T>, key: string, value: T): Record<string, T> => {
  const copy = Object.assign(Object.create(null), record) as Record<string, T>;
  copy[key] = value;
  return copy;
};

const withoutKey = <T>(record: Record<string, T>, key: string): Record<string, T> => {
  const copy = Object.assign(Object.create(null), record) as Record<string, T>;
  delete copy[key];
  return copy;
};

export class NativeRoomTimeline {
  private state: NativeRoomTimelineState = {
    ...createNativeTimelineState(),
    prevBatchByRoom: Object.create(null),
    pending: Object.create(null),
    lastError: null,
  };

  private readonly session: TimelineSession;

  private readonly pageSize: number;

  private readonly listeners = new Set<(state: NativeRoomTimelineState) => void>();

  /** `roomId\u0000token` of page requests in flight. */
  private readonly loading = new Set<string>();

  private readonly unsubscribe: () => void;

  constructor(session: TimelineSession, pageSize = 30) {
    this.session = session;
    this.pageSize = clampRoomMessagesLimit(pageSize);
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
  }

  getState(): NativeRoomTimelineState {
    return this.state;
  }

  subscribe(listener: (state: NativeRoomTimelineState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.unsubscribe();
    this.listeners.clear();
  }

  async loadRooms(): Promise<void> {
    const rooms = await this.session.call<BackendRoom[]>('backend_rooms');
    const cleared = this.state.lastError?.source === 'rooms' ? { lastError: null } : {};
    this.set({ ...this.state, ...applyRoomList(this.state, rooms), ...cleared });
  }

  /** Opens a room: the newest page, unless it is loaded already. */
  async open(roomId: string): Promise<void> {
    this.set({ ...this.state, ...switchActiveRoom(this.state, roomId) });
    if (Object.prototype.hasOwnProperty.call(this.state.messagesByRoom, roomId)) return;
    await this.fetchPage(roomId, null, true);
  }

  /** Loads the page before the oldest loaded message of the open room. False at the start. */
  async loadOlder(): Promise<boolean> {
    const roomId = this.state.activeRoomId;
    if (!roomId) return false;
    const token = this.state.prevBatchByRoom[roomId];
    if (token === null || token === undefined) return false;
    return this.fetchPage(roomId, token, true);
  }

  /**
   * Sends a text message with a local echo. Resolves to the event id; on
   * failure the echo stays as `failed` for `retry`.
   */
  send(roomId: string, body: string): Promise<string> {
    const txnId = newTxnId();
    const echo: LocalEcho = { txnId, roomId, body, status: 'sending' };
    this.set({ ...this.state, pending: withKey(this.state.pending, txnId, echo) });
    return this.deliver(echo);
  }

  /**
   * Sends a message with its full content (HTML, emote, reply) under a transaction id and a local
   * echo, like `send`. A reply goes out with `m.in_reply_to` (or the thread relation).
   */
  sendContent(
    roomId: string,
    content: RelationMessageContent,
    reply?: ReplyTarget
  ): Promise<string> {
    const txnId = newTxnId();
    const built = reply ? buildReplyContent(content, reply) : { ...content };
    const echo: LocalEcho = {
      txnId,
      roomId,
      body: content.body,
      content: built,
      status: 'sending',
    };
    this.set({ ...this.state, pending: withKey(this.state.pending, txnId, echo) });
    return this.deliver(echo);
  }

  /**
   * Sends an event of another type than a message (a sticker) with a local echo. The reply or
   * thread relation is added to the content. `body` is the text the echo shows.
   */
  sendEvent(
    roomId: string,
    eventType: string,
    content: Record<string, unknown>,
    body: string,
    reply?: ReplyTarget
  ): Promise<string> {
    const txnId = newTxnId();
    const built = reply ? { ...content, 'm.relates_to': replyRelation(reply) } : { ...content };
    const echo: LocalEcho = { txnId, roomId, body, content: built, eventType, status: 'sending' };
    this.set({ ...this.state, pending: withKey(this.state.pending, txnId, echo) });
    return this.deliver(echo);
  }

  /** Replaces the text of one of our messages (`m.replace`); the new content shows with the next read. */
  async edit(roomId: string, eventId: string, content: RelationMessageContent): Promise<string> {
    const id = await sendEdit(this.session, roomId, eventId, content, newTxnId());
    if (roomId === this.state.activeRoomId) this.refreshNewest(roomId);
    return id;
  }

  /** Reacts to an event; resolves to the reaction's event id (what `unreact` removes). */
  async react(roomId: string, eventId: string, key: string): Promise<string> {
    const id = await sendReaction(this.session, roomId, eventId, key, undefined, newTxnId());
    if (roomId === this.state.activeRoomId) this.refreshNewest(roomId);
    return id;
  }

  /** Deletes an event of ours or, with the power to, of someone else (`backend_redact`). */
  async redact(roomId: string, eventId: string, reason?: string): Promise<void> {
    await this.session.call<string>('backend_redact', { roomId, eventId, reason });
    if (roomId === this.state.activeRoomId) this.refreshNewest(roomId);
  }

  /** Takes a reaction back: the redaction of the reaction event. */
  unreact(roomId: string, reactionEventId: string): Promise<void> {
    return this.redact(roomId, reactionEventId);
  }

  /** Forgets a failed send the user gave up on. */
  discard(txnId: string): void {
    if (!this.state.pending[txnId]) return;
    this.set({ ...this.state, pending: withoutKey(this.state.pending, txnId) });
  }

  /** Sends a failed message again under its transaction id. */
  retry(txnId: string): Promise<string> {
    const echo = this.state.pending[txnId];
    if (!echo) return Promise.reject(new Error(`no pending message ${txnId}`));
    const again: LocalEcho = { ...echo, status: 'sending' };
    this.set({ ...this.state, pending: withKey(this.state.pending, txnId, again) });
    return this.deliver(again);
  }

  /** The open room's messages plus its unconfirmed sends at the end. */
  visibleMessages(): BackendMessage[] {
    const roomId = this.state.activeRoomId;
    if (!roomId) return [];
    const loaded = this.state.messagesByRoom[roomId] ?? [];
    const echoes = Object.values(this.state.pending)
      .filter((echo) => echo.roomId === roomId)
      .map((echo): BackendMessage => {
        const content = echo.content ?? {};
        const relates = content['m.relates_to'] as Record<string, unknown> | undefined;
        const inReplyTo = (relates?.['m.in_reply_to'] as { event_id?: string } | undefined)
          ?.event_id;
        // An attachment shows from its uploaded source while the send is unconfirmed.
        const media =
          content.url !== undefined || content.file !== undefined
            ? {
                ...(content.url !== undefined ? { url: content.url } : {}),
                ...(content.file !== undefined ? { file: content.file } : {}),
                ...(content.info !== undefined ? { info: content.info } : {}),
                ...(content.filename !== undefined ? { filename: content.filename } : {}),
              }
            : undefined;
        return {
          eventId: `${LOCAL_PREFIX}${echo.txnId}`,
          sender: '',
          eventType: echo.eventType ?? 'm.room.message',
          msgtype: typeof content.msgtype === 'string' ? content.msgtype : 'm.text',
          body: echo.body,
          timestampMs: null,
          utd: false,
          txnId: echo.txnId,
          ...(typeof content.formatted_body === 'string'
            ? { formattedBody: content.formatted_body }
            : {}),
          ...(media ? { media } : {}),
          ...(inReplyTo
            ? {
                relation: {
                  relType: typeof relates?.rel_type === 'string' ? relates.rel_type : null,
                  eventId: typeof relates?.event_id === 'string' ? relates.event_id : null,
                  key: null,
                  inReplyTo,
                  ...(typeof relates?.is_falling_back === 'boolean'
                    ? { isFallingBack: relates.is_falling_back }
                    : {}),
                },
              }
            : {}),
        };
      });
    return [...loaded, ...echoes];
  }

  private async deliver(echo: LocalEcho): Promise<string> {
    let eventId: string;
    try {
      eventId = echo.content
        ? await this.session.call<string>('backend_send_event', {
            roomId: echo.roomId,
            eventType: echo.eventType ?? 'm.room.message',
            content: echo.content,
            txnId: echo.txnId,
          })
        : await this.session.call<string>('backend_send_message', {
            roomId: echo.roomId,
            body: echo.body,
            txnId: echo.txnId,
          });
    } catch (err) {
      if (this.state.pending[echo.txnId]) {
        this.set({
          ...this.state,
          pending: withKey(this.state.pending, echo.txnId, {
            ...echo,
            status: 'failed',
            error: asNativeError(err).message,
          }),
        });
      }
      throw err;
    }
    const loaded = this.state.messagesByRoom[echo.roomId];
    const messagesByRoom = loaded
      ? withKey(
          this.state.messagesByRoom,
          echo.roomId,
          reconcileLocalEcho(loaded, `${LOCAL_PREFIX}${echo.txnId}`, eventId)
        )
      : this.state.messagesByRoom;
    this.set({
      ...this.state,
      messagesByRoom,
      pending: withoutKey(this.state.pending, echo.txnId),
    });
    // The confirmed event comes with the next sync; read it now if sync was faster.
    if (echo.roomId === this.state.activeRoomId) this.refreshNewest(echo.roomId);
    return eventId;
  }

  private onEvent(event: MatrixBackendEvent) {
    if (event.type === 'sync') {
      const active = this.state.activeRoomId;
      if (active && event.roomIds.includes(active)) this.refreshNewest(active);
      if (event.roomIds.length || event.invitedRoomIds?.length || event.leftRoomIds?.length) {
        this.loadRooms().catch((err) => this.fail(err, 'rooms'));
      }
    } else if (event.type === 'room_keys') {
      const active = this.state.activeRoomId;
      const undecrypted = active && (this.state.messagesByRoom[active] ?? []).some((m) => m.utd);
      if (active && undecrypted && event.roomIds.includes(active)) this.refreshNewest(active);
    }
  }

  private refreshNewest(roomId: string) {
    this.fetchPage(roomId, null, false).catch((err) => this.fail(err, 'messages'));
  }

  /** A failed read nobody awaits: kept for the view. A replaced session's answer is not a failure. */
  private fail(err: unknown, source: TimelineFailure['source']) {
    const error = asNativeError(err);
    if (error.code === 'stale_session') return;
    this.set({
      ...this.state,
      lastError: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        source,
      },
    });
  }

  /**
   * One page request. `history` pages move the cursor; a refresh of the
   * newest page does not touch it (unless the room had none yet).
   */
  private async fetchPage(roomId: string, from: string | null, history: boolean): Promise<boolean> {
    const key = `${roomId}\u0000${from ?? ''}\u0000${history}`;
    if (this.loading.has(key)) return false;
    this.loading.add(key);
    const epoch = this.state.requestEpoch;
    try {
      const page = await this.session.call<BackendHistoryPage>('backend_room_history', {
        roomId,
        from,
        limit: this.pageSize,
      });
      const merged = applyRoomMessages(this.state, {
        roomId,
        epoch,
        messages: page.messages,
        requestedLimit: this.pageSize,
        updatesHasMore: false,
      });
      if (merged === this.state) return false;
      const recovered = this.state.lastError?.source === 'messages' ? { lastError: null } : {};
      const hasCursor = Object.prototype.hasOwnProperty.call(this.state.prevBatchByRoom, roomId);
      const moveCursor = history || !hasCursor;
      this.set({
        ...this.state,
        ...merged,
        ...recovered,
        prevBatchByRoom: moveCursor
          ? withKey(this.state.prevBatchByRoom, roomId, page.prevBatch)
          : this.state.prevBatchByRoom,
        hasMoreByRoom: moveCursor
          ? withKey(merged.hasMoreByRoom, roomId, page.prevBatch !== null)
          : merged.hasMoreByRoom,
      });
      return true;
    } finally {
      this.loading.delete(key);
    }
  }

  private set(state: NativeRoomTimelineState) {
    this.state = state;
    this.listeners.forEach((listener) => {
      try {
        listener(state);
      } catch {
        // A failing view must not keep the others from the update.
      }
    });
  }
}

const shared = new WeakMap<object, NativeRoomTimeline>();

/**
 * The one timeline of a session. The chat view, the room list and anything else that reads rooms
 * share it, so a room is fetched once and a sync delta is handled once.
 */
export const sharedNativeTimeline = (session: TimelineSession & object): NativeRoomTimeline => {
  let timeline = shared.get(session);
  if (!timeline) {
    timeline = new NativeRoomTimeline(session);
    shared.set(session, timeline);
  }
  return timeline;
};
