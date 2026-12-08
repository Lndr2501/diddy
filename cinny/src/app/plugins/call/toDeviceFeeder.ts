/**
 * Hands the call's to-device messages (media keys) to the call page on the native session (issue
 * #299): the same rules as `CallEmbed` on the JS path, as one unit with injected effects so the
 * unit tests can load it (cinny/tests/nativeCall.test.cjs).
 *
 * - A key meant for another room, or of a membership that was replaced (fast rejoin), is dropped
 *   and never reaches the page.
 * - Until the page may receive a message type (capabilities approved), messages are held, then
 *   handed over in arrival order.
 * - A message the page does not acknowledge is tried again later (`toDeviceRetry`), or at once
 *   when the page signals it is ready; an older key of a slot never follows a newer one.
 */
import { createToDeviceBuffer, ToDeviceBuffer } from './toDeviceBuffer';
import {
  callKeySlot,
  createMembershipHistory,
  createToDeviceRetry,
  isCallKeyForOtherRoom,
  KeyMembership,
  MembershipHistory,
  RtcMemberRef,
  ToDeviceRetry,
  ToDeviceRetryEntry,
} from './toDeviceRetry';

export type FeederRaw = { type: string; sender?: string; content?: unknown };
export type FeederMessage = { raw: FeederRaw; encrypted: boolean };

export type ToDeviceFeederDeps = {
  roomId: string;
  /** The widget API may take this message type now (its capabilities are approved). */
  canReceive: (type: string) => boolean;
  /** Posts the message to the page; rejects when the page does not acknowledge it. */
  feed: (raw: FeederRaw, encrypted: boolean) => Promise<unknown>;
  log: (message: string) => void;
  now?: () => number;
};

export type ToDeviceFeeder = {
  receive: (raw: FeederRaw, encrypted: boolean) => void;
  /** The page's capabilities were approved: held messages go over, waiting ones again. */
  capabilitiesApproved: () => void;
  /** The page answers widget messages again: everything waiting goes over now. */
  pageReady: () => void;
  /** The memberships of the call now (on every change). */
  updateMemberships: (members: RtcMemberRef[]) => void;
  dispose: () => void;
};

export const createToDeviceFeeder = (deps: ToDeviceFeederDeps): ToDeviceFeeder => {
  const now = deps.now ?? (() => Date.now());
  const history: MembershipHistory = createMembershipHistory();
  const held: ToDeviceBuffer<FeederMessage> = createToDeviceBuffer((m) =>
    deps.canReceive(m.raw.type)
  );
  const retry: ToDeviceRetry<FeederMessage> = createToDeviceRetry(
    (m) => callKeySlot(m.raw),
    undefined,
    undefined,
    (m) => history.classifyKey(m.raw) === 'replaced'
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  // the three below call each other: reached through this holder
  const loop: { schedule: () => void; again: (all: boolean) => void } = {
    schedule: () => undefined,
    again: () => undefined,
  };

  const handToPage = async (entry: ToDeviceRetryEntry<FeederMessage>): Promise<void> => {
    if (disposed) return;
    const { raw, encrypted } = entry.message;
    if (!retry.begin(entry)) {
      deps.log(`call to-device ${raw.type} not handed over: a newer key or membership replaced it`);
      return;
    }
    try {
      await deps.feed(raw, encrypted);
      retry.delivered(entry);
    } catch (e) {
      if (disposed) return;
      const outcome = retry.failed(entry, now());
      if (outcome === 'retry') {
        deps.log(
          `call to-device ${raw.type} not acknowledged by the call page (${String(
            e
          )}), retrying (try ${entry.attempts + 1})`
        );
        loop.schedule();
      } else {
        deps.log(
          `call to-device ${raw.type} not acknowledged, given up (${outcome}): ${String(e)}`
        );
      }
    }
  };

  loop.schedule = () => {
    clearTimeout(timer);
    timer = undefined;
    const next = retry.nextDueAt();
    if (next === undefined || disposed) return;
    timer = setTimeout(() => loop.again(false), Math.max(0, next - now()));
  };

  loop.again = (all: boolean) => {
    if (disposed) return;
    const entries = all ? retry.takeAll() : retry.takeDue(now());
    loop.schedule();
    if (entries.length === 0) return;
    deps.log(`call to-device: handing ${entries.length} unacknowledged message(s) over again`);
    // in order: an older key of a slot must not overtake a newer one
    entries
      .reduce((previous, entry) => previous.then(() => handToPage(entry)), Promise.resolve())
      .finally(loop.schedule);
  };

  return {
    receive: (raw, encrypted) => {
      if (disposed) return;
      // A late key of the previous call: the page drops it, and queued it would take the place of
      // a valid key waiting for another try.
      if (isCallKeyForOtherRoom(raw, deps.roomId)) {
        deps.log(
          `call to-device ${raw.type} from ${raw.sender ?? '?'} is for another room, ignored`
        );
        return;
      }
      const membership: KeyMembership = history.classifyKey(raw);
      if (membership === 'replaced') {
        deps.log(
          `call to-device ${raw.type} from ${raw.sender ?? '?'} is for an old membership, ignored`
        );
        return;
      }
      const message = { raw, encrypted };
      if (held.hold(message)) {
        deps.log(`call to-device ${raw.type} held until the call page may receive it`);
        return;
      }
      handToPage(retry.track(message));
    },
    capabilitiesApproved: () => {
      const messages = held.take();
      if (messages.length > 0 && !disposed) {
        deps.log(`call to-device: handing ${messages.length} held message(s) to the call page`);
        messages.forEach((message) => {
          handToPage(retry.track(message));
        });
      }
      loop.again(true);
    },
    pageReady: () => loop.again(true),
    updateMemberships: (members) => history.update(members),
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      retry.clear();
      history.clear();
      held.take();
    },
  };
};
