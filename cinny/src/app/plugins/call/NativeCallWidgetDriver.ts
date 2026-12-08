import {
  type Capability,
  type IGetMediaConfigResult,
  type IOpenIDUpdate,
  type IReadEventRelationsResult,
  type IRoomEvent,
  type ISearchUserDirectoryResult,
  type ISendEventDetails,
  OpenIDRequestState,
  SimpleObservable,
  WidgetDriver,
} from 'matrix-widget-api';
import type { NativeRtcTransport } from '../../../client/nativeRtcTransport';
import { getCallCapabilities } from './utils';
import { nativeCallCapabilities } from './nativeCallModel';
import { createOpenIdTokenCache } from './openIdTokenCache';
import { diag } from '../diagnostics';

const unsupported = (what: string) =>
  new Error(`${what} is not available with the Rust backend yet`);

/**
 * What Element Call may ask of the parent on the native session (issue #299): the operations of
 * `CallWidgetDriver`, served by `NativeRtcTransport` (sidecar commands) instead of matrix-js-sdk.
 * One driver per call: it is bound to the transport's room and ends with it.
 *
 * Not on the sidecar yet, and not granted as capabilities (`nativeCallCapabilities`): delayed
 * events and file upload/download. Timeline and relation reads answer empty: the call page needs
 * the room state and the live events, which the transport delivers.
 */
export class NativeCallWidgetDriver extends WidgetDriver {
  private readonly allowed: Set<Capability>;

  private readonly openId: ReturnType<typeof createOpenIdTokenCache>;

  public constructor(
    private readonly transport: NativeRtcTransport,
    userId: string,
    deviceId: string
  ) {
    super();
    this.allowed = nativeCallCapabilities(getCallCapabilities(transport.roomId, userId, deviceId));
    this.openId = createOpenIdTokenCache(() => transport.getOpenIdToken());
  }

  public async validateCapabilities(requested: Set<Capability>): Promise<Set<Capability>> {
    return new Set(Array.from(requested).filter((cap) => this.allowed.has(cap)));
  }

  /** The widget is confined to its room; an event for any other room is refused. */
  private ownRoom(targetRoomId: string | null): void {
    if (targetRoomId && targetRoomId !== this.transport.roomId) {
      throw new Error('the call page may only use the room it was opened for');
    }
  }

  public async sendEvent(
    eventType: string,
    content: Record<string, unknown>,
    stateKey: string | null = null,
    targetRoomId: string | null = null
  ): Promise<ISendEventDetails> {
    this.ownRoom(targetRoomId);
    return this.transport.sendEvent(eventType, content, stateKey);
  }

  public async sendToDevice(
    eventType: string,
    encrypted: boolean,
    contentMap: { [userId: string]: { [deviceId: string]: object } }
  ): Promise<void> {
    await this.transport.sendToDevice(
      eventType,
      encrypted,
      contentMap as Record<string, Record<string, Record<string, unknown>>>
    );
  }

  public async readRoomState(
    roomId: string,
    eventType: string,
    stateKey: string | undefined
  ): Promise<IRoomEvent[]> {
    if (roomId !== this.transport.roomId) return [];
    return (await this.transport.readRoomState(eventType, stateKey)) as unknown as IRoomEvent[];
  }

  // eslint-disable-next-line class-methods-use-this
  public async readRoomTimeline(): Promise<IRoomEvent[]> {
    return [];
  }

  // eslint-disable-next-line class-methods-use-this
  public async readEventRelations(): Promise<IReadEventRelationsResult> {
    return { chunk: [] };
  }

  public async askOpenID(observer: SimpleObservable<IOpenIDUpdate>): Promise<void> {
    // Like the JS driver: the widget API does not await this, so a failure must be answered here.
    try {
      observer.update({
        state: OpenIDRequestState.Allowed,
        token: await this.openId.get(),
      });
    } catch (e) {
      diag(`call: OpenID token failed: ${e instanceof Error ? e.message : String(e)}`);
      observer.update({ state: OpenIDRequestState.Blocked });
    }
  }

  public getKnownRooms(): string[] {
    return [this.transport.roomId];
  }

  // The rest is not granted (see the class comment); answering with an error keeps a rogue call.
  // eslint-disable-next-line class-methods-use-this
  public async sendDelayedEvent(): Promise<never> {
    throw unsupported('Delayed events');
  }

  // eslint-disable-next-line class-methods-use-this
  public async cancelScheduledDelayedEvent(): Promise<void> {
    throw unsupported('Delayed events');
  }

  // eslint-disable-next-line class-methods-use-this
  public async restartScheduledDelayedEvent(): Promise<void> {
    throw unsupported('Delayed events');
  }

  // eslint-disable-next-line class-methods-use-this
  public async sendScheduledDelayedEvent(): Promise<void> {
    throw unsupported('Delayed events');
  }

  // eslint-disable-next-line class-methods-use-this
  public async searchUserDirectory(): Promise<ISearchUserDirectoryResult> {
    throw unsupported('The user directory');
  }

  // eslint-disable-next-line class-methods-use-this
  public async getMediaConfig(): Promise<IGetMediaConfigResult> {
    throw unsupported('The media config');
  }

  // eslint-disable-next-line class-methods-use-this
  public async uploadFile(): Promise<{ contentUri: string }> {
    throw unsupported('File upload');
  }

  // eslint-disable-next-line class-methods-use-this
  public async downloadFile(): Promise<{ file: XMLHttpRequestBodyInit }> {
    throw unsupported('File download');
  }
}
