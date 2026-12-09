/**
 * Formats sidecar / native backend rejections into clear, user-facing messages
 * for member actions, room settings and account settings. Pure TypeScript.
 */
import { BackendError, classifyBackendError } from './matrixBackendContract';
import { NativeBackendError } from './nativeBackendError';

const FORBIDDEN_DETAIL_RE =
  /^(?:[a-z ]+: )*(?:\[\d{3}\s*\/\s*M_FORBIDDEN\]|M_FORBIDDEN\s*:?)\s*(.*)$/i;

const MATRIX_ERRCODE_RE =
  /^(?:[a-z ]+: )*(?:\[(\d{3})\s*\/\s*(M_[A-Z0-9_]+)\]|(M_[A-Z0-9_]+)\s*:?)\s*(.*)$/i;

const asClassified = (error: unknown): BackendError => {
  if (error instanceof NativeBackendError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  return classifyBackendError(error);
};

/**
 * Turns a sidecar error into a concise message the UI can show directly.
 * `M_FORBIDDEN` always surfaces clearly as a permission error alongside any
 * detail returned by the homeserver.
 */
export const formatNativeError = (error: unknown, fallback = 'Request failed'): string => {
  const classified = asClassified(error);
  const raw = classified.message.trim();

  switch (classified.code) {
    case 'forbidden': {
      const match = FORBIDDEN_DETAIL_RE.exec(raw);
      const detail = match?.[1]?.trim();
      return detail
        ? `Permission denied (M_FORBIDDEN): ${detail}`
        : 'Permission denied (M_FORBIDDEN): You do not have permission to perform this action.';
    }
    case 'auth_failed':
      return raw
        ? `Authentication required: ${raw}`
        : 'Your session has expired. Please sign in again.';
    case 'stale_session':
      return 'The session changed while this request was running. Please try again.';
    case 'not_installed':
      return raw
        ? `This action is not yet supported by the native backend (${raw}).`
        : 'This action is not yet supported by the native backend.';
    case 'unsupported':
      return raw
        ? `${raw}.`
        : 'This is not supported by your homeserver or the selected room.';
    case 'not_started':
      return 'No active native session. Please sign in first.';
    case 'main_window_only':
      return 'The native backend is only available in the main window.';
    case 'timeout':
      return 'The request timed out. Please try again.';
    case 'network':
      return 'Could not reach the server or native backend. Please check your connection and try again.';
    case 'store_unusable':
      return 'The stored native session cannot be opened. Please sign in again.';
    default: {
      if (!raw) return fallback;
      const matrixMatch = MATRIX_ERRCODE_RE.exec(raw);
      if (matrixMatch) {
        const errcode = matrixMatch[2] || matrixMatch[3];
        const detail = matrixMatch[4]?.trim();
        return detail ? `${detail} (${errcode})` : errcode;
      }
      return raw;
    }
  }
};

/** True when the rejection is a Matrix M_FORBIDDEN permission denial. */
export const isForbiddenNativeError = (error: unknown): boolean =>
  asClassified(error).code === 'forbidden';
