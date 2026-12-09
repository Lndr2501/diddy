// The Rust backend (matrix-rust-sdk) for the Electron shell: a client for the `diddy-backend` sidecar
// (rust-core/, docs/rust-backend.md). The page calls the same `backend_*` commands as on the Tauri
// shell; main.cjs hands them to `invoke` here, which forwards them to the sidecar as
// newline-delimited JSON over stdin and matches the answers on stdout by request id.
//
// - Lazy: the sidecar starts on the first backend_* call, so a normal start costs no extra process.
//   Calls that arrive while it starts share one spawn.
// - Answers come back in completion order: a pending `backend_wait_sync` (up to 60 s in the sidecar)
//   never holds up the other commands.
// - A crash rejects every pending call and resets the state; the next call starts a new sidecar.
// - Arguments are never logged (`backend_login` carries the password): only command names, exit
//   codes and the sidecar's own stderr lines, which never contain secrets.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');

/**
 * The commands the sidecar serves (`COMMANDS` in rust-core/src/protocol.rs). The ten stage-1 ones
 * have the same names and arguments as the Tauri commands; the others exist only in the sidecar.
 */
const BACKEND_COMMANDS = Object.freeze([
  'backend_info',
  'backend_login_flows',
  'backend_login_token',
  'backend_encryption_state',
  'backend_recover',
  'backend_enable_recovery',
  'backend_bootstrap_cross_signing',
  'backend_room_history',
  'backend_invites',
  'backend_media_download',
  'backend_media_read',
  'backend_media_close',
  'backend_media_upload_begin',
  'backend_media_upload_append',
  'backend_media_upload_finish',
  'backend_send_event',
  'backend_room_state',
  'backend_send_state',
  'backend_redact',
  'backend_send_to_device',
  'backend_openid_token',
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
  'backend_get_account_data',
  'backend_set_account_data',
  'backend_push_rules',
  'backend_set_room_notification_mode',
  'backend_create_room',
  'backend_invite',
  'backend_send_receipt',
  'backend_set_typing',
  'backend_room_members',
  'backend_devices',
  'backend_rename_device',
  'backend_delete_devices',
  'backend_room_thread',
  'backend_reauthenticate',
  'backend_search_messages',
  'backend_public_rooms',
  'backend_search_users',
  'backend_get_profile',
  'backend_set_profile',
  'backend_kick',
  'backend_ban',
  'backend_unban',
  'backend_set_push_rule_actions',
  'backend_put_push_rule',
  'backend_delete_push_rule',
  'backend_threepids',
  'backend_pushers',
  'backend_set_pusher',
  'backend_account_data_types',
  'backend_set_presence',
  'backend_get_presence',
  'backend_verification_request',
  'backend_verification_accept',
  'backend_verification_start_sas',
  'backend_verification_confirm_sas',
  'backend_verification_cancel',
  'backend_export_room_keys',
  'backend_import_room_keys',
  'backend_clear_cache',
  'backend_access_token',
  'backend_space_hierarchy',
  'backend_notifications',
  'backend_timestamp_to_event',
  'backend_room_event',
  'backend_delayed_events_list',
  'backend_send_delayed_event',
  'backend_update_delayed_event',
  'backend_room_aliases',
  'backend_set_room_alias',
  'backend_delete_room_alias',
  'backend_get_room_visibility',
  'backend_set_room_visibility',
  'backend_upgrade_room',
]);
// Keep structured sidecar errors intact when main forwards them across Electron IPC.
class SidecarCommandError extends Error {
  constructor(details) {
    super(details.message);
    this.details = details;
  }
}

const COMMAND_SET = new Set(BACKEND_COMMANDS);

/** The sidecar's UTF-8 byte limit for one request line (rust-core/src/protocol.rs, `Limits`). */
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
/** Maximum queued bytes waiting for stdin drain while the sidecar applies backpressure. */
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const MAX_LOG_LINE = 600;

