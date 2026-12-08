// The client of the Rust backend sidecar (lib/rustBackend.cjs) against fake child processes: no Rust
// build needed. One optional test drives the real `diddy-backend` when a build of it is around.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const test = require('node:test');

const { BACKEND_COMMANDS, backendBinaryName, createRustBackend, lineSplitter } = require('../lib/rustBackend.cjs');

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A stand-in for the sidecar process: parses the request lines, answers on demand. */
const fakeChild = () => {
  const child = new EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.requests = [];
  child.raw = '';
  child.kills = [];
  child.stdinEnded = false;
  let buffered = '';
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      child.raw += chunk.toString();
      buffered += chunk.toString();
      let newline = buffered.indexOf('\n');
      while (newline !== -1) {
        const request = JSON.parse(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        child.requests.push(request);
        child.emit('request', request);
        newline = buffered.indexOf('\n');
      }
      callback();
    },
    final(callback) {
      child.stdinEnded = true;
      child.emit('stdin-end');
      callback();
    },
  });
  child.kill = (signal) => {
    child.kills.push(signal);
    return true;
  };
  child.exit = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  child.ready = () => child.stderr.write('READY\n');
  child.reply = (answer) => child.stdout.write(`${JSON.stringify(answer)}\n`);
  child.nextRequest = () =>
    new Promise((resolve) => {
      const seen = child.requests.length;
      const check = () => (child.requests.length > seen ? resolve(child.requests[seen]) : child.once('request', check));
      check();
    });
  return child;
};

/** A backend whose spawns hand out fake children; `autoReady` answers READY right away. */
const setup = ({ autoReady = true, binaryExists = true, ...options } = {}) => {
  const children = [];
  const spawns = [];
  const logs = [];
  const backend = createRustBackend({
    binary: '/opt/diddy/diddy-backend',
    dataDir: () => '/data/app.diddy.desktop',
    appVersion: '9.9.9',
    exists: () => binaryExists,
    log: (line) => logs.push(line),
    spawnProcess: (command, args, spawnOptions) => {
      const child = fakeChild();
      spawns.push({ command, args, spawnOptions });
      children.push(child);
      if (autoReady) setImmediate(() => child.ready());
      return child;
    },
    ...options,
  });
  return { backend, children, spawns, logs };
};

test('backendBinaryName names the helper per platform', () => {
  assert.equal(backendBinaryName('win32'), 'diddy-backend.exe');
  assert.equal(backendBinaryName('linux'), 'diddy-backend');
  assert.equal(backendBinaryName('darwin'), 'diddy-backend');
});

test('the command list holds the ten stage-1 commands of the Tauri shell', () => {
  const stage1 = [
    'backend_join',
    'backend_leave',
    'backend_login',
    'backend_logout',
    'backend_restore',
    'backend_room_messages',
    'backend_rooms',
    'backend_send_message',
    'backend_wait_sync',
    'backend_whoami',
  ];
  stage1.forEach((name) => assert.ok(BACKEND_COMMANDS.includes(name), name));
  assert.ok(BACKEND_COMMANDS.includes('backend_info'));
  assert.equal(new Set(BACKEND_COMMANDS).size, BACKEND_COMMANDS.length);
});

test('account and room administration commands are routed and keep Matrix errors', async () => {
  const { backend, children } = setup();
  const commands = [
    ['backend_get_account_data', { eventType: 'app.diddy.settings', roomId: '!r:hs' }],
    ['backend_set_account_data', { eventType: 'app.diddy.settings', content: { theme: 'dark' } }],
    ['backend_push_rules', {}],
    ['backend_set_room_notification_mode', { roomId: '!r:hs', mode: 'mentions' }],
    ['backend_create_room', { options: { creation_content: { type: 'm.space' } } }],
    ['backend_invite', { roomId: '!r:hs', userId: '@u:hs' }],
  ];
  try {
    for (const [cmd, args] of commands) {
      const result = backend.invoke(cmd, { ...args, session: 11 });
      const denied = cmd === 'backend_invite';
      const reply = denied
        ? assert.rejects(result, { message: 'invite: [403 / M_FORBIDDEN] Permission denied' })
        : result;
      await tick();
      const child = children[0];
      await tick();
      const request = child.requests.at(-1);
      assert.equal(request.cmd, cmd);
      assert.deepEqual(request.args, { ...args, session: 11 });
      child.reply(denied
        ? { id: request.id, ok: false, error: 'invite: [403 / M_FORBIDDEN] Permission denied' }
        : { id: request.id, ok: true, value: null });
      await reply;
    }
  } finally {
    children[0]?.exit(0);
    await backend.close();
  }
});

