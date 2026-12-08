/**
 * Who is in a call, on the native session (issue #299): the MatrixRTC membership state events
 * (`org.matrix.msc3401.call.member`) of the rooms, read once per room from the sidecar's room state
 * (`backend_room_state`) and kept current by the live `rtc` events of the sync deltas. Feeds the
 * room list badge and the call bar of the room view. Pure TypeScript with the session injected
 * (cinny/tests/nativeCall.test.cjs).
 *
 * - A membership counts until its state event is emptied (the member left) or its `expires` runs
 *   out; a timer ends the badge of a crashed client without waiting for another event.
 * - A newer event of a state key wins; an answer to a state read that is older than an event seen
 *   live never brings a member back.
 * - Everything is bound to the session: `stopped`, a sign-out or a restart empties the store.
 */
import type { MatrixBackendEvent } from './matrixBackendContract';
import {
  CALL_MEMBER_EVENT,
  NativeCallMember,
  parseCallMember,
} from '../app/plugins/call/nativeCallModel';

export type CallStatusSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
};

type Listener = () => void;

/** How many room state reads run at once (a room list asks for every row). */
const READ_CONCURRENCY = 4;
const NO_MEMBERS: readonly NativeCallMember[] = Object.freeze([]);

type Entry = { event: Record<string, unknown>; ts: number };

export class NativeCallStatus {
  private readonly session: CallStatusSession;

  private readonly now: () => number;

  /** roomId → state key → the newest membership event seen. */
  private readonly events = new Map<string, Map<string, Entry>>();

  private readonly snapshots = new Map<string, readonly NativeCallMember[]>();

  private readonly requested = new Set<string>();

  private readonly queue: Array<() => void> = [];

  private running = 0;

  private readonly listeners = new Set<Listener>();

  private readonly unsubscribe: () => void;

  private expiryTimer?: ReturnType<typeof setTimeout>;

  private disposed = false;

  /** Moves on with every reset: an answer of an earlier session never lands in a later one. */
  private epoch = 0;

  constructor(session: CallStatusSession, now: () => number = () => Date.now()) {
    this.session = session;
    this.now = now;
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
  }

  /** The people (devices) in the call of a room now. A new array only when something changed. */
  getMembers(roomId: string): readonly NativeCallMember[] {
    return this.snapshots.get(roomId) ?? NO_MEMBERS;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Reads the room's memberships once; later changes come from the live events. */
  ensure(roomId: string): Promise<void> {
    if (this.disposed || this.requested.has(roomId)) return Promise.resolve();
    this.requested.add(roomId);
    return new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.read(roomId).finally(() => {
          this.running -= 1;
          this.pump();
          resolve();
        });
      });
      this.pump();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.clear();
    this.listeners.clear();
  }

  private pump() {
    while (!this.disposed && this.running < READ_CONCURRENCY && this.queue.length) {
      this.running += 1;
      this.queue.shift()?.();
    }
  }

  private async read(roomId: string): Promise<void> {
    const { epoch } = this;
    try {
      const events = await this.session.call<Array<Record<string, unknown>>>('backend_room_state', {
        roomId,
        eventType: CALL_MEMBER_EVENT,
      });
      if (this.disposed || epoch !== this.epoch) return;
      events.forEach((event) => this.apply(roomId, event, false));
      this.refresh(roomId);
    } catch {
      // The room may not be readable yet; the next ensure() (after a restart) tries again.
      if (epoch === this.epoch) this.requested.delete(roomId);
    }
  }

  private apply(roomId: string, event: Record<string, unknown>, live: boolean): boolean {
    if (event.type !== undefined && event.type !== CALL_MEMBER_EVENT) return false;
    const stateKey = typeof event.state_key === 'string' ? event.state_key : undefined;
    if (stateKey === undefined) return false;
    const ts = typeof event.origin_server_ts === 'number' ? event.origin_server_ts : 0;
    const room = this.events.get(roomId) ?? new Map<string, Entry>();
    const known = room.get(stateKey);
    // A live event wins a tie (same millisecond); a read never replaces a newer one.
    if (known && (live ? ts < known.ts : ts <= known.ts)) return false;
    room.set(stateKey, { event, ts });
    this.events.set(roomId, room);
    return true;
  }

  private onEvent(event: MatrixBackendEvent) {
    if (this.disposed) return;
    switch (event.type) {
      case 'rtc': {
        const changed = new Set<string>();
        event.events.forEach((entry) => {
          if (this.apply(entry.roomId, entry.event, true)) changed.add(entry.roomId);
        });
        changed.forEach((roomId) => this.refresh(roomId));
        break;
      }
      case 'stopped':
        this.clear();
        break;
      case 'state':
        if (event.state === 'signed_out' || event.state === 'starting') this.clear();
        break;
      default:
        break;
    }
  }

  private clear() {
    this.epoch += 1;
    const had = this.events.size > 0 || this.snapshots.size > 0;
    this.events.clear();
    this.snapshots.clear();
    this.requested.clear();
    this.queue.length = 0;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (had) this.notify();
  }

  private compute(roomId: string): readonly NativeCallMember[] {
    const now = this.now();
    const members: NativeCallMember[] = [];
    this.events.get(roomId)?.forEach((entry) => {
      const member = parseCallMember(entry.event, now);
      if (member) members.push(member);
    });
    members.sort((a, b) => a.startedAt - b.startedAt || a.stateKey.localeCompare(b.stateKey));
    return members.length ? members : NO_MEMBERS;
  }

  private refresh(roomId: string) {
    const next = this.compute(roomId);
    const previous = this.getMembers(roomId);
    // Who is in, not when it started: a refreshed membership event is no change for the views.
    const identity = (members: readonly NativeCallMember[]) =>
      members
        .map((member) => `${member.stateKey}\u0000${member.memberId}`)
        .sort()
        .join('\u0001');
    const same = next.length === previous.length && identity(next) === identity(previous);
    if (next.length === 0) this.snapshots.delete(roomId);
    else if (!same) this.snapshots.set(roomId, next);
    this.scheduleExpiry();
    if (!same) this.notify();
  }

  /** One timer for the next membership to run out; it re-reads every room then. */
  private scheduleExpiry() {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (this.disposed) return;
    let next = Infinity;
    [...this.events.keys()].forEach((roomId) =>
      this.compute(roomId).forEach((member) => {
        next = Math.min(next, member.expiresAt);
      })
    );
    if (!Number.isFinite(next)) return;
    // setTimeout caps at ~24.8 days; a longer wait just checks again then.
    const wait = Math.min(Math.max(next - this.now(), 0) + 50, 2 ** 31 - 1);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      [...this.events.keys()].forEach((roomId) => this.refresh(roomId));
    }, wait);
  }

  private notify() {
    this.listeners.forEach((listener) => listener());
  }
}

const statusBySession = new WeakMap<object, NativeCallStatus>();

/** The one call status of a session (shared by the room list and the room view). */
export const nativeCallStatusOf = <S extends CallStatusSession>(session: S): NativeCallStatus => {
  let status = statusBySession.get(session);
  if (!status) {
    status = new NativeCallStatus(session);
    statusBySession.set(session, status);
  }
  return status;
};