const backendBinaryName = (platform = process.platform) => (platform === 'win32' ? 'diddy-backend.exe' : 'diddy-backend');

/**
 * Splits a byte stream into lines. A line longer than `maxChars` is dropped while it streams in
 * (never buffered whole); `onOverflow` gets its first characters, so the caller can still tell
 * which request it answered.
 */
const lineSplitter = ({ maxChars, onLine, onOverflow = () => undefined }) => {
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  let discarding = false;
  const take = (text) => {
    let start = 0;
    for (;;) {
      const newline = text.indexOf('\n', start);
      const piece = newline === -1 ? text.slice(start) : text.slice(start, newline);
      if (!discarding) {
        if (buffered.length + piece.length > maxChars) {
          discarding = true;
          onOverflow((buffered + piece.slice(0, 64)).slice(0, 64));
          buffered = '';
        } else {
          buffered += piece;
        }
      }
      if (newline === -1) return;
      start = newline + 1;
      if (discarding) {
        discarding = false;
      } else {
        const line = buffered.endsWith('\r') ? buffered.slice(0, -1) : buffered;
        buffered = '';
        onLine(line);
      }
    }
  };
  return {
    push: (chunk) => take(typeof chunk === 'string' ? chunk : decoder.write(chunk)),
    end: () => {
      take(decoder.end());
      if (buffered && !discarding) onLine(buffered);
      buffered = '';
      discarding = false;
    },
  };
};

/**
 * @param {object} options
 * @param {string | (() => string | undefined)} options.binary path of `diddy-backend` (resolved per spawn)
 * @param {string | (() => string)} options.dataDir the sidecar's `--data-dir` (stores in `<dir>/backend/`)
 * @param {string} [options.appVersion] passed as `--app-version` (user agent)
 */