test('room commands complete while the sidecar is waiting for ephemeral updates', async () => {
  const { backend, children } = setup();
  const waiting = backend.invoke('backend_wait_sync');
  await tick();
  const child = children[0];
  const waitRequest = child.requests[0] ?? (await child.nextRequest());
  const roomId = '!room:example.org';
  const cases = [
    ['backend_send_receipt', { roomId, eventId: '$read', receiptType: 'm.read.private' }, null],
    ['backend_set_typing', { roomId, typing: true, timeoutMs: 2500 }, null],
    ['backend_room_members', { roomId }, [{ userId: '@a:example.org', powerLevel: 50 }]],
  ];
  for (const [cmd, args, value] of cases) {
    const request = child.nextRequest();
    const result = backend.invoke(cmd, args);
    const sent = await request;
    assert.equal(sent.cmd, cmd);
    assert.deepEqual(sent.args, args);
    child.reply({ id: sent.id, ok: true, value });
    assert.deepEqual(await result, value);
  }
  assert.equal(waitRequest.cmd, 'backend_wait_sync');
  const delta = { nextBatch: 'b1', rooms: [], ephemeral: [{ roomId, typingUserIds: [] }] };
  child.reply({ id: waitRequest.id, ok: true, value: delta });
  assert.deepEqual(await waiting, delta);
  child.exit(0);
  await backend.close();
});

test('the sidecar starts lazily, once, with the data dir and app version', async () => {
  const { backend, children, spawns } = setup();
  await tick();
  assert.equal(spawns.length, 0, 'nothing runs before the first backend call');
  assert.equal(backend.running(), false);

  const calls = [backend.invoke('backend_whoami'), backend.invoke('backend_rooms'), backend.invoke('backend_whoami')];
  await tick();
  await tick();
  assert.equal(spawns.length, 1, 'concurrent first calls share one spawn');
  assert.equal(spawns[0].command, '/opt/diddy/diddy-backend');
  assert.deepEqual(spawns[0].args, ['--data-dir', '/data/app.diddy.desktop', '--app-version', '9.9.9']);
  assert.deepEqual(spawns[0].spawnOptions.stdio, ['pipe', 'pipe', 'pipe']);

  const child = children[0];
  while (child.requests.length < 3) await child.nextRequest();
  const ids = child.requests.map((request) => request.id);
  assert.equal(new Set(ids).size, 3, 'every request has its own id');
  child.requests.forEach((request) => child.reply({ id: request.id, ok: true, value: request.cmd }));
  assert.deepEqual(await Promise.all(calls), ['backend_whoami', 'backend_rooms', 'backend_whoami']);
  assert.equal(backend.running(), true);
});

test('answers are matched by id: a pending wait_sync does not hold up a fast call', async () => {
  const { backend, children } = setup();
  const wait = backend.invoke('backend_wait_sync');
  await tick();
  await tick();
  const child = children[0];
  const waitRequest = child.requests[0] ?? (await child.nextRequest());
  const whoami = backend.invoke('backend_whoami');
  const whoamiRequest = await child.nextRequest();
  assert.notEqual(waitRequest.id, whoamiRequest.id);

  let waitDone = false;
  wait.then(() => {
    waitDone = true;
  });
  child.reply({ id: whoamiRequest.id, ok: true, value: { userId: '@a:hs', deviceId: 'D', homeserver: 'https://hs' } });
  assert.deepEqual(await whoami, { userId: '@a:hs', deviceId: 'D', homeserver: 'https://hs' });
  await tick();
  assert.equal(waitDone, false, 'the long poll is still pending');
  child.reply({ id: waitRequest.id, ok: true, value: { idle: true } });
  assert.deepEqual(await wait, { idle: true });
});

