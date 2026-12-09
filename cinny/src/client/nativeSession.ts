/**
 * The native desktop Matrix session (issue #295): the client side of the Rust
 * sidecar behind the shared session contract (`DesktopMatrixSession`,
 * `matrixSession.ts`). Pure TypeScript with an injected `invoke`, so it runs
 * against the Electron sidecar, the Tauri shell (stage 1 only) and a fake in
 * the unit tests (cinny/tests/nativeSession.test.cjs).
 *
 * - Capabilities come from what the running backend announces
 *   (`backend_info`), never from a static list: a feature counts as native
 *   only once the backend that is actually there serves its commands. The
 *   Tauri shell has no `backend_info`; it is reported with the ten stage-1
 *   commands.
 * - Login, restore, logout, suspend and shutdown run one after another. Every
 *   one of them moves the local epoch on, except an unconfirmed logout.
 *   Data calls carry the backend's
 *   session number: an answer that belongs to an earlier session never
 *   reaches the caller (`stale_session`), and the backend refuses a late call
 *   for a replaced session before it touches the new one.
 * - One sync wait runs per session; its deltas become `MatrixBackendEvent`s.
 *   When the sidecar dies under a running session, the session is restored
 *   once (the shell starts a new sidecar on the next call); after that an
 *   `error` event leaves the decision to the UI.
 */
import {
  BackendCapabilities,
  BackendError,
  BackendErrorCode,
  BackendSessionState,
  MatrixBackendEvent,
  classifyBackendError,
} from './matrixBackendContract';
import { BackendSyncDelta, runBackendSyncLoop } from './backendSyncLoop';
import { NativeBackendError, asNativeError, asPrivateNativeError, staleError } from './nativeBackendError';
import type { DesktopMatrixSession, SessionIdentity } from './matrixSession';
import type {
  BackendBootstrapResult,
  BackendEncryptionState,
  BackendLoginFlows,
  BackendPasswordAuth,
} from './rustBackend';

export type NativeInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** The ten commands of contract version 1, served by both shells. */
export const STAGE1_COMMANDS: readonly string[] = Object.freeze([
  'backend_login',
  'backend_restore',
  'backend_whoami',
  'backend_rooms',
  'backend_room_messages',
  'backend_send_message',
  'backend_join',
  'backend_leave',
  'backend_logout',
  'backend_wait_sync',
]);

/** Which commands a capability needs; it counts only when the backend serves all of them. */
export const CAPABILITY_COMMANDS: Readonly<
  Record<Exclude<keyof BackendCapabilities, 'kind'>, string[]>
> = Object.freeze({
  login: ['backend_login'],
  restore: ['backend_restore'],
  sync: ['backend_wait_sync'],
  rooms: ['backend_rooms', 'backend_join', 'backend_leave'],
  messages: ['backend_room_messages', 'backend_send_message'],
  media: [
    'backend_media_download',
    'backend_media_read',
    'backend_media_close',
    'backend_media_upload_begin',
    'backend_media_upload_append',
    'backend_media_upload_finish',
    'backend_send_event',
  ],
  calls: [
    'backend_room_state',
    'backend_send_state',
    'backend_send_event',
    'backend_redact',
    'backend_send_to_device',
    'backend_openid_token',
  ],
  sso: ['backend_login_flows', 'backend_login_token'],
  history: ['backend_room_history', 'backend_invites'],
  recovery: [
    'backend_encryption_state',
    'backend_recover',
    'backend_enable_recovery',
    'backend_bootstrap_cross_signing',
  ],
  verification: [
    'backend_verification_request',
    'backend_verification_accept',
    'backend_verification_start_sas',
    'backend_verification_confirm_sas',
    'backend_verification_cancel',
  ],
});

/** What the probe found: whether the native backend is usable here and what it serves. */
export type NativeSupport = {
  available: boolean;
  reason?: BackendErrorCode;
  /** Contract version (`backend_info`); 1 for a backend without it (Tauri). */
  protocol: number;
  commands: ReadonlySet<string>;
  capabilities: BackendCapabilities;
};

