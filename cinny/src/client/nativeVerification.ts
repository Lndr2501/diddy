import type { NativeSession } from './nativeSession';
import type { BackendVerificationFlow } from './backendSyncLoop';

/**
 * Interactive verification of the own devices on the native backend (sidecar commands
 * `backend_verification_*`; progress arrives as `verification` events of the session). The flow
 * bookkeeping is pure so it can be tested without React (cinny/tests/nativeVerification.test.cjs).
 */

export type NativeVerificationFlow = BackendVerificationFlow;

const FINISHED = new Set(['done', 'cancelled']);

export const isFinished = (flow: NativeVerificationFlow): boolean => FINISHED.has(flow.phase);

/** Applies changed flows: each one replaces the earlier entry of its flow ID. */
export const applyVerificationUpdates = (
  flows: readonly NativeVerificationFlow[],
  updates: readonly NativeVerificationFlow[]
): NativeVerificationFlow[] => {
  const next = [...flows];
  updates.forEach((update) => {
    if (!update.isSelf) return;
    const at = next.findIndex((flow) => flow.flowId === update.flowId);
    if (at < 0) next.push(update);
    else next[at] = update;
  });
  return next;
};

/**
 * The flow the dialog shows: the newest one still going on, else the newest finished one (so the
 * result stays visible until the user closes it). Dismissed flows never show again.
 */
export const flowToShow = (
  flows: readonly NativeVerificationFlow[],
  dismissed: ReadonlySet<string>
): NativeVerificationFlow | undefined => {
  const shown = flows.filter((flow) => !dismissed.has(flow.flowId));
  const active = [...shown].reverse().find((flow) => !isFinished(flow));
  return active ?? shown[shown.length - 1];
};

/** What the dialog asks of the user for a flow: nothing (a wait), a click, or a comparison. */
export type VerificationStep =
  | 'wait_for_accept'
  | 'accept'
  | 'starting'
  | 'wait_for_start'
  | 'compare'
  | 'waiting'
  | 'done'
  | 'cancelled';

export const verificationStep = (flow: NativeVerificationFlow): VerificationStep => {
  const mine = flow.initiatedByMe === true;
  switch (flow.phase) {
    case 'requested':
      return mine ? 'wait_for_accept' : 'accept';
    case 'ready':
      return mine ? 'starting' : 'wait_for_start';
    case 'started':
      return flow.emojis && flow.emojis.length > 0 ? 'compare' : 'waiting';
    case 'done':
      return 'done';
    default:
      return 'cancelled';
  }
};

export const acceptVerification = (session: NativeSession, flowId: string): Promise<unknown> =>
  session.call('backend_verification_accept', { flowId });

export const startVerificationSas = (session: NativeSession, flowId: string): Promise<unknown> =>
  session.call('backend_verification_start_sas', { flowId });

export const confirmVerificationSas = (session: NativeSession, flowId: string): Promise<unknown> =>
  session.call('backend_verification_confirm_sas', { flowId });

/** `mismatch`: the emojis differ, which the other device is told. */
export const cancelVerification = (
  session: NativeSession,
  flowId: string,
  mismatch = false
): Promise<unknown> =>
  session.call('backend_verification_cancel', { flowId, ...(mismatch ? { mismatch } : {}) });

/** Asks the other own devices to verify this one (all of them, or just `deviceId`). */
export const requestOwnVerification = (
  session: NativeSession,
  deviceId?: string
): Promise<{ flowId: string }> =>
  session.call('backend_verification_request', deviceId ? { deviceId } : {});
