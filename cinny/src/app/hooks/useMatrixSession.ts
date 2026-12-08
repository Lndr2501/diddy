import { createContext, useContext } from 'react';
import type { DesktopMatrixSession } from '../../client/matrixSession';
import type { NativeSession } from '../../client/nativeSession';

/**
 * The session behind the client (issue #295): the matrix-js-sdk adapter ClientRoot creates at the
 * start boundary, or, with the opt-in "Rust backend" setting, the native session
 * (`NativeClientRoot`; then there is no `MatrixClient` at all).
 */
const MatrixSessionContext = createContext<DesktopMatrixSession | null>(null);

export const MatrixSessionProvider = MatrixSessionContext.Provider;

export function useMatrixSession(): DesktopMatrixSession | null {
  return useContext(MatrixSessionContext);
}

/**
 * The native session, only when the app booted on the Rust backend (`kind === 'rust'`); otherwise
 * `undefined`. Code that has a native path asks this instead of `useMatrixClient()`.
 */
export function useNativeSession(): NativeSession | undefined {
  const session = useMatrixSession();
  return session?.kind === 'rust' ? (session as NativeSession) : undefined;
}
