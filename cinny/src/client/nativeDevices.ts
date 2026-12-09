/**
 * Pure TypeScript layer for listing, renaming and removing account devices
 * on the native desktop session (Rust sidecar).
 */
import type { IMyDevice } from 'matrix-js-sdk';
import { asNativeError } from './nativeBackendError';
import type {
  BackendDeleteDevicesResult,
  BackendDevice,
  BackendPasswordAuth,
  BackendUiaInfo,
} from './rustBackend';

export type NativeDevicesSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export const fetchNativeDevices = async (
  session: NativeDevicesSession
): Promise<BackendDevice[]> => {
  try {
    const list = await session.call<BackendDevice[]>('backend_devices');
    return Array.isArray(list) ? list : [];
  } catch (err) {
    throw asNativeError(err);
  }
};

export const renameNativeDevice = async (
  session: NativeDevicesSession,
  deviceId: string,
  displayName: string
): Promise<void> => {
  const trimmed = displayName.trim();
  if (!deviceId || !trimmed) {
    throw new Error('Device name cannot be empty.');
  }
  try {
    await session.call('backend_rename_device', { deviceId, displayName: trimmed });
  } catch (err) {
    throw asNativeError(err);
  }
};

export const deleteNativeDevices = async (
  session: NativeDevicesSession,
  deviceIds: readonly string[],
  auth?: BackendPasswordAuth
): Promise<BackendDeleteDevicesResult> => {
  const uniqueIds = Array.from(new Set(deviceIds.filter((id) => Boolean(id))));
  if (uniqueIds.length === 0) {
    return { deleted: true };
  }
  try {
    return await session.call<BackendDeleteDevicesResult>(
      'backend_delete_devices',
      auth ? { deviceIds: uniqueIds, auth } : { deviceIds: uniqueIds }
    );
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Splits the device list into `[currentDevice, otherDevices]` sorted by latest activity first. */
export const splitNativeDevices = (
  devices: readonly BackendDevice[],
  currentDeviceId?: string
): [BackendDevice | undefined, BackendDevice[]] => {
  let current: BackendDevice | undefined;
  const others: BackendDevice[] = [];
  devices.forEach((device) => {
    if (!current && (device.isCurrent || (currentDeviceId && device.deviceId === currentDeviceId))) {
      current = device;
    } else {
      others.push(device);
    }
  });
  others.sort((a, b) => {
    const tsA = typeof a.lastSeenTs === 'number' ? a.lastSeenTs : -1;
    const tsB = typeof b.lastSeenTs === 'number' ? b.lastSeenTs : -1;
    if (tsA !== tsB) return tsB - tsA;
    return a.deviceId.localeCompare(b.deviceId);
  });
  return [current, others];
};

/** Converts a sidecar `BackendDevice` into the Matrix `IMyDevice` shape expected by `DeviceTile`. */
export const toMatrixDevice = (device: BackendDevice): IMyDevice => ({
  device_id: device.deviceId,
  display_name: device.displayName ?? undefined,
  last_seen_ts: device.lastSeenTs ?? undefined,
  last_seen_ip: device.lastSeenIp ?? undefined,
});

/** True when a UIA challenge offers a single-stage `m.login.password` flow with a session token. */
export const uiaSupportsPassword = (uia: BackendUiaInfo | undefined): boolean =>
  Boolean(
    uia?.session &&
      uia.flows.some((flow) => flow.stages?.length === 1 && flow.stages[0] === 'm.login.password')
  );
