/**
 * The Element Call bridge on the native session (issue #299): what
 * `CallWidgetDriver` needs from the parent client — room state, state and
 * message events, redactions, to-device messages, the OpenID token and the
 * live call traffic — over the sidecar commands instead of matrix-js-sdk.
 * Tested against a fake session in cinny/tests/nativeRtcTransport.test.cjs.
 *
 * Widget operation → sidecar command:
 * - `readRoomState` → `backend_room_state`
 * - `sendEvent` (state) → `backend_send_state`; (`m.room.redaction`) →
 *   `backend_redact`; (other) → `backend_send_event` with a transaction id
 * - `sendToDevice` → `backend_send_to_device` (plain, or Olm per content)
 * - `askOpenID` → `backend_openid_token`
 * - live room events / to-device → the `rtc` / `to_device` session events
 * - delayed events (MSC4140) are not on the sidecar yet: the driver keeps
 *   reporting them unsupported on the native path.
 *
 * Rules carried over from the JS path:
 * - To-device messages wait in a bounded buffer until the widget listens, so
 *   keys that arrive while the call page loads are not lost.
 * - MatrixRTC media keys (`io.element.call.encryption_keys`) count only when
 *   Olm-encrypted, for this room, and from the device the key claims
 *   (`member.claimed_device_id` = the Olm sender device). Anything else is
 *   dropped and reported, never handed to the widget.
 * - Everything is bound to the session it arrived in: a session change ends
 *   the transport (buffer emptied, `stopped`), so keys of an old session or
 *   account never reach a new call.
 * - A to-device send that could not reach some devices fails visibly with
 *   those devices instead of pretending the key arrived.
 */
import type { MatrixBackendEvent } from './matrixBackendContract';
import type { BackendToDeviceMessage } from './backendSyncLoop';
import { newTxnId } from './nativeRoomTimeline';
import { RtcDeliveryError } from './rtcDeliveryError';

export { RtcDeliveryError };

export type RtcSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  subscribe(listener: (event: MatrixBackendEvent) => void): () => void;
};

export const MEDIA_KEYS_TYPE = 'io.element.call.encryption_keys';
const REDACTION = 'm.room.redaction';
/** To-device messages kept while nobody listens; the oldest go first. */
export const TO_DEVICE_BUFFER = 200;

export type RtcWarning =
  | { kind: 'unencrypted_key'; sender: string }
  | { kind: 'key_device_mismatch'; sender: string; claimed: string | null; device: string | null }
  | { kind: 'key_wrong_room'; sender: string; roomId: string | null }
  | { kind: 'buffer_overflow'; dropped: number };

type ToDeviceListener = (message: BackendToDeviceMessage) => void;
type RoomEventListener = (event: Record<string, unknown>) => void;

const stringOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * Why a message must not reach the widget, or null when it may. Media keys are
 * only accepted when Olm-encrypted, explicitly for this room, and from an
 * authenticated sender device that matches the device the key claims — a
 * missing room id, sender device or claimed device is a rejection, not a pass.
 */
export const checkToDeviceMessage = (
  message: BackendToDeviceMessage,
  roomId: string
): RtcWarning | null => {
  if (message.type !== MEDIA_KEYS_TYPE) return null;
  if (!message.encrypted) return { kind: 'unencrypted_key', sender: message.sender };
  const keyRoom = stringOf(message.content.room_id);
  if (keyRoom !== roomId) {
    return { kind: 'key_wrong_room', sender: message.sender, roomId: keyRoom };
  }
  const member = message.content.member as Record<string, unknown> | undefined;
  const claimed = stringOf(member?.claimed_device_id) ?? stringOf(message.content.device_id);
  if (claimed === null || message.senderDevice === null || claimed !== message.senderDevice) {
    return {
      kind: 'key_device_mismatch',
      sender: message.sender,
      claimed,
      device: message.senderDevice,
    };
  }
  return null;
};

export class NativeRtcTransport {
  readonly roomId: string;

  private readonly session: RtcSession;

  private readonly buffer: BackendToDeviceMessage[] = [];

  private readonly toDeviceListeners = new Set<ToDeviceListener>();

  private readonly roomListeners = new Set<RoomEventListener>();

  private readonly warningListeners = new Set<(warning: RtcWarning) => void>();

  private readonly closeListeners = new Set<() => void>();

  private readonly unsubscribe: () => void;

  private stopped = false;

