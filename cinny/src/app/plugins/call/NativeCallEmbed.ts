import { ClientWidgetApi, IRoomEvent, Widget, WidgetApiToWidgetAction } from 'matrix-widget-api';
import type { NativeSession } from '../../../client/nativeSession';
import { NativeRtcTransport, type RtcWarning } from '../../../client/nativeRtcTransport';
import { nativeCallStatusOf } from '../../../client/nativeCallStatus';
import { trimTrailingSlash } from '../../utils/common';
import { CallEmbed } from './CallEmbed';
import { NativeCallWidgetDriver } from './NativeCallWidgetDriver';
import { CallControl } from './CallControl';
import { CallControlState } from './CallControlState';
import { ElementCallThemeKind, ElementMediaStateDetail, ElementWidgetActions } from './types';
import { describeWarning, nativeCallIntent, nativeCallWidgetUrl } from './nativeCallModel';
import { createToDeviceFeeder, ToDeviceFeeder } from './toDeviceFeeder';
import { createThemeSync, ThemeSync } from './callThemeSync';
import { installVideoCodecPreference } from './codecPreference';
import { installScreenShareAudio, screenShareAudio } from './screenShareAudio';
import { installSoundboard, releaseCallMicrophones } from './soundboard';
import { installLocalSpeaking, stopLocalSpeaking } from './localSpeaking';
import { installCameraChoice } from './cameraDevices';
import { installCallTheme } from './callTheme';
import { installScreenShareGrid } from './screenShareGrid';
import { installVoiceBoost } from './voiceBoost';
import { getAudioPrefs } from './audioDevices';
import { installUserVolumeMemory } from './userVolume';
import { startReceiveWatch, startVideoReceiveWatch, trackPeerConnections } from './streamStats';
import { installE2eeWatch } from './e2eeWatch';
import { installContextMenuGuard } from '../contextMenu';
import { installCallFrameMenu } from '../callFrameMenu';
import { diag } from '../diagnostics';

/** How long a hung-up call page may take to send its leave event before it is removed. */
const LEAVE_GRACE_MS = 5000;

export type NativeCallOptions = {
  roomId: string;
  /** The room is a direct message (rings the other side, which the native path cannot do yet). */
  dm: boolean;
  /** The room has an encryption state event: the call encrypts its media. */
  encrypted: boolean;
  themeKind: ElementCallThemeKind;
  container: HTMLElement;
  video: boolean;
  microphone: boolean;
  sound: boolean;
};

/**
 * The Element Call page of a call on the native session (issue #299). Same page, same iframe and
 * the same Diddy media helpers as `CallEmbed`, but the parent side is the sidecar: widget
 * operations go through `NativeCallWidgetDriver` and `NativeRtcTransport`, live room events and
 * media keys come from the sync deltas, and nothing here touches matrix-js-sdk objects.
 *
 * The matrix-js-sdk path only adds what needs its client: the room's call state is read from the
 * native call status (`nativeCallStatusOf`), ringing and the call panel's extras are missing.
 */
export class NativeCallEmbed {
  public readonly call: ClientWidgetApi;

  public readonly iframe: HTMLIFrameElement;

  public readonly control: CallControl;

  public readonly roomId: string;

  public readonly encrypted: boolean;

  public joined = false;

  private disposed = false;

  private leaving = false;

  private readonly container: HTMLElement;

  private readonly transport: NativeRtcTransport;

  private readonly feeder: ToDeviceFeeder;

  private readonly themeSync: ThemeSync<ElementCallThemeKind>;

  private readonly disposables: Array<() => void> = [];

  private readonly disposeListeners = new Set<() => void>();

  public static create(session: NativeSession, options: NativeCallOptions): NativeCallEmbed {
    const identity = session.identity();
    if (!identity) throw new Error('Not signed in: the call cannot start.');
    const ongoing = nativeCallStatusOf(session).getMembers(options.roomId).length > 0;
    const intent = nativeCallIntent(options.dm, ongoing, options.video);
    const url = nativeCallWidgetUrl({
      parentOrigin: window.location.origin,
      pageUrl: new URL(
        `${trimTrailingSlash(import.meta.env.BASE_URL)}/public/element-call/index.html`,
        window.location.origin
      ).href,
      baseUrl: identity.homeserver,
      roomId: options.roomId,
      userId: identity.userId,
      deviceId: identity.deviceId,
      intent,
      encrypted: options.encrypted,
      theme: options.themeKind,
    });
    const widget = new Widget({
      id: 'call-embed',
      creatorUserId: identity.userId,
      name: 'Call',
      type: 'm.call',
      url,
      waitForIframeLoad: false,
      data: {},
    });
    const transport = new NativeRtcTransport(session, options.roomId);
    try {
      return new NativeCallEmbed(
        session,
        transport,
        widget,
        options,
        new CallControlState(options.microphone, options.video, options.sound)
      );
    } catch (e) {
      transport.close();
      throw e;
    }
  }