const createRustBackend = ({
  binary,
  dataDir,
  appVersion,
  spawnProcess = childProcess.spawn,
  exists = fs.existsSync,
  log = () => undefined,
  readyTimeoutMs = 15000,
  // Login/restore wait for the lifecycle lock and the homeserver; 60 s is generous for those.
  requestTimeoutMs = 60000,
  // The sidecar answers `backend_wait_sync` after at most 60 s (`{ idle: true }`).
  waitTimeoutMs = 90000,
  // Exceeds rust-core's 3 s shutdown_grace + 1 s writer flush so Windows TerminateProcess never
  // interrupts a normal shutdown mid-flush.
  killGraceMs = 4500,
  maxRequestBytes = MAX_REQUEST_BYTES,
  maxQueuedBytes = MAX_QUEUED_BYTES,
  maxResponseChars = 32 * 1024 * 1024,
} = {}) => {
  const resolveOption = (value) => (typeof value === 'function' ? value() : value);
  /** request id -> { resolve, reject, timer, cmd } */
  const pending = new Map();
  let nextId = 1;
  /** { child, ready: Promise<entry> } of the running (or starting) sidecar */
  let current = null;
  let closed = false;
  let stopPromise = null;

  const settle = (id, error, value) => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(error);
    else call.resolve(value);
  };

  const rejectAll = (message) => {
    [...pending.keys()].forEach((id) => settle(id, new Error(message)));
  };

  const handleAnswer = (line) => {
    if (!line.trim()) return;
    let answer;
    try {
      answer = JSON.parse(line);
    } catch {
      log('rust backend: unreadable answer line ignored');
      return;
    }
    if (!answer || typeof answer !== 'object') return;
    if (answer.id === null || answer.id === undefined) {
      // A request the sidecar could not attribute; ours are always well-formed, so this is a bug.
      log(`rust backend: request rejected without id: ${String(answer.error ?? '').slice(0, MAX_LOG_LINE)}`);
      return;
    }
    if (!pending.has(answer.id)) return; // timed out already
    if (answer.ok === true) settle(answer.id, null, answer.value ?? null);
    else if (typeof answer.error?.code === 'string' && typeof answer.error.message === 'string') {
      const { code, message, retryable, status, errcode } = answer.error;
      settle(answer.id, new SidecarCommandError({ code, message, retryable, status, errcode }));
    } else {
      settle(answer.id, new Error(typeof answer.error === 'string' ? answer.error : 'Rust backend error'));
    }
  };

  const handleOversizedAnswer = (prefix) => {
    // `{"id":<n>,...` — rust-core writes the id first in every answer (value and error alike).
    const match = /^\s*\{\s*"id"\s*:\s*(\d+)/.exec(prefix);
    log('rust backend: answer too large, dropped');
    if (match) settle(Number(match[1]), new Error('Rust backend answer too large'));
  };

  const clearWriteQueue = (entry) => {
    if (!entry) return;
    entry.writeQueue.length = 0;
    entry.queuedBytes = 0;
    entry.draining = false;
  };

  const writePayload = (entry, item) => {
    let ok;
    try {
      ok = entry.child.stdin.write(item.payload, (error) => {
        if (error) settle(item.id, new Error('Rust backend is not reachable'));
      });
    } catch {
      settle(item.id, new Error('Rust backend is not reachable'));
      return true;
    }
    if (ok === false) {
      entry.draining = true;
      entry.child.stdin.once('drain', () => {
        if (current !== entry) return;
        entry.draining = false;
        flushWrites(entry);
      });
      return false;
    }
    return true;
  };

  const flushWrites = (entry) => {
    while (current === entry && !entry.draining && entry.writeQueue.length > 0) {
      const item = entry.writeQueue.shift();
      entry.queuedBytes -= item.bytes;
      // Drop requests that already timed out or were cancelled while waiting for backpressure.
      if (!pending.has(item.id)) continue;
      if (!writePayload(entry, item)) return;
    }
  };

  const spawnSidecar = () => {
    const entry = { child: null, ready: null, isReady: false, writeQueue: [], queuedBytes: 0, draining: false };
    entry.ready = new Promise((resolve, reject) => {
      const path = resolveOption(binary);
      if (!path || !exists(path)) {
        reject(new Error('Rust backend helper is not installed'));
        return;
      }
      const args = ['--data-dir', resolveOption(dataDir)];
      if (appVersion) args.push('--app-version', String(appVersion));
      let child;
      try {
        child = spawnProcess(path, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        reject(new Error(`Rust backend could not start: ${error.message}`));
        return;
      }
      entry.child = child;
      let gone = false;
      const readyTimer = setTimeout(() => {
        log('rust backend: no READY in time, stopping it');
        reject(new Error('Rust backend did not start in time'));
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, readyTimeoutMs);
      readyTimer.unref?.();

      const stderr = lineSplitter({
        maxChars: 64 * 1024,
        onLine: (line) => {
          if (!entry.isReady && line === 'READY') {
            entry.isReady = true;
            clearTimeout(readyTimer);
            log(`rust backend: ready (pid ${child.pid ?? '?'})`);
            resolve(entry);
            return;
          }
          if (line.trim()) log(`rust backend: ${line.slice(0, MAX_LOG_LINE)}`);
        },
      });
      const stdout = lineSplitter({ maxChars: maxResponseChars, onLine: handleAnswer, onOverflow: handleOversizedAnswer });
      child.stderr?.on('data', (chunk) => stderr.push(chunk));
      child.stdout?.on('data', (chunk) => stdout.push(chunk));
      child.stdout?.on('end', () => stdout.end());
      // EPIPE after a crash; the 'exit' handler does the cleanup.
      child.stdin?.on('error', () => undefined);

      const onGone = (reason) => {
        if (gone) return;
        gone = true;
        clearTimeout(readyTimer);
        log(`rust backend: ${reason}`);
        if (!entry.isReady) reject(new Error(`Rust backend could not start (${reason})`));
        clearWriteQueue(entry);
        if (current === entry) {
          current = null;
          rejectAll(`Rust backend stopped (${reason})`);
        }
      };
      child.on('error', (error) => onGone(`failed: ${error.message}`));
      child.on('exit', (code, signal) => onGone(`exited (code ${code ?? 'none'}, signal ${signal ?? 'none'})`));
    });
    entry.ready.catch(() => {
      if (current === entry) current = null;
    });
    return entry;
  };

  const ensureStarted = async () => {
    if (stopPromise) await stopPromise;
    if (closed) return Promise.reject(new Error('Rust backend is shut down'));
    if (!current) current = spawnSidecar();
    return current.ready;
  };

  /** Runs one backend command; resolves with its value or rejects with the backend's message. */
  const invoke = async (cmd, args) => {
    if (!COMMAND_SET.has(cmd)) throw new Error(`unknown command: ${cmd}`);
    const entry = await ensureStarted();
    if (entry !== current) throw new Error('Rust backend stopped');
    const id = nextId;
    nextId += 1;
    let line;
    try {
      line = JSON.stringify({ id, cmd, args: args && typeof args === 'object' ? args : {} });
    } catch {
      throw new Error(`invalid args for command ${cmd}`);
    }
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > maxRequestBytes) throw new Error(`arguments of ${cmd} too large`);
    const payload = `${line}\n`;
    const payloadBytes = lineBytes + 1;
    const mustQueue = entry.draining || entry.writeQueue.length > 0;
    if (mustQueue && entry.queuedBytes + payloadBytes > maxQueuedBytes) {
      throw new Error('Rust backend write queue is full');
    }
    return new Promise((resolve, reject) => {
      const timeoutMs = cmd === 'backend_wait_sync' ? waitTimeoutMs : requestTimeoutMs;
      const timer = setTimeout(() => {
        log(`rust backend: ${cmd} timed out after ${timeoutMs} ms`);
        settle(id, new Error(`Rust backend did not answer ${cmd} in time`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, cmd });
      const item = { id, payload, bytes: payloadBytes };
      if (mustQueue) {
        entry.writeQueue.push(item);
        entry.queuedBytes += payloadBytes;
      } else {
        writePayload(entry, item);
      }
    });
  };

  /**
   * Stops the current sidecar: closes its stdin (it stops the session and exits by itself),
   * then SIGTERM after `killGraceMs`, SIGKILL after twice that. Pending calls reject. Resolves when
   * the process is gone (or when the SIGKILL was sent).
   */
  const stop = () => {
    if (stopPromise) return stopPromise;
    const entry = current;
    current = null;
    clearWriteQueue(entry);
    rejectAll('Rust backend is shut down');
    const child = entry?.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    stopPromise = new Promise((resolve) => {
      const timers = [];
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        timers.forEach(clearTimeout);
        child.removeListener('exit', done);
        child.removeListener('error', done);
        resolve();
      };
      child.once('exit', done);
      // Async spawn failures emit 'error' without ever firing 'exit'.
      child.once('error', done);
      try {
        child.stdin?.end();
      } catch {
        // already closed
      }
      const kill = (signal, after) => {
        const timer = setTimeout(() => {
          try {
            child.kill(signal);
          } catch {
            // already gone
          }
          if (signal === 'SIGKILL') done();
        }, after);
        timer.unref?.();
        timers.push(timer);
      };
      kill('SIGTERM', killGraceMs);
      kill('SIGKILL', killGraceMs * 2);
    }).finally(() => {
      stopPromise = null;
    });
    return stopPromise;
  };

  const close = () => {
    closed = true;
    return stop();
  };

  return {
    invoke,
    close,
    stop,
    /** True while a sidecar process is running or starting. */
    running: () => current !== null || stopPromise !== null,
  };
};

module.exports = { BACKEND_COMMANDS, SidecarCommandError, backendBinaryName, createRustBackend, lineSplitter };
