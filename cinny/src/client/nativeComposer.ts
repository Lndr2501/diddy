/* eslint-disable max-classes-per-file -- the typing and receipt senders belong together */
/**
 * The composer's side effects on the native session (issue #297, #300): building the message
 * content, typing notifications and read receipts. Pure TypeScript with injected timers and
 * senders, tested in cinny/tests/nativeComposer.test.cjs.
 *
 * Every failure goes to `onError` — the view shows it. Nothing is swallowed here.
 */
import type { BackendReceiptType } from './backendSyncLoop';
import type { RelationMessageContent } from './nativeRelations';

export type ComposedText = {
  /** The plain text (markdown source when the user writes markdown). */
  body: string;
  /** The HTML the editor produced; left out when it says no more than the plain text. */
  formattedBody?: string;
  /** `m.mentions` of the message (users mentioned in the editor, `@room`); left out when empty. */
  mentions?: { user_ids?: string[]; room?: boolean };
};

const SHRUG = '¯\\_(ツ)_/¯';
const TABLEFLIP = '(╯°□°)╯︵ ┻━┻';
const UNFLIP = '┬─┬ ノ( ゜-゜ノ)';

type Command = { msgtype: 'm.text' | 'm.emote' | 'm.notice'; prefix?: string };

const COMMANDS: Record<string, Command> = {
  '/me': { msgtype: 'm.emote' },
  '/notice': { msgtype: 'm.notice' },
  '/shrug': { msgtype: 'm.text', prefix: SHRUG },
  '/tableflip': { msgtype: 'm.text', prefix: TABLEFLIP },
  '/unflip': { msgtype: 'm.text', prefix: UNFLIP },
};

/**
 * Builds the content of a text message. A leading `/me`, `/notice`, `/shrug`, `/tableflip` or
 * `/unflip` selects the message type or adds its face, as the composer does today; other
 * `/words` are sent as text. `undefined` for an empty message.
 */
export const buildTextContent = (input: ComposedText): RelationMessageContent | undefined => {
  let body = input.body.trim();
  let formatted = input.formattedBody?.trim();
  let msgtype: Command['msgtype'] = 'm.text';
  const match = /^(\/[a-z]+)(?:\s+|$)/i.exec(body);
  const command = match ? COMMANDS[match[1].toLowerCase()] : undefined;
  if (match && command) {
    msgtype = command.msgtype;
    body = body.slice(match[0].length).trim();
    if (formatted !== undefined) {
      // The HTML starts with the same word; cut it the same way.
      const html = new RegExp(`^(?:<[^>]+>)*${match[1]}(?:\\s+|(?=<)|$)`, 'i');
      formatted = formatted.replace(html, '').trim();
    }
    if (command.prefix) {
      body = body ? `${command.prefix} ${body}` : command.prefix;
      if (formatted !== undefined)
        formatted = formatted ? `${command.prefix} ${formatted}` : command.prefix;
    }
  }
  if (body === '') return undefined;
  const content: RelationMessageContent = { msgtype, body };
  if (formatted !== undefined && formatted !== '' && formatted !== body) {
    content.format = 'org.matrix.custom.html';
    content.formatted_body = formatted;
  }
  const { mentions } = input;
  if (mentions && (mentions.user_ids?.length || mentions.room)) content['m.mentions'] = mentions;
  return content;
};

/** The replacement text of an edit: the same shape, without commands. */
export const buildEditText = (
  original: { msgtype: string },
  input: ComposedText
): RelationMessageContent | undefined => {
  const body = input.body.trim();
  if (body === '') return undefined;
  const content: RelationMessageContent = {
    msgtype:
      original.msgtype === 'm.emote' || original.msgtype === 'm.notice'
        ? original.msgtype
        : 'm.text',
    body,
  };
  const formatted = input.formattedBody?.trim();
  if (formatted && formatted !== body) {
    content.format = 'org.matrix.custom.html';
    content.formatted_body = formatted;
  }
  return content;
};

