import { useSpecVersions, useSpecVersionsOptional } from './useSpecVersions';

export const useMediaAuthentication = (): boolean => {
  const { versions, unstable_features: unstableFeatures } = useSpecVersions();

  // Media authentication is introduced in spec version 1.11
  const authenticatedMedia =
    unstableFeatures?.['org.matrix.msc3916.stable'] || versions.includes('v1.11');

  return authenticatedMedia;
};

/** As `useMediaAuthentication`, but `false` where no server versions are provided (native shell). */
export const useMediaAuthenticationOptional = (): boolean => {
  const specVersions = useSpecVersionsOptional();
  if (!specVersions) return false;
  const { versions, unstable_features: unstableFeatures } = specVersions;
  return Boolean(unstableFeatures?.['org.matrix.msc3916.stable'] || versions.includes('v1.11'));
};