// Commands used by the renderer's login, room list, timeline and composer.
export const NATIVE_RENDERER_COMMANDS = [
  ...CAPABILITY_COMMANDS.login,
  ...CAPABILITY_COMMANDS.restore,
  ...CAPABILITY_COMMANDS.rooms,
  ...CAPABILITY_COMMANDS.sync,
  ...CAPABILITY_COMMANDS.history,
  'backend_logout',
  'backend_room_state',
  'backend_get_account_data',
  'backend_send_message',
  'backend_send_event',
] as const;

type BackendInfo = { protocol: number; commands: string[]; session: number; active: boolean };
type SessionAnswer = SessionIdentity & { session?: number };

export const capabilitiesOf = (commands: ReadonlySet<string>): BackendCapabilities => {
  const has = (names: string[]) => names.every((name) => commands.has(name));
  return {
    kind: 'rust',
    login: has(CAPABILITY_COMMANDS.login),
    restore: has(CAPABILITY_COMMANDS.restore),
    sync: has(CAPABILITY_COMMANDS.sync),
    rooms: has(CAPABILITY_COMMANDS.rooms),
    messages: has(CAPABILITY_COMMANDS.messages),
    media: has(CAPABILITY_COMMANDS.media),
    calls: has(CAPABILITY_COMMANDS.calls),
    sso: has(CAPABILITY_COMMANDS.sso),
    recovery: has(CAPABILITY_COMMANDS.recovery),
    verification: has(CAPABILITY_COMMANDS.verification),
    history: has(CAPABILITY_COMMANDS.history),
  };
};

const NOTHING = capabilitiesOf(new Set());

export type NativeSessionOptions = {
  invoke: NativeInvoke;
  canInvoke: () => boolean;
};

export class NativeSession implements DesktopMatrixSession {
  readonly kind = 'rust' as const;

  private readonly deps: NativeSessionOptions;

  private support: NativeSupport | undefined;

  private state: BackendSessionState = 'signed_out';

  private current: (SessionIdentity & { session: number | undefined }) | undefined;

  /** Moves on with every lifecycle step; answers from an older epoch are dropped. */
  private epoch = 0;

  private lifecycle: Promise<unknown> = Promise.resolve();

  private readonly listeners = new Set<(event: MatrixBackendEvent) => void>();

  /** The epoch whose sync loop is running, if any. */
  private loopEpoch: number | undefined;

  private reconnected = false;

  constructor(deps: NativeSessionOptions) {
    this.deps = deps;
  }

  get capabilities(): BackendCapabilities {
    return this.support?.capabilities ?? NOTHING;
  }

  getState(): BackendSessionState {
    return this.state;
  }

  /** A renderer may keep account data only while this generation is active. */
  activeGeneration(): number | undefined {
    return this.state === 'syncing' ? this.epoch : undefined;
  }

  identity(): SessionIdentity | undefined {
    if (!this.current) return undefined;
    const { userId, deviceId, homeserver } = this.current;
    return { userId, deviceId, homeserver };
  }

