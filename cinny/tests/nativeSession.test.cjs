/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The native desktop session (issue #295, src/client/nativeSession.ts) against a fake sidecar:
// capabilities only from what the backend announces, serialized lifecycle, late answers after a
// session switch never reach the caller, a missing or crashed sidecar, and one automatic restore.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const srcDir = path.join(__dirname, '../src/client');
const cache = new Map();
const load = (name) => {
  if (cache.has(name)) return cache.get(name);
  const filename = path.join(srcDir, `${name}.ts`);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(name, exports);
  const requireLocal = (id) => load(path.basename(id));
  vm.runInNewContext(
    compiled,
    { exports, require: requireLocal, URL, Promise, Set, Map },
    { filename }
  );
  return exports;
};
const { NativeSession, STAGE1_COMMANDS, NATIVE_RENDERER_COMMANDS } = load('nativeSession');

// Objects from the vm realm have other prototypes; compare their JSON shape.
const plain = (value) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** A scripted sidecar: handlers per command; `wait_sync` calls park until released. */
const fakeSidecar = (handlers = {}) => {
  const calls = [];
  const waits = [];
  let session = 0;
  const invoke = async (cmd, args = {}) => {
    calls.push({ cmd, args });
    if (handlers[cmd]) return handlers[cmd](args, { calls, session: () => session });
    switch (cmd) {
      case 'backend_info':
        return {
          kind: 'rust',
          protocol: 2,
          commands: [...STAGE1_COMMANDS, 'backend_info'],
          session,
          active: false,
        };
      case 'backend_login':
      case 'backend_restore':
        session += 1;
        return { userId: '@a:hs', deviceId: 'DEV', homeserver: 'https://hs', session };
      case 'backend_logout':
        session += 1;
        return null;
      case 'backend_wait_sync': {
        const wait = deferred();
        waits.push(wait);
        return wait.promise;
      }
      default:
        return { cmd, args };
    }
  };
  return { invoke, calls, waits };
};

const sessionWith = (sidecar, canInvoke = () => true) =>
  new NativeSession({ invoke: sidecar.invoke, canInvoke });

test('capabilities come from the commands the backend announces', async () => {
  const sidecar = fakeSidecar({
    backend_info: () => ({
      kind: 'rust',
      protocol: 2,
      commands: [...new Set([...STAGE1_COMMANDS, ...NATIVE_RENDERER_COMMANDS, 'backend_info', 'backend_media_download'])],
      session: 0,
      active: false,
    }),
  });
  const session = sessionWith(sidecar);
  const support = await session.probe();
  assert.equal(support.available, true);
  assert.equal(support.protocol, 2);
  assert.equal(support.capabilities.messages, true);
  // Only half of the media commands: media is not reported as native.
  assert.equal(support.capabilities.media, false);
  assert.equal(support.capabilities.calls, false);
});

test('the stage-1 Tauri bridge does not qualify for the renderer opt-in', async () => {
  const sidecar = fakeSidecar({
    backend_info: () => {
      throw new Error('Command backend_info not found');
    },
    backend_whoami: () => {
      throw new Error('backend not started');
    },
  });
  const support = await sessionWith(sidecar).probe();
  assert.equal(support.available, false);
  assert.equal(support.protocol, 1);
  assert.deepEqual([...support.commands].sort(), [...STAGE1_COMMANDS].sort());
});

test('an advertised command list must include room history to offer the renderer', async () => {
  const support = await sessionWith(fakeSidecar({
    backend_info: () => ({
      protocol: 2,
      commands: NATIVE_RENDERER_COMMANDS.filter((cmd) => cmd !== 'backend_room_history'),
    }),
  })).probe();
  assert.equal(support.available, false);
});

test('no bridge, or a bridge without the helper, is unavailable with the reason', async () => {
  const none = await sessionWith(fakeSidecar(), () => false).probe();
  assert.deepEqual([none.available, none.reason], [false, 'not_installed']);
  const missing = await sessionWith(
    fakeSidecar({
      backend_info: () => {
        throw new Error('Rust backend helper is not installed');
      },
    })
  ).probe();
  assert.deepEqual([missing.available, missing.reason], [false, 'not_installed']);
  const outside = await sessionWith(
    fakeSidecar({
      backend_info: () => {
        throw new Error('Rust backend is only available in the main window');
      },
    })
  ).probe();
  assert.deepEqual([outside.available, outside.reason], [false, 'main_window_only']);
});

test('data calls carry the session number and a command the backend lacks is refused locally', async () => {
  const sidecar = fakeSidecar();
  const session = sessionWith(sidecar);
  await session.login('https://hs', 'a', 'pw', 'Diddy');
  const answer = await session.call('backend_rooms');
  assert.deepEqual(plain(answer.args), { session: 1 });
  await assert.rejects(session.call('backend_media_download', {}), { code: 'not_installed' });
  assert.equal(
    sidecar.calls.some((c) => c.cmd === 'backend_media_download'),
    false
  );
});

test('an answer that arrives after a session switch never reaches the caller', async () => {
  const slow = deferred();
  const sidecar = fakeSidecar({ backend_room_messages: () => slow.promise });
  const session = sessionWith(sidecar);
  await session.login('https://hs', 'a', 'pw', 'Diddy');
  const late = session.call('backend_room_messages', { roomId: '!old:hs' });
  await session.restore('https://hs', '@b:hs');
  slow.resolve([{ eventId: '$from-a' }]);
  await assert.rejects(late, { code: 'stale_session' });
  // A failure that comes back late is stale as well, not a backend error.
  const failing = deferred();
  sidecar.calls.length = 0;
  const lateFailure = (async () => {
    const s = sessionWith(fakeSidecar({ backend_rooms: () => failing.promise }));
    await s.login('https://hs', 'a', 'pw', 'Diddy');
    const call = s.call('backend_rooms');
    await s.logout();
    failing.reject(new Error('network error'));
    return call;
  })();
  await assert.rejects(lateFailure, { code: 'stale_session' });
});

test('lifecycle steps run one after another', async () => {
  const order = [];
  const firstLogin = deferred();
  let n = 0;
  const sidecar = fakeSidecar({
    backend_login: async () => {
      n += 1;
      const mine = n;
      order.push(`login${mine}:start`);
      if (mine === 1) await firstLogin.promise;
      order.push(`login${mine}:end`);
      return { userId: `@u${mine}:hs`, deviceId: 'D', homeserver: 'https://hs', session: mine };
    },
    backend_logout: async () => {
      order.push('logout');
      return null;
    },
  });
  const session = sessionWith(sidecar);
  const a = session.login('https://hs', 'u1', 'pw', 'D');
  const b = session.logout();
  const c = session.login('https://hs', 'u2', 'pw', 'D');
  await tick();
  assert.deepEqual(order, ['login1:start']);
  firstLogin.resolve();
  await Promise.all([a, b, c]);
  assert.deepEqual(order, ['login1:start', 'login1:end', 'logout', 'login2:start', 'login2:end']);
  assert.equal(session.identity().userId, '@u2:hs');
});

test('sync deltas become events, idle answers are skipped, stopped ends the session', async () => {
  const sidecar = fakeSidecar();
  const session = sessionWith(sidecar);
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.login('https://hs', 'a', 'pw', 'Diddy');
  assert.equal(session.getState(), 'syncing');
  assert.deepEqual(plain(sidecar.calls.find((c) => c.cmd === 'backend_wait_sync').args), {
    session: 1,
  });
  sidecar.waits.shift().resolve({ idle: true });
  await tick();
  sidecar.waits
    .shift()
    .resolve({
      nextBatch: 's2',
      rooms: [
        { roomId: '!r:hs', newEvents: 2, limited: false },
        { roomId: '!typing:hs', newEvents: 0, limited: false },
      ],
      accountData: ['m.direct'],
      ephemeral: [{ roomId: '!typing:hs', typingUserIds: ['@a:hs'] }],
    });
  await tick();
  sidecar.waits.shift().resolve({ error: 'http 502' });
  await tick();
  sidecar.waits.shift().resolve({ stopped: true });
  await tick();
  await tick();
  const kinds = events.map((e) => e.type);
  assert.deepEqual(plain(events.find((e) => e.type === 'sync')), {
    type: 'sync',
    nextBatch: 's2',
    roomIds: ['!r:hs', '!typing:hs'],
    activityRoomIds: ['!r:hs'],
    accountData: ['m.direct'],
    ephemeral: [{ roomId: '!typing:hs', typingUserIds: ['@a:hs'] }],
  });
  assert.equal(events.find((e) => e.type === 'error').error.retryable, true);
  assert.equal(kinds[kinds.length - 1], 'stopped');
  assert.equal(session.getState(), 'stopped');
});

test('verification and presence deltas become their own events; a verification delta is no sync', async () => {
  const sidecar = fakeSidecar();
  const session = sessionWith(sidecar);
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.login('https://hs', 'a', 'pw', 'Diddy');
  const flow = { flowId: 'f1', userId: '@a:hs', isSelf: true, initiatedByMe: false, phase: 'requested' };
  sidecar.waits.shift().resolve({ verification: [flow] });
  await tick();
  const presence = { userId: '@b:hs', presence: 'online', statusMsg: null, lastActiveAgo: 5, currentlyActive: true };
  sidecar.waits.shift().resolve({ nextBatch: 's3', rooms: [], presence: [presence] });
  await tick();
  assert.deepEqual(plain(events.find((e) => e.type === 'verification')), { type: 'verification', flows: [flow] });
  assert.deepEqual(plain(events.find((e) => e.type === 'presence')), { type: 'presence', users: [presence] });
  // only the delta with a nextBatch is a sync: the verification one has no rooms to refresh
  assert.equal(events.filter((e) => e.type === 'sync').length, 1);
});

test('the verification capability needs all five commands', () => {
  const { capabilitiesOf, CAPABILITY_COMMANDS } = load('nativeSession');
  const all = new Set(CAPABILITY_COMMANDS.verification);
  assert.equal(all.size, 5);
  assert.equal(capabilitiesOf(all).verification, true);
  all.delete('backend_verification_cancel');
  assert.equal(capabilitiesOf(all).verification, false);
});

test('a crashed sidecar restores the session once, then reports the error', async () => {
  let restores = 0;
  const sidecar = fakeSidecar({
    backend_restore: (args) => {
      restores += 1;
      if (restores > 1) throw new Error('Rust backend could not start: spawn EACCES');
      return { userId: args.user, deviceId: 'DEV', homeserver: args.homeserver, session: 7 };
    },
  });
  const session = sessionWith(sidecar);
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.login('https://hs', 'a', 'pw', 'Diddy');
  // The sidecar dies: the parked wait fails.
  sidecar.waits.shift().reject(new Error('Rust backend stopped (exit code 101)'));
  await tick();
  await tick();
  await tick();
  assert.equal(restores, 1);
  assert.equal(session.getState(), 'syncing');
  assert.deepEqual(plain(sidecar.calls.filter((c) => c.cmd === 'backend_wait_sync').pop().args), {
    session: 7,
  });
  // It dies again before any sync came through: no second automatic restore.
  sidecar.waits.shift().reject(new Error('Rust backend stopped (exit code 101)'));
  await tick();
  await tick();
  assert.equal(restores, 1);
  assert.equal(session.getState(), 'error');
  assert.equal(events[events.length - 1].error.code, 'network');
});

test('a dead token signs the session out instead of retrying', async () => {
  const sidecar = fakeSidecar();
  const session = sessionWith(sidecar);
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.login('https://hs', 'a', 'pw', 'Diddy');
  sidecar.waits.shift().resolve({ stopped: true, error: 'M_UNKNOWN_TOKEN: Invalid access token' });
  await tick();
  await tick();
  assert.equal(session.getState(), 'signed_out');
  assert.equal(session.identity(), undefined);
  assert.ok(events.some((e) => e.type === 'error' && e.error.code === 'auth_failed'));
  assert.equal(sidecar.calls.filter((c) => c.cmd === 'backend_restore').length, 0);
});

test('a failed login keeps no session and reports the classified error', async () => {
  const sidecar = fakeSidecar({
    backend_login: () => {
      throw new Error('login: M_FORBIDDEN: Invalid username or password');
    },
  });
  const session = sessionWith(sidecar);
  await assert.rejects(session.login('https://hs', 'a', 'bad', 'D'), { code: 'auth_failed' });
  assert.equal(session.getState(), 'signed_out');
  assert.equal(session.identity(), undefined);
});

test('suspend stops listening and resume starts one new wait for the same session', async () => {
  const sidecar = fakeSidecar();
  const session = sessionWith(sidecar);
  await session.login('https://hs', 'a', 'pw', 'Diddy');
  await session.suspend();
  assert.equal(session.getState(), 'stopped');
  sidecar.waits.shift().resolve({ rooms: [] });
  await tick();
  // The parked wait answered, but the suspended loop does not ask again.
  assert.equal(sidecar.calls.filter((c) => c.cmd === 'backend_wait_sync').length, 1);
  await session.resume();
  await tick();
  assert.equal(session.getState(), 'syncing');
  assert.equal(sidecar.calls.filter((c) => c.cmd === 'backend_wait_sync').length, 2);
});

test('a stage-1 backend gets no session argument', async () => {
  const sidecar = fakeSidecar({
    backend_info: () => {
      throw new Error('Command backend_info not found');
    },
    backend_login: () => ({ userId: '@a:hs', deviceId: 'D', homeserver: 'https://hs' }),
  });
  const session = sessionWith(sidecar);
  await session.login('https://hs', 'a', 'pw', 'D');
  const answer = await session.call('backend_rooms', { x: 1 });
  assert.deepEqual(plain(answer.args), { x: 1 });
});

test('#296: token login, local logout, recovery calls and soft logout', async () => {
  const sidecar = fakeSidecar({
    backend_info: () => ({
      kind: 'rust',
      protocol: 2,
      commands: [
        ...STAGE1_COMMANDS,
        'backend_info',
        'backend_login_flows',
        'backend_login_token',
        'backend_encryption_state',
        'backend_recover',
        'backend_enable_recovery',
        'backend_bootstrap_cross_signing',
        'backend_reauthenticate',
      ],
      session: 0,
      active: false,
    }),
    backend_login_token: () => ({
      userId: '@a:hs',
      deviceId: 'SSO',
      homeserver: 'https://hs',
      session: 3,
    }),
    backend_enable_recovery: () => ({ recoveryKey: 'EsT0 key' }),
    backend_reauthenticate: ({ homeserver, user }) => ({
      userId: user, deviceId: 'SSO', homeserver, session: 4,
    }),
  });
  const session = sessionWith(sidecar);
  const support = await session.probe();
  assert.equal(support.capabilities.sso, true);
  assert.equal(support.capabilities.recovery, true);
  const events = [];
  session.subscribe((event) => events.push(event));
  const identity = await session.loginWithToken('https://hs', 'tok', 'Diddy');
  assert.equal(identity.deviceId, 'SSO');
  await session.recover('EsT0 key');
  assert.ok(events.some((event) => event.type === 'recovery_unlocked'));
  assert.deepEqual(plain(sidecar.calls.find((c) => c.cmd === 'backend_recover').args), {
    key: 'EsT0 key',
    session: 3,
  });
  assert.equal(await session.enableRecovery(), 'EsT0 key');
  // A soft logout leaves the saved device available for re-authentication.
  sidecar.waits
    .shift()
    .resolve({ stopped: true, error: 'M_UNKNOWN_TOKEN: soft', softLogout: true });
  await tick();
  await tick();
  assert.equal(session.getState(), 'reauth_required');
  assert.deepEqual(plain(session.identity()), plain(identity));
  assert.equal(events[events.length - 1].reason, 'soft_logout');
  const reauthenticated = await session.reauthenticate(identity.homeserver, identity.userId, {
    password: 'fixture-password',
  });
  assert.deepEqual(plain(reauthenticated), plain(identity));
  assert.equal(session.getState(), 'syncing');
  assert.deepEqual(plain(sidecar.calls.find((c) => c.cmd === 'backend_reauthenticate').args), {
    homeserver: 'https://hs',
    user: '@a:hs',
    password: 'fixture-password',
  });
  await session.logout(true);
  assert.deepEqual(plain(sidecar.calls.filter((c) => c.cmd === 'backend_logout').pop().args), {
    localOnly: true,
    session: 4,
  });
});

test('an unconfirmed logout keeps the same session and lets sync continue until local removal', async () => {
  const failure = {
    code: 'logout_unconfirmed',
    message: 'The homeserver could not confirm logout',
    retryable: true,
    status: 503,
  };
  const logoutAnswer = deferred();
  const sidecar = fakeSidecar({
    backend_logout: ({ localOnly }) => (localOnly ? null : logoutAnswer.promise),
  });
  const session = sessionWith(sidecar);
  const events = [];
  session.subscribe((event) => events.push(event));
  const identity = await session.login('https://hs', 'a', 'fixture-password', 'Diddy');

  const pending = session.logout();
  assert.equal(session.getState(), 'syncing');
  sidecar.waits.shift().resolve({ nextBatch: 'during-logout' });
  await tick();
  const rejected = assert.rejects(pending, (error) =>
    error.code === failure.code && error.retryable && error.status === failure.status
  );
  logoutAnswer.reject(failure);
  await rejected;
  assert.ok(events.some((event) => event.type === 'sync' && event.nextBatch === 'during-logout'));
  assert.equal(session.getState(), 'syncing');
  assert.deepEqual(plain(session.identity()), plain(identity));

  await session.logout(true);
  assert.equal(session.getState(), 'signed_out');
  assert.equal(session.identity(), undefined);
});

test('sync signals a gap and stops on a structured 401 without errcode', async () => {
  const sidecar = fakeSidecar();
  const session = sessionWith(sidecar);
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.restore('https://hs', '@a:hs');
  sidecar.waits.shift().resolve({ gap: true });
  await tick();
  assert.ok(events.some(({ type }) => type === 'sync_gap'));
  assert.equal(sidecar.waits.length, 1, 'keeps waiting after signaling the gap');
  const failure = {
    code: 'auth_failed', message: 'The homeserver ended this session', retryable: false, status: 401,
  };
  sidecar.waits.shift().resolve({ stopped: true, failure });
  await tick();
  assert.equal(session.getState(), 'signed_out');
  assert.deepEqual(plain(events.find(({ type }) => type === 'error').error), failure);
  assert.equal(sidecar.waits.length, 0);
});

test('cross-signing passes the UIA password and session while IPC is bound to the session generation', async () => {
  const sidecar = fakeSidecar({
    backend_info: () => ({
      kind: 'rust',
      protocol: 3,
      commands: [...STAGE1_COMMANDS, 'backend_bootstrap_cross_signing'],
    }),
    backend_bootstrap_cross_signing: ({ auth }) => auth
      ? { bootstrapped: true }
      : { uia: { session: 'uia-session', flows: [{ stages: ['m.login.password'] }] } },
  });
  const session = sessionWith(sidecar);
  await session.restore('https://hs', '@a:hs');
  const first = await session.bootstrapCrossSigning();
  const result = await session.bootstrapCrossSigning({ password: 'fixture-password', session: first.uia.session });
  assert.deepEqual(plain(result), { bootstrapped: true });
  const calls = sidecar.calls.filter(({ cmd }) => cmd === 'backend_bootstrap_cross_signing');
  assert.deepEqual(plain(calls.map(({ args }) => args)), [{
    session: 1,
  }, {
    session: 1,
    auth: { password: 'fixture-password', session: 'uia-session' },
  }]);
});

test('private inputs never reach rejected login or recovery messages or session events', async () => {
  const password = 'fixture-password';
  const token = 'fixture-login-token';
  const key = '  fixture-recovery-passphrase  ';
  const sidecar = fakeSidecar({
    backend_info: () => ({
      protocol: 2,
      commands: [...STAGE1_COMMANDS, 'backend_login_token', 'backend_recover'],
      session: 0,
      active: false,
    }),
    backend_login: () => { throw new Error(`login: M_FORBIDDEN: ${password}`); },
    backend_login_token: () => { throw new Error(`login: M_FORBIDDEN: ${token}`); },
    backend_recover: ({ key: value }) => { throw new Error(`bad recovery key ${value.trim()}`); },
  });
  const session = sessionWith(sidecar);
  const events = [];
  session.subscribe((event) => events.push(event));
  await assert.rejects(session.login('https://hs', 'a', password, 'D'), {
    code: 'auth_failed',
    message: 'Could not log in',
  });
  await assert.rejects(session.loginWithToken('https://hs', token, 'D'), {
    code: 'auth_failed',
    message: 'Could not log in',
  });
  await session.restore('https://hs', '@a:hs');
  await assert.rejects(session.recover(key), { message: 'Could not unlock secret storage' });
  assert.equal(sidecar.calls.find((call) => call.cmd === 'backend_recover').args.key, key);
  assert.ok(events.every((event) => !JSON.stringify(event).includes('fixture-')));
  assert.ok(!events.some((event) => event.type === 'recovery_unlocked'));
  await session.stop();
});
