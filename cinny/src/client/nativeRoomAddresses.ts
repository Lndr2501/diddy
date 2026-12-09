/**
 * Pure TypeScript operations behind the native room settings "Addresses", "Publish to Directory" and
 * "Upgrade" sections: the main and published addresses (`m.room.canonical_alias`), the local addresses
 * and the room directory visibility of the sidecar commands `backend_room_aliases`,
 * `backend_set_room_alias`, `backend_delete_room_alias`, `backend_get_room_visibility`,
 * `backend_set_room_visibility`, and `backend_upgrade_room`. Unit-tested in
 * tests/nativeRoomAddresses.test.cjs.
 */
import { asNativeError } from './nativeBackendError';

export type NativeAddressSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

const CANONICAL_ALIAS = 'm.room.canonical_alias';

export type NativeCanonicalAlias = {
  /** The main address. */
  alias?: string;
  /** More published addresses. */
  altAliases: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isAddress = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Reads the content of an `m.room.canonical_alias` event (an empty or missing one is no address). */
export const parseCanonicalAlias = (content: unknown): NativeCanonicalAlias => {
  if (!isRecord(content)) return { altAliases: [] };
  const altAliases = Array.isArray(content.alt_aliases) ? content.alt_aliases.filter(isAddress) : [];
  return {
    alias: isAddress(content.alias) ? content.alias : undefined,
    altAliases: altAliases.filter((alias) => alias !== content.alias),
  };
};

/** Every published address, the main one first. */
export const publishedAddresses = (canonical: NativeCanonicalAlias): string[] =>
  canonical.alias ? [canonical.alias, ...canonical.altAliases] : [...canonical.altAliases];

const canonicalContent = (alias: string | undefined, altAliases: string[]) => ({
  ...(alias ? { alias } : {}),
  alt_aliases: altAliases,
});

/** The new content when `alias` becomes the main address (`undefined` unsets it); the old main stays published. */
export const mainAliasContent = (current: NativeCanonicalAlias, alias: string | undefined) => {
  const alt: string[] = [];
  if (current.alias && current.alias !== alias) alt.push(current.alias);
  current.altAliases.forEach((other) => {
    if (other !== alias && !alt.includes(other)) alt.push(other);
  });
  return canonicalContent(alias, alt);
};

/** The new content when more addresses are published. */
export const publishAliasesContent = (current: NativeCanonicalAlias, aliases: readonly string[]) => {
  const alt = [...current.altAliases];
  aliases.forEach((alias) => {
    if (alias !== current.alias && !alt.includes(alias)) alt.push(alias);
  });
  return canonicalContent(current.alias, alt);
};

/** The new content when addresses are unpublished (the main address stays: unset it first). */
export const unpublishAliasesContent = (current: NativeCanonicalAlias, aliases: readonly string[]) =>
  canonicalContent(
    current.alias,
    current.altAliases.filter((alias) => !aliases.includes(alias))
  );

/** Reads the room's `m.room.canonical_alias` state. */
export const fetchNativeCanonicalAlias = async (
  session: NativeAddressSession,
  roomId: string
): Promise<NativeCanonicalAlias> => {
  try {
    const events = await session.call<Array<Record<string, unknown>>>('backend_room_state', {
      roomId,
      eventType: CANONICAL_ALIAS,
      stateKey: '',
    });
    return parseCanonicalAlias(Array.isArray(events) ? events[0]?.content : undefined);
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Sends a new `m.room.canonical_alias` event. */
export const sendNativeCanonicalAlias = async (
  session: NativeAddressSession,
  roomId: string,
  content: ReturnType<typeof canonicalContent>
): Promise<string> => {
  try {
    return await session.call<string>('backend_send_state', {
      roomId,
      eventType: CANONICAL_ALIAS,
      stateKey: '',
      content,
    });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** The local addresses of the room as the homeserver knows them. */
export const fetchNativeLocalAliases = async (
  session: NativeAddressSession,
  roomId: string
): Promise<string[]> => {
  try {
    const result = await session.call<{ aliases?: string[] }>('backend_room_aliases', { roomId });
    return Array.isArray(result?.aliases) ? result.aliases.filter(isAddress) : [];
  } catch (err) {
    throw asNativeError(err);
  }
};

/** The full address for a typed local part: `#local:server`; spaces become dashes. */
export const localAliasOf = (localPart: string, server: string): string | undefined => {
  const local = localPart.trim().replace(/\s+/g, '-').replace(/^#/, '');
  if (!local || !server) return undefined;
  return `#${local}:${server}`;
};

export const addNativeLocalAlias = async (
  session: NativeAddressSession,
  roomId: string,
  alias: string
): Promise<void> => {
  try {
    await session.call<void>('backend_set_room_alias', { roomId, alias });
  } catch (err) {
    throw asNativeError(err);
  }
};

export const removeNativeLocalAlias = async (
  session: NativeAddressSession,
  alias: string
): Promise<void> => {
  try {
    await session.call<void>('backend_delete_room_alias', { alias });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** The homeserver answered that the address is taken. */
export const isAliasInUseError = (err: unknown): boolean => {
  const error = asNativeError(err);
  return error.errcode === 'M_ROOM_IN_USE' || /M_ROOM_IN_USE/.test(error.message) || error.status === 409;
};

/** Whether the room is listed in the homeserver's public room directory. */
export const fetchNativeDirectoryVisibility = async (
  session: NativeAddressSession,
  roomId: string
): Promise<boolean> => {
  try {
    const result = await session.call<{ visibility?: string }>('backend_get_room_visibility', {
      roomId,
    });
    return result?.visibility === 'public';
  } catch (err) {
    throw asNativeError(err);
  }
};

export const setNativeDirectoryVisibility = async (
  session: NativeAddressSession,
  roomId: string,
  listed: boolean
): Promise<void> => {
  try {
    await session.call<void>('backend_set_room_visibility', {
      roomId,
      visibility: listed ? 'public' : 'private',
    });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Join rules that may be listed in the directory (as on the JS side). */
export const canListInDirectory = (joinRule: string): boolean =>
  joinRule === 'public' || joinRule === 'knock' || joinRule === 'knock_restricted';

/** Room versions offered for an upgrade; the homeserver refuses one it does not run. */
export const UPGRADE_ROOM_VERSIONS: readonly string[] = ['9', '10', '11', '12'];

/** Version 12 and later: the upgrading user is a creator, more can be named. */
export const upgradeSupportsCreators = (version: string): boolean => {
  const num = Number.parseInt(version, 10);
  return Number.isFinite(num) && num >= 12;
};

/** The default target of an upgrade: the newest offered version above the room's own. */
export const defaultUpgradeVersion = (current: string): string => {
  const num = Number.parseInt(current, 10);
  const newer = UPGRADE_ROOM_VERSIONS.filter((v) => Number.parseInt(v, 10) > num);
  return newer[0] ?? UPGRADE_ROOM_VERSIONS[UPGRADE_ROOM_VERSIONS.length - 1];
};

/** Upgrades the room; resolves to the replacement room's id. */
export const upgradeNativeRoom = async (
  session: NativeAddressSession,
  roomId: string,
  newVersion: string,
  additionalCreators: readonly string[] = []
): Promise<string> => {
  try {
    const result = await session.call<{ replacementRoom: string }>('backend_upgrade_room', {
      roomId,
      newVersion,
      ...(upgradeSupportsCreators(newVersion) && additionalCreators.length > 0
        ? { additionalCreators: [...additionalCreators] }
        : {}),
    });
    return result.replacementRoom;
  } catch (err) {
    throw asNativeError(err);
  }
};
