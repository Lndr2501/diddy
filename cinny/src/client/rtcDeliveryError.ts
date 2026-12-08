/** A to-device send of the call bridge (nativeRtcTransport.ts, #299) that some devices did not get. */
export class RtcDeliveryError extends Error {
  readonly failures: Array<[string, string]>;

  constructor(failures: Array<[string, string]>) {
    super(`to-device delivery failed for ${failures.map(([u, d]) => `${u}/${d}`).join(', ')}`);
    this.name = 'RtcDeliveryError';
    this.failures = failures;
  }
}
