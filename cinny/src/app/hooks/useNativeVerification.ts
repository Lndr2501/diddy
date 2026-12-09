import { useCallback, useEffect, useState } from 'react';
import type { NativeSession } from '../../client/nativeSession';
import {
  applyVerificationUpdates,
  flowToShow,
  NativeVerificationFlow,
} from '../../client/nativeVerification';

/**
 * The interactive verification flow of the native session the dialog shows, from the `verification`
 * events of the sync deltas. `dismiss` hides a finished (or abandoned) flow for good.
 */
export function useNativeVerification(session: NativeSession | undefined) {
  const [flows, setFlows] = useState<NativeVerificationFlow[]>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!session) return undefined;
    return session.subscribe((event) => {
      if (event.type === 'verification') {
        setFlows((current) => applyVerificationUpdates(current, event.flows));
      } else if (event.type === 'stopped') {
        setFlows([]);
      }
    });
  }, [session]);

  const dismiss = useCallback((flowId: string) => {
    setDismissed((current) => new Set(current).add(flowId));
  }, []);

  return { flow: flowToShow(flows, dismissed), dismiss };
}