test('requests carry the page arguments unchanged; missing args become {}', async () => {
  const { backend, children } = setup();
  const send = backend.invoke('backend_send_message', { roomId: '!r:hs', body: 'hi' });
  await tick();
  await tick();
  const child = children[0];
  const request = child.requests[0] ?? (await child.nextRequest());
  assert.deepEqual(request, { id: request.id, cmd: 'backend_send_message', args: { roomId: '!r:hs', body: 'hi' } });
  child.reply({ id: request.id, ok: true, value: '$event' });
  assert.equal(await send, '$event');

  const rooms = backend.invoke('backend_rooms');
  const roomsRequest = await child.nextRequest();
  assert.deepEqual(roomsRequest.args, {});
  child.reply({ id: roomsRequest.id, ok: true });
  assert.equal(await rooms, null, 'an answer without value is null (unit commands)');
});

test('answers split across chunks, several per chunk and split UTF-8 are framed correctly', async () => {
  const { backend, children } = setup();
  const first = backend.invoke('backend_room_messages', { roomId: '!r:hs' });
  const second = backend.invoke('backend_whoami');
  await tick();
  await tick();
  const child = children[0];
  while (child.requests.length < 2) await child.nextRequest();
  const [a, b] = child.requests;
  const one = Buffer.from(`${JSON.stringify({ id: a.id, ok: true, value: [{ body: 'Grüße 👋' }] })}\n`);
  const two = Buffer.from(`${JSON.stringify({ id: b.id, ok: false, error: 'backend not started' })}\r\n`);
  const all = Buffer.concat([one, two]);
  // Cut inside the emoji and inside the second line.
  const cut = one.indexOf(Buffer.from('👋')) + 2;
  child.stdout.write(all.subarray(0, cut));
  child.stdout.write(all.subarray(cut, one.length + 5));
  child.stdout.write(all.subarray(one.length + 5));
  assert.deepEqual(await first, [{ body: 'Grüße 👋' }]);
  await assert.rejects(second, { message: 'backend not started' });
});

test('backend errors reject with the plain message; garbage lines are ignored', async () => {
  const { backend, children, logs } = setup();
  const call = backend.invoke('backend_join', { room: '#nope:hs' });
  await tick();
  await tick();
  const child = children[0];
  const request = child.requests[0] ?? (await child.nextRequest());
  child.stdout.write('this is not json\n\n');
  child.reply({ id: null, ok: false, error: 'malformed request: x' });
  child.reply({ id: 999999, ok: true, value: 'stale' });
  child.reply({ id: request.id, ok: false, error: 'join: M_NOT_FOUND' });
  await assert.rejects(call, (error) => error instanceof Error && error.message === 'join: M_NOT_FOUND');
  assert.ok(logs.some((line) => line.includes('unreadable answer line')));
  assert.ok(logs.some((line) => line.includes('request rejected without id')));
});

test('structured sidecar errors keep HTTP status and Matrix errcode', async () => {
  const { backend, children } = setup();
  const call = backend.invoke('backend_reauthenticate', {
    homeserver: 'https://hs',
    user: '@alice:hs',
    password: 'fixture-password',
  });
  await tick();
  const child = children[0];
  const request = child.requests[0] ?? (await child.nextRequest());
  const error = {
    code: 'auth_failed',
    message: 'The homeserver rejected the login',
    retryable: false,
    status: 403,
    errcode: 'M_FORBIDDEN',
  };
  child.reply({ id: request.id, ok: false, error });
  await assert.rejects(call, (failure) => {
    assert.deepEqual(failure.details, error);
    return failure.message === error.message;
  });
});

test('an oversized answer fails its own call and the stream keeps working', async () => {
  const { backend, children, logs } = setup({ maxResponseChars: 256 });
  const big = backend.invoke('backend_rooms');
  await tick();
  await tick();
  const child = children[0];
  const bigRequest = child.requests[0] ?? (await child.nextRequest());
  const small = backend.invoke('backend_whoami');
  const smallRequest = await child.nextRequest();
  const huge = JSON.stringify({ id: bigRequest.id, ok: true, value: 'x'.repeat(5000) });
  for (let i = 0; i < huge.length; i += 100) child.stdout.write(huge.slice(i, i + 100));
  child.stdout.write('\n');
  child.reply({ id: smallRequest.id, ok: true, value: 'fine' });
  await assert.rejects(big, { message: 'Rust backend answer too large' });
  assert.equal(await small, 'fine');
  assert.ok(logs.some((line) => line.includes('answer too large')));
});