  constructor(session: RtcSession, roomId: string) {
    this.session = session;
    this.roomId = roomId;
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  readRoomState(eventType: string, stateKey?: string): Promise<Array<Record<string, unknown>>> {
    return this.session.call('backend_room_state', {
      roomId: this.roomId,
      eventType,
      ...(stateKey !== undefined ? { stateKey } : {}),
    });
  }

  /** Sends a state event, a redaction or a message event like the widget driver does. */
  async sendEvent(
    eventType: string,
    content: Record<string, unknown>,
    stateKey: string | null = null
  ): Promise<{ roomId: string; eventId: string }> {
    this.ensureRunning();
    let eventId: string;
    if (typeof stateKey === 'string') {
      eventId = await this.session.call('backend_send_state', {
        roomId: this.roomId,
        eventType,
        stateKey,
        content,
      });
    } else if (eventType === REDACTION) {
      eventId = await this.session.call('backend_redact', {
        roomId: this.roomId,
        eventId: content.redacts,
        ...(typeof content.reason === 'string' ? { reason: content.reason } : {}),
      });
    } else {
      eventId = await this.session.call('backend_send_event', {
        roomId: this.roomId,
        eventType,
        content,
        txnId: newTxnId(),
      });
    }
    return { roomId: this.roomId, eventId };
  }

  /** Sends to-device messages; rejects with `RtcDeliveryError` when devices were not reached. */
  async sendToDevice(
    eventType: string,
    encrypted: boolean,
    messages: Record<string, Record<string, Record<string, unknown>>>
  ): Promise<void> {
    this.ensureRunning();
    // Media keys never leave unencrypted, whatever the widget asks for.
    if (eventType === MEDIA_KEYS_TYPE && !encrypted) {
      throw new Error('media keys must be sent encrypted');
    }
    const result = await this.session.call<{ failures: Array<[string, string]> }>(
      'backend_send_to_device',
      { eventType, encrypted, messages }
    );
    if (result.failures.length) throw new RtcDeliveryError(result.failures);
  }

  getOpenIdToken(): Promise<{
    access_token: string;
    token_type: string;
    matrix_server_name: string;
    expires_in: number;
  }> {
    this.ensureRunning();
    return this.session.call('backend_openid_token');
  }

  /** Delivers buffered and future to-device messages that passed the checks. */
  onToDevice(listener: ToDeviceListener): () => void {
    this.toDeviceListeners.add(listener);
    const pending = this.buffer.splice(0);
    pending.forEach((message) => listener(message));
    return () => {
      this.toDeviceListeners.delete(listener);
    };
  }

  /** Live MatrixRTC room events of this room. */
  onRoomEvent(listener: RoomEventListener): () => void {
    this.roomListeners.add(listener);
    return () => {
      this.roomListeners.delete(listener);
    };
  }

  /** Dropped messages, so the call view can show that a key was refused. */
  onWarning(listener: (warning: RtcWarning) => void): () => void {
    this.warningListeners.add(listener);
    return () => {
      this.warningListeners.delete(listener);
    };
  }

  /** Tells when the bridge ended (call left, session changed), so the call view can end too. */
  onClose(listener: () => void): () => void {
    if (this.stopped) {
      listener();
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** Ends the bridge (call left, window closed, session changed). */
  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.buffer.length = 0;
    this.toDeviceListeners.clear();
    this.roomListeners.clear();
    const closed = [...this.closeListeners];
    this.closeListeners.clear();
    closed.forEach((listener) => listener());
  }

  private ensureRunning() {
    if (this.stopped) throw new Error('the call bridge was closed (session changed or call left)');
  }

  private onEvent(event: MatrixBackendEvent) {
    if (this.stopped) return;
    switch (event.type) {
      case 'to_device':
        event.messages.forEach((message) => this.onToDeviceMessage(message));
        break;
      case 'rtc':
        event.events
          .filter((entry) => entry.roomId === this.roomId)
          .forEach((entry) => this.roomListeners.forEach((listener) => listener(entry.event)));
        break;
      case 'stopped':
        // A new session (or none): nothing of this one may reach a later call.
        this.close();
        break;
      case 'state':
        if (event.state === 'signed_out' || event.state === 'starting') this.close();
        break;
      default:
        break;
    }
  }

  private onToDeviceMessage(message: BackendToDeviceMessage) {
    const warning = checkToDeviceMessage(message, this.roomId);
    if (warning) {
      this.warn(warning);
      return;
    }
    if (this.toDeviceListeners.size) {
      this.toDeviceListeners.forEach((listener) => listener(message));
      return;
    }
    this.buffer.push(message);
    if (this.buffer.length > TO_DEVICE_BUFFER) {
      const dropped = this.buffer.length - TO_DEVICE_BUFFER;
      this.buffer.splice(0, dropped);
      this.warn({ kind: 'buffer_overflow', dropped });
    }
  }

  private warn(warning: RtcWarning) {
    this.warningListeners.forEach((listener) => listener(warning));
  }
}
