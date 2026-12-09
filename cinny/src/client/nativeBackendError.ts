/**
 * The rejection value of the native session's calls (nativeSession.ts, #295): the classified
 * backend error as an `Error`, so callers can branch on `code` and `retryable`.
 */
import { BackendError, BackendErrorCode, classifyBackendError } from './matrixBackendContract';

export class NativeBackendError extends Error {
  readonly code: BackendErrorCode;

  readonly retryable: boolean;

  readonly status?: number;

  readonly errcode?: string;

  readonly maxDelayMs?: number;

  constructor(error: BackendError) {
    super(error.message);
    this.name = 'NativeBackendError';
    this.code = error.code;
    this.retryable = error.retryable;
    this.status = error.status;
    this.errcode = error.errcode;
    this.maxDelayMs = error.maxDelayMs;
  }
}

export const asNativeError = (err: unknown): NativeBackendError =>
  err instanceof NativeBackendError ? err : new NativeBackendError(classifyBackendError(err));

/** Keep the error classification while dropping free-form text from a secret-bearing command. */
export const asPrivateNativeError = (err: unknown, message: string): NativeBackendError => {
  const { code, retryable, status, errcode } = asNativeError(err);
  return new NativeBackendError({ code, retryable, status, errcode, message });
};

/** An answer (or failure) that came back after a lifecycle step replaced its session. */
export const staleError = (): BackendError => ({
  code: 'stale_session',
  message: 'stale session: the answer belongs to a replaced session',
  retryable: false,
});