test('a crash rejects all pending calls and the next call starts a new sidecar', async () => {
  const { backend, children, spawns } = setup();
  const wait = backend.invoke('backend_wait_sync');
  const rooms = backend.invoke('backend_rooms');
  await tick();
  await tick();
  const child = children[0];
  while (child.requests.length < 2) await child.nextRequest();
  child.exit(null, 'SIGSEGV');
  await assert.rejects(wait, /Rust backend stopped \(exited \(code none, signal SIGSEGV\)\)/);
  await assert.rejects(rooms, /Rust backend stopped/);
  assert.equal(backend.running(), false);

  const again = backend.invoke('backend_whoami');
  await tick();
  await tick();
  assert.equal(spawns.length, 2, 'respawned');
  const request = children[1].requests[0] ?? (await children[1].nextRequest());
  children[1].reply({ id: request.id, ok: true, value: 'back' });
  assert.equal(await again, 'back');
});

test('a sidecar that dies before READY rejects its callers and can be started again', async () => {
  const { backend, children, spawns } = setup({ autoReady: false });
  const call = backend.invoke('backend_whoami');
  await tick();
  children[0].emit('error', new Error('spawn EACCES'));
  await assert.rejects(call, /Rust backend could not start \(failed: spawn EACCES\)/);
  const next = backend.invoke('backend_whoami');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  children[1].ready();
  const request = await children[1].nextRequest();
  children[1].reply({ id: request.id, ok: true, value: 1 });
  assert.equal(await next, 1);
});

test('no READY in time: the call rejects and the process is killed', async () => {
  const { backend, children } = setup({ autoReady: false, readyTimeoutMs: 20 });
  await assert.rejects(backend.invoke('backend_whoami'), { message: 'Rust backend did not start in time' });
  assert.deepEqual(children[0].kills, ['SIGKILL']);
  assert.equal(backend.running(), false);
});

test('a missing helper rejects cleanly without spawning', async () => {
  const { backend, spawns } = setup({ binaryExists: false });
  await assert.rejects(backend.invoke('backend_login', { password: 'x' }), {
    message: 'Rust backend helper is not installed',
  });
  assert.equal(spawns.length, 0);
  assert.equal(backend.running(), false);
  const unresolved = createRustBackend({ binary: () => undefined, dataDir: '/d', spawnProcess: () => assert.fail('spawned') });
  await assert.rejects(unresolved.invoke('backend_whoami'), { message: 'Rust backend helper is not installed' });
});

test('unknown commands are refused without starting the sidecar', async () => {
  const { backend, spawns } = setup();
  await assert.rejects(backend.invoke('diag_log', {}), { message: 'unknown command: diag_log' });
  await assert.rejects(backend.invoke('__proto__', {}), { message: 'unknown command: __proto__' });
  assert.equal(spawns.length, 0);
});

test('calls time out; wait_sync gets the longer timeout', async () => {
  const { backend, children, logs } = setup({ requestTimeoutMs: 20, waitTimeoutMs: 200 });
  const wait = backend.invoke('backend_wait_sync');
  const rooms = backend.invoke('backend_rooms');
  await assert.rejects(rooms, { message: 'Rust backend did not answer backend_rooms in time' });
  let waitSettled = false;
  wait.then(
    () => {
      waitSettled = true;
    },
    () => {
      waitSettled = true;
    }
  );
  await tick();
  assert.equal(waitSettled, false, 'wait_sync outlives the normal timeout');
  await assert.rejects(wait, { message: 'Rust backend did not answer backend_wait_sync in time' });
  // A late answer for a timed-out call is ignored.
  children[0].reply({ id: children[0].requests[1].id, ok: true, value: [] });
  await tick();
  assert.ok(logs.some((line) => line.includes('backend_rooms timed out')));
});