export type Timers = {
  now: () => number;
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const realTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** How long the server shows "typing" after one notification; the same 5 s the composer uses today. */
export const TYPING_TIMEOUT_MS = 5000;

/**
 * Typing notifications for the open room: "typing" goes out when the user starts and again every
 * `TYPING_TIMEOUT_MS` while they keep going, "not typing" when the text is emptied, the message
 * is sent, the room changes or the user stops for that long. A failed notification is reported
 * once per streak, not on every key.
 */
export class NativeTypingNotifier {
  private roomId: string | undefined;

  private sentAt = 0;

  private timer: unknown;

  private failing = false;

  private readonly send: (roomId: string, typing: boolean, timeoutMs: number) => Promise<void>;

  private readonly onError: (error: unknown) => void;

  private readonly timers: Timers;

  constructor(
    send: (roomId: string, typing: boolean, timeoutMs: number) => Promise<void>,
    onError: (error: unknown) => void,
    timers: Timers = realTimers
  ) {
    this.send = send;
    this.onError = onError;
    this.timers = timers;
  }

  /** The editor changed in `roomId`; `hasText` tells whether anything is typed. */
  input(roomId: string, hasText: boolean): void {
    if (this.roomId !== undefined && this.roomId !== roomId) this.stop();
    if (!hasText) {
      this.stop();
      return;
    }
    this.roomId = roomId;
    const now = this.timers.now();
    if (this.sentAt === 0 || now - this.sentAt >= TYPING_TIMEOUT_MS) {
      this.sentAt = now;
      this.deliver(roomId, true);
    }
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => this.stop(), TYPING_TIMEOUT_MS);
  }

  /** Not typing any more (sent, emptied, left the room, paused). */
  stop(): void {
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    const { roomId } = this;
    const wasTyping = this.sentAt !== 0;
    this.roomId = undefined;
    this.sentAt = 0;
    if (roomId !== undefined && wasTyping) this.deliver(roomId, false);
  }

  private deliver(roomId: string, typing: boolean) {
    this.send(roomId, typing, TYPING_TIMEOUT_MS).then(
      () => {
        this.failing = false;
      },
      (error: unknown) => {
        if (this.failing) return;
        this.failing = true;
        this.onError(error);
      }
    );
  }
}

/**
 * Read receipts: one per event the user has seen as the newest of a room. The same event is not
 * sent twice for a room; a failed send is reported and tried again for the next call.
 */
export class NativeReceiptSender {
  private readonly sent = new Map<string, string>();

  private readonly inFlight = new Set<string>();

  private readonly send: (
    roomId: string,
    eventId: string,
    receiptType: BackendReceiptType
  ) => Promise<void>;

  private readonly onError: (error: unknown) => void;

  constructor(
    send: (roomId: string, eventId: string, receiptType: BackendReceiptType) => Promise<void>,
    onError: (error: unknown) => void
  ) {
    this.send = send;
    this.onError = onError;
  }

  /** `eventId` is the newest confirmed event on screen; `privateReceipt` hides the read state from others. */
  markRead(roomId: string, eventId: string | undefined, privateReceipt: boolean): void {
    if (!eventId || eventId.startsWith('local:')) return;
    const key = `${eventId}\u0000${privateReceipt}`;
    if (this.sent.get(roomId) === key || this.inFlight.has(`${roomId}\u0000${key}`)) return;
    const flight = `${roomId}\u0000${key}`;
    this.inFlight.add(flight);
    this.send(roomId, eventId, privateReceipt ? 'm.read.private' : 'm.read').then(
      () => {
        this.inFlight.delete(flight);
        this.sent.set(roomId, key);
      },
      (error: unknown) => {
        this.inFlight.delete(flight);
        this.onError(error);
      }
    );
  }

  /** Forgets what was sent (the session changed). */
  reset(): void {
    this.sent.clear();
    this.inFlight.clear();
  }
}
