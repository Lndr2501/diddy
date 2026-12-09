import type { NativeSession } from './nativeSession';

/**
 * Local Megolm key export and import on the native backend. The sidecar only moves the key list
 * as JSON (the same string matrix-js-sdk's `exportRoomKeysAsJson` / `importRoomKeysAsJson` use);
 * the password-protected file is made and read by the shell (`util/cryptE2ERoomKeys`), as in the
 * JS shell. Until `rust-core/` serves `backend_export_room_keys` and `backend_import_room_keys`,
 * `NativeSession.call` rejects with `not_installed`.
 */

export const exportNativeRoomKeysJson = async (session: NativeSession): Promise<string> => {
  const result = await session.call<{ keys?: string }>('backend_export_room_keys');
  if (typeof result.keys !== 'string') throw new Error('The key export returned no keys.');
  return result.keys;
};

export const importNativeRoomKeysJson = (session: NativeSession, keys: string): Promise<unknown> =>
  session.call('backend_import_room_keys', { keys });
