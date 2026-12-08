/**
 * The rejection value of the native session's calls (nativeSession.ts, #295): the classified
 * backend error as an `Error`, so callers can branch on `code` and `retryable`.
 */
import { BackendError, BackendErrorCode, classifyBackendError } from './matrixBackendContract';

export class NativeBackendError extends Error {
  readonly code: BackendErrorCode;

  readonly retryable: boolean;

  constructor(error: BackendError) {
    super(error.message);
    this.name = 'NativeBackendError';
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export const asNativeError = (err: unknown): NativeBackendError =>
  err instanceof NativeBackendError ? err : new NativeBackendError(classifyBackendError(err));

/** An answer (or failure) that came back after a lifecycle step replaced its session. */
export const staleError = (): BackendError => ({
  code: 'stale_session',
  message: 'stale session: the answer belongs to a replaced session',
  retryable: false,
});
