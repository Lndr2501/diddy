/**
 * What other people are doing in a room on the native session: who is typing and how far
 * everyone has read. It comes from the ephemeral part of the sync deltas (`typingUserIds`
 * replaces the room's typing list, `receipts` are incremental), which `nativeSession.ts`
 * forwards. Pure TypeScript, no React, so the rules are tested on their own
 * (cinny/tests/nativeRoomActivity.test.cjs).
 *
 * One store per session (`sharedNativeActivity`), created when the native shell starts: a
 * receipt that arrived before a room was opened is still known when it is.
 */
import type { BackendRoomEphemeral } from './backendSyncLoop';
import type { MatrixBackendEvent } from './matrixBackendContract';

export type ReadReceipt = {
  userId: string;
  /** The event the user has read up to. */
  eventId: string;
  ts?: number;
};

export type NativeActivitySession = {
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
};

export class NativeRoomActivity {
  private typingByRoom = new Map<string, readonly string[]>();

  /** Room → user → the newest receipt we know of. */
  private receiptsByRoom = new Map<string, Map<string, ReadReceipt>>();

  private listeners = new Set<() => void>();

  private version = 0;

  private unsubscribe: () => void;

  constructor(session: NativeActivitySession) {
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
  }

  /** Changes with every update; usable as a store snapshot. */
  getVersion(): number {
    return this.version;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Users typing in the room right now (everyone the server named, including ourselves). */
  typingIn(roomId: string): readonly string[] {
    return this.typingByRoom.get(roomId) ?? NONE;
  }

  /** The newest read receipt of every user in the room. */
  receiptsIn(roomId: string): ReadReceipt[] {
    return [...(this.receiptsByRoom.get(roomId)?.values() ?? [])];
  }

  dispose(): void {
    this.unsubscribe();
    this.listeners.clear();
  }

  private onEvent(event: MatrixBackendEvent): void {
    if (event.type === 'stopped') {
      this.clear();
      return;
    }
    if (event.type !== 'sync') return;
    let changed = false;
    event.leftRoomIds?.forEach((roomId) => {
      changed = this.typingByRoom.delete(roomId) || changed;
      changed = this.receiptsByRoom.delete(roomId) || changed;
    });
    event.ephemeral?.forEach((item) => {
      changed = this.apply(item) || changed;
    });
    if (changed) this.publish();
  }

  private apply(item: BackendRoomEphemeral): boolean {
    let changed = false;
    if (item.typingUserIds !== undefined) {
      const before = this.typingByRoom.get(item.roomId) ?? NONE;
      const next = [...new Set(item.typingUserIds)];
      if (before.length !== next.length || before.some((id, i) => id !== next[i])) {
        if (next.length === 0) this.typingByRoom.delete(item.roomId);
        else this.typingByRoom.set(item.roomId, next);
        changed = true;
      }
    }
    item.receipts?.forEach((receipt) => {
      // Only the public receipt of the main timeline says what a person has read. A private
      // receipt is ours alone, and a thread receipt says nothing about the main timeline.
      if (receipt.receiptType !== 'm.read') return;
      if (receipt.threadId !== undefined && receipt.threadId !== 'main') return;
      let users = this.receiptsByRoom.get(item.roomId);
      if (!users) {
        users = new Map();
        this.receiptsByRoom.set(item.roomId, users);
      }
      const known = users.get(receipt.userId);
      if (known && receipt.ts !== undefined && known.ts !== undefined && receipt.ts < known.ts) {
        return;
      }
      if (known?.eventId === receipt.eventId) return;
      users.set(receipt.userId, { userId: receipt.userId, eventId: receipt.eventId, ts: receipt.ts });
      changed = true;
    });
    return changed;
  }

  private clear(): void {
    if (this.typingByRoom.size === 0 && this.receiptsByRoom.size === 0) return;
    this.typingByRoom.clear();
    this.receiptsByRoom.clear();
    this.publish();
  }

  private publish(): void {
    this.version += 1;
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch {
        // One failing listener must not keep the others from the update.
      }
    });
  }
}

const NONE: readonly string[] = Object.freeze([]);

const shared = new WeakMap<object, NativeRoomActivity>();

/** The one activity store of a session. */
export const sharedNativeActivity = (session: NativeActivitySession & object): NativeRoomActivity => {
  let activity = shared.get(session);
  if (!activity) {
    activity = new NativeRoomActivity(session);
    shared.set(session, activity);
  }
  return activity;
};

/** The typing users the view shows: not ourselves, with their display names. */
export const typingNames = (
  userIds: readonly string[],
  myUserId: string,
  nameOf: (userId: string) => string
): string[] => userIds.filter((id) => id !== myUserId).map(nameOf);

/** How many readers one message shows before "+N". */
export const MAX_READERS_SHOWN = 5;

/**
 * Puts every receipt on the message it belongs to: the newest shown message at or before the
 * event the person has read up to (their receipt may point at a reaction, an edit or a state
 * event the chat does not show). `messages` is the loaded list, oldest first; `shownIds` the
 * event ids that have a row. A receipt for an event that is not loaded is left out, and so are
 * our own.
 */
export const readersByMessage = (
  messages: ReadonlyArray<{ eventId: string }>,
  shownIds: ReadonlySet<string>,
  receipts: readonly ReadReceipt[],
  myUserId: string
): Map<string, string[]> => {
  const anchorOf = new Map<string, string | undefined>();
  let last: string | undefined;
  messages.forEach(({ eventId }) => {
    if (shownIds.has(eventId)) last = eventId;
    anchorOf.set(eventId, last);
  });
  const readers = new Map<string, string[]>();
  [...receipts]
    .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))
    .forEach((receipt) => {
      if (receipt.userId === myUserId) return;
      const anchor = anchorOf.get(receipt.eventId);
      if (!anchor) return;
      const list = readers.get(anchor);
      if (list) list.push(receipt.userId);
      else readers.set(anchor, [receipt.userId]);
    });
  return readers;
};
