import { createContext, useContext } from 'react';
import { SpecVersions } from '../cs-api';

const SpecVersionsContext = createContext<SpecVersions | null>(null);

export const SpecVersionsProvider = SpecVersionsContext.Provider;

export function useSpecVersions(): SpecVersions {
  const versions = useContext(SpecVersionsContext);
  if (!versions) throw new Error('Server versions are not provided!');
  return versions;
}

/** The versions when there are some; the native shell (Rust backend) has no JS client to ask. */
export function useSpecVersionsOptional(): SpecVersions | null {
  return useContext(SpecVersionsContext);
}