  private constructor(
    session: NativeSession,
    transport: NativeRtcTransport,
    widget: Widget,
    options: NativeCallOptions,
    controlState: CallControlState
  ) {
    const identity = session.identity();
    if (!identity) throw new Error('Not signed in: the call cannot start.');
    const iframe = CallEmbed.getIframe(widget.getCompleteUrl({ currentUserId: identity.userId }));
    options.container.append(iframe);

    const driver = new NativeCallWidgetDriver(transport, identity.userId, identity.deviceId);
    const call = new ClientWidgetApi(widget, iframe, driver);

    this.transport = transport;
    this.call = call;
    this.iframe = iframe;
    this.container = options.container;
    this.roomId = options.roomId;
    this.encrypted = options.encrypted;

    this.themeSync = createThemeSync<ElementCallThemeKind>(
      options.themeKind,
      (name) => call.transport.send(WidgetApiToWidgetAction.ThemeChange, { name }),
      diag
    );
    this.disposables.push(this.listenEvent('ready', () => this.themeSync.ready()));

    this.feeder = createToDeviceFeeder({
      roomId: options.roomId,
      canReceive: (type) => call.canReceiveToDeviceEvent(type),
      feed: (raw, encrypted) => call.feedToDevice(raw as IRoomEvent, encrypted),
      log: diag,
    });
    this.disposables.push(
      this.listenEvent('capabilitiesNotified', () => this.feeder.capabilitiesApproved()),
      this.listenEvent('ready', () => this.feeder.pageReady()),
      () => this.feeder.dispose()
    );

    // Memberships of the call, for the rule that an old membership's key is never handed over.
    const status = nativeCallStatusOf(session);
    const refreshMemberships = () =>
      this.feeder.updateMemberships(
        status
          .getMembers(options.roomId)
          .map(({ userId, deviceId, memberId }) => ({ userId, deviceId, memberId }))
      );
    this.disposables.push(status.subscribe(refreshMemberships));
    status.ensure(options.roomId).then(refreshMemberships, () => undefined);
    refreshMemberships();

    this.disposables.push(
      transport.onToDevice((message) =>
        this.feeder.receive(
          { type: message.type, sender: message.sender, content: message.content },
          message.encrypted
        )
      ),
      transport.onRoomEvent((event) => this.feedRoomEvent(event)),
      transport.onWarning((warning) => diag(`call: ${describeWarning(warning)}`))
    );

    this.control = new CallControl(controlState, call, iframe);
    this.control.startObserving();
    this.installMediaPatches(identity.userId);

    let initialMediaEvent = true;
    this.disposables.push(
      this.listenAction<ElementMediaStateDetail>(ElementWidgetActions.DeviceMute, (evt) => {
        if (initialMediaEvent) {
          initialMediaEvent = false;
          this.control.applyState();
          return;
        }
        this.control.onMediaState(evt);
      }),
      this.listenAction(ElementWidgetActions.JoinCall, () => {
        this.joined = true;
      })
    );

    // The widget is locked to the room it was opened for (confineToRoom).
    call.setViewedRoomId(options.roomId);

    // Last, so everything it ends exists: the session changed or ended under the call, and
    // nothing of this call may go on (keys, sends).
    this.disposables.push(
      transport.onClose(() => {
        diag('call: the call bridge ended (session changed), the call is closed');
        this.dispose();
      })
    );
  }