  subscribe(listener: (event: MatrixBackendEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Asks the running backend what it serves. Never throws: a missing bridge or
   * sidecar is `available: false` with the reason.
   */
  async probe(): Promise<NativeSupport> {
    const unavailable = (reason: BackendErrorCode): NativeSupport => ({
      available: false,
      reason,
      protocol: 0,
      commands: new Set(),
      capabilities: NOTHING,
    });
    if (!this.deps.canInvoke()) {
      this.support = unavailable('not_installed');
      return this.support;
    }
    try {
      const info = await this.deps.invoke<BackendInfo>('backend_info');
      const commands = new Set(Array.isArray(info?.commands) ? info.commands : []);
      const protocol = typeof info?.protocol === 'number' ? info.protocol : 1;
      const available = protocol >= 2 && NATIVE_RENDERER_COMMANDS.every((cmd) => commands.has(cmd));
      this.support = {
        available,
        ...(!available ? { reason: 'not_installed' as const } : {}),
        protocol,
        commands,
        capabilities: capabilitiesOf(commands),
      };
      return this.support;
    } catch (err) {
      const first = classifyBackendError(err);
      if (first.code !== 'not_installed' || /helper is not installed/i.test(first.message)) {
        this.support = unavailable(first.code);
        return this.support;
      }
    }
    // Stage 1 remains callable through the bridge but cannot back the native renderer.
    try {
      await this.deps.invoke('backend_whoami');
    } catch (err) {
      const classified = classifyBackendError(err);
      if (classified.code !== 'not_started') {
        this.support = unavailable(classified.code);
        return this.support;
      }
    }
    const commands = new Set(STAGE1_COMMANDS);
    this.support = {
      available: false,
      reason: 'not_installed',
      protocol: 1,
      commands,
      capabilities: capabilitiesOf(commands),
    };
    return this.support;
  }

  login(
    homeserver: string,
    user: string,
    password: string,
    deviceName: string
  ): Promise<SessionIdentity> {
    return this.start('backend_login', { homeserver, user, password, deviceName });
  }

  /** Logs in with the one-time token a single sign-on flow hands back (#296). */
  loginWithToken(homeserver: string, token: string, deviceName: string): Promise<SessionIdentity> {
    return this.start('backend_login_token', { homeserver, token, deviceName });
  }

  reauthenticate(
    homeserver: string,
    user: string,
    credential: { password: string } | { token: string }
  ): Promise<SessionIdentity> {
    return this.start('backend_reauthenticate', { homeserver, user, ...credential });
  }

  restore(homeserver: string, user: string): Promise<SessionIdentity> {
    return this.start('backend_restore', { homeserver, user });
  }

  /** How a server can be logged into, after `.well-known` discovery; needs no session. */
  async loginFlows(homeserver: string): Promise<BackendLoginFlows> {
    try {
      return await this.deps.invoke<BackendLoginFlows>('backend_login_flows', { homeserver });
    } catch (err) {
      throw asNativeError(err);
    }
  }

  encryptionState(): Promise<BackendEncryptionState> {
    return this.call('backend_encryption_state');
  }

  /** Unlocks the key backup of the account with the recovery key or passphrase. */
  async recover(key: string): Promise<void> {
    await this.call('backend_recover', { key }).catch((err) => {
      throw asPrivateNativeError(err, 'Could not unlock secret storage');
    });
    this.emit({ type: 'recovery_unlocked' });
  }

  /** Sets up recovery and the key backup; resolves to the recovery key to show once. */
  async enableRecovery(passphrase?: string): Promise<string> {
    const answer = await this.call<{ recoveryKey: string }>(
      'backend_enable_recovery',
      passphrase ? { passphrase } : {}
    ).catch((err) => {
      throw asPrivateNativeError(err, 'Could not set up secret storage and backup');
    });
    this.emit({ type: 'recovery_enabled' });
    return answer.recoveryKey;
  }

  bootstrapCrossSigning(auth?: BackendPasswordAuth): Promise<BackendBootstrapResult> {
    return this.call<BackendBootstrapResult>('backend_bootstrap_cross_signing', auth ? { auth } : {})
      .catch((err) => {
        throw asPrivateNativeError(err, 'Could not set up cross-signing');
      });
  }

  /** Ends the server session before signing out, unless local removal was selected. */
  logout(localOnly = false): Promise<void> {
    return this.enqueueLifecycle(async () => {
      try {
        await this.deps.invoke('backend_logout', this.bound(localOnly ? { localOnly } : {}));
      } catch (err) {
        throw asNativeError(err);
      }
      this.epoch += 1;
      this.current = undefined;
      this.setState('signed_out');
      this.emit({ type: 'stopped', reason: 'logout' });
    });
  }

  /**
   * Stops listening for this window (hidden, switching away) without ending
   * the session in the backend; `resume` picks it up again.
   */
  suspend(): Promise<void> {
    return this.step(async () => {
      if (this.state === 'syncing') this.setState('stopped');
    });
  }

  resume(): Promise<void> {
    return this.step(async (epoch) => {
      if (this.current && this.state !== 'reauth_required') this.startLoop(epoch);
    });
  }

  /** Ends this client's use of the session (window closes); the backend keeps it for the next start. */
  stop(): Promise<void> {
    return this.step(async () => {
      this.setState('stopped');
      this.emit({ type: 'stopped', reason: 'shutdown' });
    });
  }

  /**
   * One data command for the running session. Rejects with a
   * `NativeBackendError`: `stale_session` when a lifecycle step replaced the
   * session while the call was out.
   */
  async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const epoch = this.activeGeneration();
    if (epoch === undefined) throw new NativeBackendError(staleError());
    if (this.support && !this.support.commands.has(cmd)) {
      throw new NativeBackendError({
        code: 'not_installed',
        message: `unknown command: ${cmd}`,
        retryable: false,
      });
    }
    let value: T;
    try {
      value = await this.deps.invoke<T>(cmd, this.bound(args));
    } catch (err) {
      if (this.activeGeneration() !== epoch) throw new NativeBackendError(staleError());
      throw asNativeError(err);
    }
    if (this.activeGeneration() !== epoch) throw new NativeBackendError(staleError());
    return value;
  }

  private bound(args: Record<string, unknown>): Record<string, unknown> {
    const session = this.current?.session;
    // Only contract 2 knows the `session` argument; Tauri's stage-1 commands would ignore it anyway.
    if (session === undefined || (this.support?.protocol ?? 1) < 2) return args;
    return { ...args, session };
  }

  /** Runs one lifecycle step after the ones before it, in a new epoch. */
  private step<T>(run: (epoch: number) => Promise<T>): Promise<T> {
    return this.enqueueLifecycle(() => {
      this.epoch += 1;
      return run(this.epoch);
    });
  }

  private enqueueLifecycle<T>(run: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(run);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  private start(
    cmd: 'backend_login' | 'backend_login_token' | 'backend_restore' | 'backend_reauthenticate',
    args: Record<string, unknown>
  ) {
    return this.step(async (epoch) => {
      this.setState('starting');
      let answer: SessionAnswer;
      try {
        if (!this.support) await this.probe();
        answer = await this.deps.invoke<SessionAnswer>(cmd, args);
      } catch (err) {
        const error =
          cmd === 'backend_restore'
            ? asNativeError(err)
            : asPrivateNativeError(err, 'Could not log in');
        if (this.epoch === epoch) {
          if (cmd === 'backend_reauthenticate') this.setState('reauth_required');
          else this.setState(this.current ? 'error' : 'signed_out');
          this.emit({ type: 'error', error: classifyBackendError(error) });
        }
        throw error;
      }
      this.current = {
        userId: answer.userId,
        deviceId: answer.deviceId,
        homeserver: answer.homeserver,
        session: typeof answer.session === 'number' ? answer.session : undefined,
      };
      if (cmd !== 'backend_restore') this.reconnected = false;
      this.startLoop(epoch);
      return this.identity() as SessionIdentity;
    });
  }

  private startLoop(epoch: number) {
    this.loopEpoch = epoch;
    this.setState('syncing');
    const active = () =>
      this.epoch === epoch && this.loopEpoch === epoch && this.state === 'syncing';
    let ended: BackendError | undefined;
    let stopped = false;
    let softLogout = false;
    runBackendSyncLoop({
      wait: async () => {
        try {
          const delta = await this.deps.invoke<BackendSyncDelta>(
            'backend_wait_sync',
            this.bound({})
          );
          if (delta.stopped) stopped = true;
          if (delta.softLogout) softLogout = true;
          if (delta.stopped && (delta.failure || delta.error)) {
            ended = classifyBackendError(delta.failure ?? delta.error);
          }
          return delta;
        } catch (err) {
          ended = classifyBackendError(err);
          throw err;
        }
      },
      onDelta: (delta) => this.onDelta(delta),
      isActive: active,
    }).then(() => {
      if (this.epoch !== epoch || this.loopEpoch !== epoch) return;
      this.loopEpoch = undefined;
      if (this.state !== 'syncing') return;
      if (ended && ended.code !== 'stale_session') this.onLoopFailure(ended, softLogout);
      else if (stopped || ended) {
        this.setState('stopped');
        this.emit({ type: 'stopped', reason: ended?.message });
      }
    });
  }

  private onDelta(delta: BackendSyncDelta) {
    if (delta.failure || delta.error) {
      // A failed sync the backend recovers from by itself (it backs off and retries).
      this.emit({
        type: 'error',
        error: { ...classifyBackendError(delta.failure ?? delta.error), retryable: true },
      });
      return;
    }
    // Syncing again: a later loss of the sidecar may be restored once more.
    this.reconnected = false;
    if (delta.gap) {
      this.emit({ type: 'sync_gap' });
      return;
    }
    if (delta.toDevice?.length) this.emit({ type: 'to_device', messages: delta.toDevice });
    if (delta.rtcEvents?.length) this.emit({ type: 'rtc', events: delta.rtcEvents });
    if (delta.presence?.length) this.emit({ type: 'presence', users: delta.presence });
    if (delta.verification?.length) {
      this.emit({ type: 'verification', flows: delta.verification });
      // A verification delta is not a sync response: it has no rooms to refresh.
      if (!delta.nextBatch) return;
    }
    if (delta.roomKeys) {
      // Not a sync response: the backend saw new room keys (late keys, backup, other device).
      this.emit({ type: 'room_keys', roomIds: delta.roomKeys });
      return;
    }
    this.emit({
      type: 'sync',
      nextBatch: delta.nextBatch,
      roomIds: (delta.rooms ?? []).map((room) => room.roomId),
      activityRoomIds: (delta.rooms ?? []).filter((room) => room.newEvents > 0).map((room) => room.roomId),
      ...(delta.accountData?.length ? { accountData: delta.accountData } : {}),
      ...(delta.invitedRoomIds?.length ? { invitedRoomIds: delta.invitedRoomIds } : {}),
      ...(delta.leftRoomIds?.length ? { leftRoomIds: delta.leftRoomIds } : {}),
      ...(delta.ephemeral?.length ? { ephemeral: delta.ephemeral } : {}),
    });
  }

  /** The wait failed under a running session: restore once if the sidecar was replaced, else report. */
  private onLoopFailure(error: BackendError, softLogout = false) {
    const identity = this.current;
    const sidecarLost = error.code === 'not_started' || error.code === 'network';
    if (identity && sidecarLost && !this.reconnected) {
      this.reconnected = true;
      this.emit({ type: 'error', error: { ...error, retryable: true } });
      this.restore(identity.homeserver, identity.userId).catch(() => undefined);
      return;
    }
    if (error.code === 'auth_failed' && softLogout && identity) {
      this.setState('reauth_required');
      this.emit({ type: 'error', error });
      this.emit({ type: 'stopped', reason: 'soft_logout' });
      return;
    }
    this.setState(error.code === 'auth_failed' ? 'signed_out' : 'error');
    if (error.code === 'auth_failed') {
      this.current = undefined;
      this.emit({ type: 'stopped', reason: error.message });
    }
    this.emit({ type: 'error', error });
  }

  private setState(state: BackendSessionState) {
    if (this.state === state) return;
    this.state = state;
    this.emit({ type: 'state', state });
  }

  private emit(event: MatrixBackendEvent) {
    this.listeners.forEach((listener) => {
      try {
        listener(event);
      } catch {
        // One failing listener must not keep the others from the event.
      }
    });
  }
}
