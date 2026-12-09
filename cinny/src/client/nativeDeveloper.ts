import type { NativeSession } from './nativeSession';
import { KNOWN_NATIVE_ACCOUNT_DATA_KEYS } from './nativeAccountData';

/**
 * Developer tools on the native backend: the access token to copy and the account-data types of
 * the account. Sidecar commands `backend_access_token` (`{}` -> `{accessToken}`) and
 * `backend_account_data_types` (`{}` -> `{types: string[]}`); until `rust-core/` serves them,
 * `NativeSession.call` rejects with `not_installed`.
 */

export const getNativeAccessToken = async (session: NativeSession): Promise<string> => {
  const result = await session.call<{ accessToken?: string }>('backend_access_token');
  if (typeof result.accessToken !== 'string' || !result.accessToken) {
    throw new Error('The backend returned no access token.');
  }
  return result.accessToken;
};

/** The known keys first, then the other types of the account (what the JS shell lists), no doubles. */
export const mergeAccountDataTypes = (listed: readonly string[] | undefined): string[] => {
  const known = [...KNOWN_NATIVE_ACCOUNT_DATA_KEYS];
  const extra = [...new Set(listed ?? [])].filter((type) => !known.includes(type)).sort();
  return [...known, ...extra];
};

/** The account-data types of the account; the known keys alone when the helper cannot list them. */
export const listNativeAccountDataTypes = async (session: NativeSession): Promise<string[]> => {
  try {
    const result = await session.call<{ types?: string[] }>('backend_account_data_types');
    return mergeAccountDataTypes(Array.isArray(result?.types) ? result.types : undefined);
  } catch {
    return mergeAccountDataTypes(undefined);
  }
};