test('close() ends stdin, escalates SIGTERM then SIGKILL, rejects pending calls and stays closed', async () => {
  const { backend, children, spawns } = setup({ killGraceMs: 15 });
  const wait = backend.invoke('backend_wait_sync');
  await tick();
  await tick();
  const child = children[0];
  if (!child.requests.length) await child.nextRequest();
  const closing = backend.close();
  await assert.rejects(wait, { message: 'Rust backend is shut down' });
  await tick();
  assert.equal(child.stdinEnded, true, 'stdin is closed first');
  await closing;
  assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL']);
  await assert.rejects(backend.invoke('backend_whoami'), { message: 'Rust backend is shut down' });
  assert.equal(spawns.length, 1, 'no respawn after close');
});

test('close() resolves as soon as the sidecar exits by itself on stdin EOF', async () => {
  const { backend, children } = setup({ killGraceMs: 10000 });
  const call = backend.invoke('backend_whoami');
  await tick();
  await tick();
  const child = children[0];
  const request = child.requests[0] ?? (await child.nextRequest());
  child.reply({ id: request.id, ok: true, value: 'me' });
  await call;
  child.once('stdin-end', () => setImmediate(() => child.exit(0)));
  await backend.close();
  assert.deepEqual(child.kills, [], 'no signal needed');
  // Nothing to do without a sidecar.
  await setup().backend.close();
});

test('stop closes the session without preventing a later start in the same window', async () => {
  const { backend, children } = setup({ killGraceMs: 10000 });
  const wait = backend.invoke('backend_wait_sync');
  const rejected = assert.rejects(wait, /Rust backend/);
  await tick();
  const child = children[0];
  const stopping = backend.stop();
  const who = backend.invoke('backend_whoami');
  await rejected;
  await tick();
  assert.equal(child.stdinEnded, true);
  assert.equal(children.length, 1, 'a new process waits for the old store to close');
  child.exit(0);
  await stopping;
  await tick();
  const next = children[1];
  const request = next.requests[0] ?? (await next.nextRequest());
  next.reply({ id: request.id, ok: true, value: 'restored' });
  assert.equal(await who, 'restored');
  next.once('stdin-end', () => next.exit(0));
  await backend.close();
});

test('passwords and other arguments never reach the log', async () => {
  const secret = 'hunter2-very-secret';
  const { backend, children, logs } = setup();
  const login = backend.invoke('backend_login', {
    homeserver: 'https://hs',
    user: 'alice',
    password: secret,
    deviceName: 'Diddy',
  });
  await tick();
  await tick();
  const child = children[0];
  const request = child.requests[0] ?? (await child.nextRequest());
  assert.equal(request.args.password, secret, 'the sidecar gets the password');
  child.stderr.write('backend: sync error: something\n');
  child.reply({ id: request.id, ok: false, error: 'login: M_FORBIDDEN' });
  await assert.rejects(login, { message: 'login: M_FORBIDDEN' });
  for (const [command, secretArg] of [['backend_login_token', 'token'], ['backend_recover', 'key']]) {
    const operation = backend.invoke(command, { [secretArg]: secret });
    const privateRequest = await child.nextRequest();
    assert.equal(privateRequest.cmd, command);
    assert.equal(privateRequest.args[secretArg], secret);
    child.reply({ id: privateRequest.id, ok: false, error: 'request failed' });
    await assert.rejects(operation, { message: 'request failed' });
  }
  // A timeout and a crash with a login pending log too — still without arguments.
  const slow = createRustBackend({
    binary: '/b',
    dataDir: '/d',
    exists: () => true,
    log: (line) => logs.push(line),
    requestTimeoutMs: 10,
    spawnProcess: () => {
      const c = fakeChild();
      setImmediate(() => c.ready());
      return c;
    },
  });
  await assert.rejects(slow.invoke('backend_login', { password: secret }), /in time/);
  child.exit(1);
  await tick();
  assert.ok(logs.length > 0);
  assert.ok(logs.every((line) => !line.includes(secret)), logs.join('\n'));
  assert.ok(logs.some((line) => line === 'rust backend: backend: sync error: something'), 'stderr is forwarded');
});

