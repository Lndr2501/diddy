import type { BackendDevice, BackendUiaInfo } from './rustBackend';

/**
 * The other sessions of the account in Settings > Devices on the native backend: the current
 * device is shown above the list, the most recently active session first.
 */
export const sortOtherDevices = (devices: BackendDevice[]): BackendDevice[] =>
  devices
    .filter((device) => !device.isCurrent)
    .sort((a, b) => (b.lastSeenTs ?? 0) - (a.lastSeenTs ?? 0));

/**
 * Whether the server's challenge for signing devices out can be answered with a password
 * (`m.login.password` as the only stage of a flow, with the session to send back).
 */
export const passwordStepOffered = (uia: BackendUiaInfo | undefined): boolean =>
  !!uia?.session &&
  uia.flows.some((flow) => flow.stages?.length === 1 && flow.stages[0] === 'm.login.password');