  /** Diddy's helpers for the call page: the ones that do not depend on the Matrix client. */
  private installMediaPatches(userId: string) {
    const { iframe } = this;
    let receiveWatchWindow: Window | undefined;
    let stopReceiveWatch: (() => void) | undefined;
    this.disposables.push(() => stopReceiveWatch?.());
    const install = () => {
      // peer connections: ping / stream diagnostics and the "connection lost" sound
      trackPeerConnections(iframe.contentWindow);
      installE2eeWatch(iframe.contentWindow);
      this.disposables.push(startReceiveWatch(iframe.contentWindow));
      const target = iframe.contentWindow;
      if (target && target !== receiveWatchWindow) {
        stopReceiveWatch?.();
        receiveWatchWindow = target;
        stopReceiveWatch = startVideoReceiveWatch(target);
      }
      // system audio for screen sharing, and soundboard clips mixed into the microphone
      installScreenShareAudio(iframe.contentWindow);
      installContextMenuGuard(iframe.contentWindow?.document);
      installCallFrameMenu(iframe.contentWindow?.document, iframe);
      installSoundboard(iframe.contentWindow, () => this.control.micUnavailable());
      installLocalSpeaking(iframe.contentWindow);
      installCameraChoice(iframe.contentWindow);
      installVideoCodecPreference(iframe.contentWindow);
      installCallTheme(iframe.contentWindow);
      installScreenShareGrid(iframe.contentWindow);
      installVoiceBoost(iframe.contentWindow, getAudioPrefs, () => !this.control.sound);
      installUserVolumeMemory(iframe.contentWindow, userId);
    };
    // As early as possible: Element Call may ask for the microphone right away. The installers
    // are idempotent, so the load handler is a safety net.
    const early = window.setInterval(() => {
      const target = iframe.contentWindow;
      if (target && target.location.href !== 'about:blank') {
        install();
        window.clearInterval(early);
      }
    }, 5);
    window.setTimeout(() => window.clearInterval(early), 5000);
    this.disposables.push(() => window.clearInterval(early));
    iframe.onload = () => {
      this.control.startObserving();
      install();
    };
  }

  /** A live MatrixRTC event of the room (the transport's rtc deltas) to the call page. */
  private feedRoomEvent(event: Record<string, unknown>) {
    if (this.disposed) return;
    // The sidecar's events carry no room id; the widget API needs it to route the event.
    const raw = { ...event, room_id: this.roomId } as unknown as IRoomEvent;
    this.call.feedEvent(raw).catch((e) => diag(`call: event not fed to the page: ${String(e)}`));
    if (typeof event.state_key === 'string') {
      this.call
        .feedStateUpdate(raw)
        .catch((e) => diag(`call: state update not fed to the page: ${String(e)}`));
    }
  }

  get document(): Document | undefined {
    return this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
  }

  public setTheme(theme: ElementCallThemeKind): void {
    this.themeSync.set(theme);
  }

  public hangup() {
    return this.call.transport.send(ElementWidgetActions.HangupCall, {});
  }

  /** A refused or lost key, a failed delivery: shown by the view, written to the log here. */
  public onWarning(listener: (warning: RtcWarning) => void): () => void {
    return this.transport.onWarning(listener);
  }

  /** Ends the call from Diddy's side but lets the page send its leave event first. */
  public disposeAfterLeave(): void {
    if (this.disposed || this.leaving) return;
    if (!this.joined) {
      this.dispose();
      return;
    }
    this.leaving = true;
    this.iframe.style.visibility = 'hidden';
    this.iframe.style.pointerEvents = 'none';
    releaseCallMicrophones(this.iframe.contentWindow);
    screenShareAudio.stop();
    const closeAction = `action:${ElementWidgetActions.Close}`;
    let timer: number | undefined;
    const finish = () => {
      window.clearTimeout(timer);
      this.call.off(closeAction, finish);
      if (!this.disposed) this.dispose();
    };
    timer = window.setTimeout(finish, LEAVE_GRACE_MS);
    this.call.on(closeAction, finish);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.themeSync.stop();
    this.disposables.forEach((disposable) => disposable());
    this.call.stop();
    stopLocalSpeaking(this.iframe.contentWindow);
    releaseCallMicrophones(this.iframe.contentWindow);
    this.container.removeChild(this.iframe);
    this.control.dispose();
    if (!this.leaving) screenShareAudio.stop();
    // after the page's last widget messages: keys and sends of this call end here
    this.transport.close();
    const listeners = [...this.disposeListeners];
    this.disposeListeners.clear();
    listeners.forEach((listener) => listener());
  }

  /** The call is over (hung up, closed, or ended because the session changed). */
  public onDispose(listener: () => void): () => void {
    if (this.disposed) {
      listener();
      return () => undefined;
    }
    this.disposeListeners.add(listener);
    return () => {
      this.disposeListeners.delete(listener);
    };
  }

  public listenAction<T>(type: string, callback: (event: CustomEvent<T>) => void) {
    return this.listenEvent(`action:${type}`, callback);
  }

  public listenEvent<T>(type: string, callback: (event: T) => void) {
    this.call.on(type, callback);
    return () => {
      this.call.off(type, callback);
    };
  }
}