test('lineSplitter drops an overlong line while it streams and keeps the next', () => {
  const lines = [];
  const overflows = [];
  const splitter = lineSplitter({ maxChars: 10, onLine: (l) => lines.push(l), onOverflow: (p) => overflows.push(p) });
  splitter.push('short\n0123456789');
  splitter.push('ABCDEF');
  splitter.push('GHI\nnext\npartial');
  splitter.end();
  assert.deepEqual(lines, ['short', 'next', 'partial']);
  assert.equal(overflows.length, 1);
  assert.ok(overflows[0].startsWith('0123456789'));
});

// --- the command list stays in step with the other sides (skips outside a full checkout) ---------

const repo = path.join(__dirname, '..', '..');
const readIfThere = (rel) => {
  const file = path.join(repo, rel);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
};

test('main.cjs wires exactly the backend commands to the sidecar', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  assert.match(main, /^ {2}\.\.\.Object\.fromEntries\(BACKEND_COMMANDS\.map\(\(name\) => \[name, backendCommand\(name\)\]\)\),$/m);
  assert.deepEqual([...main.matchAll(/^ {2}(backend_\w+):/gm)], [], 'no hand-wired backend command');
});

test('multibyte UTF-8 request limit rejects by byte length instead of UTF-16 code units', async () => {
  const { backend, children } = setup({ maxRequestBytes: 120, killGraceMs: 25 });
  // 40 emoji = 80 UTF-16 code units (< 120), but 160 UTF-8 bytes (> 120)
  await assert.rejects(
    backend.invoke('backend_send_message', { roomId: '!r:x', body: '😀'.repeat(40) }),
    /too large/
  );
  assert.equal(children[0].requests.length, 0);
  await backend.close();
});

test('close() settles immediately on spawn error and shares one promise across repeated calls', async () => {
  const { backend, children } = setup({ autoReady: false, killGraceMs: 5000 });
  // Spawn error before close(): the child's 'error' event rejects the pending call itself.
  const failedCall = backend.invoke('backend_whoami');
  const failedRejected = assert.rejects(failedCall, /could not start/);
  await tick();
  children[0].emit('error', new Error('EACCES'));
  await failedRejected;
  // Spawn error after close(): the call still waiting for READY fails with the start error, and
  // the 'error' event settles close() without waiting for the kill timers.
  const lateCall = backend.invoke('backend_whoami');
  const lateRejected = assert.rejects(lateCall, /could not start/);
  await tick();
  const c1 = backend.close();
  const c2 = backend.close();
  assert.equal(c1, c2);
  children[1].emit('error', new Error('EACCES'));
  await Promise.all([c1, c2, lateRejected]);
});

test('backpressure queues writes, drops timed-out requests before writing, and caps queued bytes', async () => {
  let holdCallback = null;
  let child;
  const backend = createRustBackend({
    binary: '/opt/diddy/diddy-backend',
    dataDir: () => '/data/app.diddy.desktop',
    exists: () => true,
    requestTimeoutMs: 40,
    maxQueuedBytes: 180,
    killGraceMs: 25,
    spawnProcess: () => {
      child = fakeChild();
      const origWrite = child.stdin.write.bind(child.stdin);
      let first = true;
      child.stdin.write = (chunk, cb) => {
        if (first) {
          first = false;
          origWrite(chunk, () => undefined);
          holdCallback = cb;
          return false; // simulate backpressure
        }
        return origWrite(chunk, cb);
      };
      setImmediate(() => child.ready());
      return child;
    },
  });

  const p1 = backend.invoke('backend_whoami');
  const p1Rejected = assert.rejects(p1, /did not answer/);
  await tick();
  await tick();
  assert.equal(child.requests.length, 1);

  // p2 is queued while stdin is applying backpressure, then times out before drain
  const p2 = backend.invoke('backend_rooms');
  const p2Rejected = assert.rejects(p2, /did not answer/);
  await tick();
  // p3 exceeds maxQueuedBytes immediately while backpressured
  await assert.rejects(
    backend.invoke('backend_send_message', { roomId: '!r:x', body: 'x'.repeat(200) }),
    /write queue is full/
  );
  await p2Rejected;
  await p1Rejected;

  // p4 queued fresh right before drain: only p4 should actually reach stdin
  const p4 = backend.invoke('backend_whoami');
  await tick();
  holdCallback?.();
  child.stdin.emit('drain');
  await tick();
  assert.equal(child.requests.length, 2);
  assert.equal(child.requests[1].cmd, 'backend_whoami');
  child.reply({ id: child.requests[1].id, ok: true, value: { ok: true } });
  assert.deepEqual(await p4, { ok: true });
  await backend.close();
});

