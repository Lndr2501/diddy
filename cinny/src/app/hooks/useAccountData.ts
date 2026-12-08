import { useState, useCallback, useMemo } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { useMatrixClientOptional } from './useMatrixClient';
import { useAccountDataCallback } from './useAccountDataCallback';
import { useNativeSession } from './useMatrixSession';
import { useNativeAccountDataValue } from './useNativeAccountData';

const asSyntheticAccountDataEvent = (
  eventType: string,
  content: Record<string, unknown>
): MatrixEvent =>
  ({
    getType: () => eventType,
    getContent: () => content,
  }) as unknown as MatrixEvent;

export function useAccountData(eventType: string): MatrixEvent | undefined {
  const nativeSession = useNativeSession();
  const mx = useMatrixClientOptional();
  const [event, setEvent] = useState<MatrixEvent | undefined>(() =>
    mx ? mx.getAccountData(eventType as never) : undefined
  );
  const nativeState = useNativeAccountDataValue(nativeSession, eventType);

  useAccountDataCallback(
    nativeSession ? null : mx,
    useCallback(
      (evt) => {
        if (evt.getType() === eventType) {
          setEvent(evt);
        }
      },
      [eventType, setEvent]
    )
  );

  const nativeEvent = useMemo(
    () =>
      nativeState.data ? asSyntheticAccountDataEvent(eventType, nativeState.data) : undefined,
    [eventType, nativeState.data]
  );

  if (nativeSession) return nativeEvent;
  if (!mx) throw new Error('MatrixClient not initialized!');
  return event;
}
