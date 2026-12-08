/**
 * One open thread on the native session (issue #297 follow-up): the replies of a thread root, read
 * through `backend_room_thread`, paged backward and refreshed when the room syncs. The main
 * timeline only holds the pages the chat loaded, so a thread whose replies are older (or whose
 * root is) needs its own reads. Pure TypeScript, tested in cinny/tests/nativeThread.test.cjs.
 *
 * - The first page carries the root and the newest replies (with their edits and reactions);
 *   `loadOlder` follows the token. The same page is never requested twice at once.
 * - A refresh (sync of the room) re-reads the newest page and merges it; it never moves the cursor.
 * - Everything is keyed by event id, so a page read twice or a reply seen by both the thread and
 *   the main timeline shows once (`mergeThreadMessages`).
 * - After `dispose` or for another root an answer is dropped.
 */
import type { MatrixBackendEvent } from './matrixBackendContract';
import type { BackendMessage, BackendThreadPage } from './rustBackend';
import { asNativeError } from './nativeBackendError';

/** The part of `NativeSession` the thread uses. */
export type ThreadSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
};

export type NativeThreadState = {
  rootId: string;
  /** The root event, once the first page is in (absent when it could not be read). */
  root?: BackendMessage;
  /** The thread's events (replies, edits, reactions), oldest first. */
  messages: BackendMessage[];
  /** Token for the page before the oldest loaded one; `null` at the start; `undefined` before the first page. */
  prevBatch: string | null | undefined;
  loading: boolean;
  /** The text of the last failed read; cleared by the next success. */
  error?: string;
};

const timeOf = (message: BackendMessage): number =>
  typeof message.timestampMs === 'number' ? message.timestampMs : Number.MAX_SAFE_INTEGER;

/**
 * Merges lists of events into one oldest-first list without duplicates. For an event in several
 * lists the first one wins; events without a time (unconfirmed sends) go last in the order given.
 */
export const mergeThreadMessages = (
  ...lists: ReadonlyArray<readonly BackendMessage[]>
): BackendMessage[] => {
  const seen = new Set<string>();
  const merged: BackendMessage[] = [];
  lists.forEach((list) =>
    list.forEach((message) => {
      if (seen.has(message.eventId)) return;
      seen.add(message.eventId);
      merged.push(message);
    })
  );
  return merged
    .map((message, order) => ({ message, order }))
    .sort((a, b) => timeOf(a.message) - timeOf(b.message) || a.order - b.order)
    .map(({ message }) => message);
};

export class NativeThread {
  private state: NativeThreadState;

  private readonly session: ThreadSession;

  private readonly roomId: string;

  private readonly pageSize: number;

  private readonly listeners = new Set<(state: NativeThreadState) => void>();

  private readonly unsubscribe: () => void;

  private disposed = false;

  /** `token` of page requests in flight (`''` for the newest page). */
  private readonly loading = new Set<string>();

  constructor(session: ThreadSession, roomId: string, rootId: string, pageSize = 30) {
    this.session = session;
    this.roomId = roomId;
    this.pageSize = pageSize;
    this.state = { rootId, messages: [], prevBatch: undefined, loading: false };
    this.unsubscribe = session.subscribe((event) => {
      if (event.type === 'sync' && event.roomIds.includes(roomId) && this.state.prevBatch !== undefined) {
        this.read(null, false).catch(() => undefined);
      }
    });
  }

  getState(): NativeThreadState {
    return this.state;
  }

  subscribe(listener: (state: NativeThreadState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.listeners.clear();
  }

  /** Reads the newest page (and the root). Safe to call again to retry after a failure. */
  open(): Promise<void> {
    return this.read(null, true).then(() => undefined);
  }

  /** Reads the newest page again (after we reacted, edited or deleted something in the thread). */
  refresh(): Promise<void> {
    return this.read(null, false).then(() => undefined);
  }

  /** Reads the page before the oldest loaded reply; false at the start of the thread. */
  loadOlder(): Promise<boolean> {
    const token = this.state.prevBatch;
    if (token === null || token === undefined) return Promise.resolve(false);
    return this.read(token, true);
  }

  private async read(from: string | null, history: boolean): Promise<boolean> {
    const key = from ?? '';
    if (this.loading.has(key)) return false;
    this.loading.add(key);
    if (history) this.set({ ...this.state, loading: true });
    try {
      const page = await this.session.call<BackendThreadPage>('backend_room_thread', {
        roomId: this.roomId,
        rootId: this.state.rootId,
        from,
        limit: this.pageSize,
      });
      if (this.disposed) return false;
      const before = this.state.messages.length;
      const messages = mergeThreadMessages(this.state.messages, page.messages);
      const moveCursor = history || this.state.prevBatch === undefined;
      this.set({
        ...this.state,
        root: page.root ?? this.state.root,
        messages,
        prevBatch: moveCursor ? page.prevBatch : this.state.prevBatch,
        loading: false,
        error: undefined,
      });
      return messages.length > before;
    } catch (err) {
      const error = asNativeError(err);
      if (!this.disposed) {
        this.set({
          ...this.state,
          loading: false,
          // A replaced session's answer is not a failure of the thread.
          error: error.code === 'stale_session' ? this.state.error : error.message || error.code,
        });
      }
      throw err;
    } finally {
      this.loading.delete(key);
    }
  }

  private set(state: NativeThreadState) {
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