test('main.cjs restricts backend_* commands to the main window and waits for close on will-quit', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  assert.match(main, /native_session_deactivate: mainWindowCommand\(\(\) => rustBackend\.stop\(\)\)/);
  assert.match(main, /profilesByContents\.has\(sender\?\.id\)/);
  assert.match(main, /windows\.get\('main'\)\?\.webContents !== sender/);
  assert.match(main, /will-quit', \(event\) =>/);
  assert.match(main, /if \(backendClosePromise\)/);
  assert.match(main, /event\.preventDefault\(\)/);
});

const protocolRs = readIfThere('rust-core/src/protocol.rs');
test('the sidecar serves the same commands', { skip: !protocolRs && 'rust-core/ not in this source tree' }, () => {
  const block = /pub const COMMANDS: \[&str; \d+\] = \[([\s\S]*?)\];/.exec(protocolRs);
  assert.ok(block, 'COMMANDS not found in rust-core/src/protocol.rs');
  const names = [...block[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(names.sort(), [...BACKEND_COMMANDS].sort());
});

const bridgeTs = readIfThere('cinny/src/client/rustBackend.ts');
test('the page bridge only invokes these commands', { skip: !bridgeTs && 'cinny/ not in this source tree' }, () => {
  const invoked = new Set([...bridgeTs.matchAll(/invoke(?:<[^>]*>)?\('(backend_\w+)'/g)].map((m) => m[1]));
  assert.deepEqual([...invoked].sort(), [...BACKEND_COMMANDS].sort());
});

// --- the real sidecar, when a build of it is around -----------------------------------------------

test('all Electron installers build and include the platform sidecar', () => {
  const { build, scripts } = require('../package.json');
  assert.equal(scripts['build:backend'], 'node native/build-backend.cjs');
  for (const [platform, target] of [['linux', 'linux'], ['darwin', 'mac'], ['win32', 'win']]) {
    const binary = backendBinaryName(platform);
    assert.match(scripts[`dist:${target}`], /^npm run build:backend && /);
    assert.ok(build[target].extraResources.some(({ from, to }) => (
      from === `native/bin/${binary}` && to === binary
    )), `${target} ships ${binary}`);
  }
});

const realBinary = [
  process.env.DIDDY_BACKEND_HELPER,
  path.join(__dirname, '..', 'native', 'bin', backendBinaryName()),
  path.join(repo, 'rust-core', 'target', 'release', backendBinaryName()),
  path.join(repo, 'rust-core', 'target', 'debug', backendBinaryName()),
].find((file) => file && fs.existsSync(file));

test('the real diddy-backend answers through this client', { skip: !realBinary && 'no diddy-backend build' }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diddy-backend-'));
  const logs = [];
  const backend = createRustBackend({ binary: realBinary, dataDir, appVersion: 'test', log: (l) => logs.push(l) });
  try {
    const info = await backend.invoke('backend_info');
    assert.deepEqual([...info.commands].sort(), [...BACKEND_COMMANDS].sort());
    await assert.rejects(backend.invoke('backend_whoami'), { message: 'backend not started' });
    await assert.rejects(backend.invoke('backend_wait_sync'), { message: 'backend not started' });
    assert.equal(await backend.invoke('backend_logout'), null);
    await assert.rejects(backend.invoke('backend_restore', { homeserver: 'https://hs.example', user: 'alice' }), /full user id/);
    await assert.rejects(
      backend.invoke('backend_login', { homeserver: 'http://127.0.0.1:1', user: '@a:b', password: 'pw-123456' }),
      /Invalid backend arguments/
    );
  } finally {
    await backend.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.ok(logs.some((l) => l.startsWith('rust backend: ready')));
  assert.ok(logs.every((l) => !l.includes('pw-123456')));
});
