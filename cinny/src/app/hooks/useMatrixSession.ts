import { createContext, useContext } from 'react';
import type { DesktopMatrixSession } from '../../client/matrixSession';

/**
 * The session behind the client (issue #295): today always the matrix-js-sdk adapter that
 * ClientRoot creates at the start boundary; the native desktop session plugs in here later.
 */
const MatrixSessionContext = createContext<DesktopMatrixSession | null>(null);

export const MatrixSessionProvider = MatrixSessionContext.Provider;

export function useMatrixSession(): DesktopMatrixSession | null {
  return useContext(MatrixSessionContext);
}
