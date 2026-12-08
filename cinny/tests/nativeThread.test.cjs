/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// One open thread on the native session (src/client/nativeThread.ts) against a fake sidecar: the
// first page brings the root, older replies follow the token, a sync re-reads the newest page,
// the same reply never shows twice, and a disposed or failed thread behaves.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const srcDir = path.join(__dirname, '../src/client');
const load = (name, cache = new Map()) => {
  if (cache.has(name)) return cache.get(name);
  const filename = path.join(srcDir, `${name}.ts`);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(name, exports);
  vm.runInNewContext(
    compiled,
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Map, Set, Error },
    { filename }
  );
  return exports;
};
const { NativeThread, mergeThreadMessages } = load('nativeThread');

const plain = (value) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const msg = (id, ts, extra = {}) => ({
  eventId: id,
  sender: '@a:hs',
  eventType: 'm.room.message',
  msgtype: 'm.text',
  body: id,
  timestampMs: ts,
  utd: false,
  ...extra,
});
const ids = (messages) => plain(messages.map((m) => m.eventId));

/** A thread of 5 replies, served 2 per page, newest first as the server does. */
const fakeSession = (handlers = {}) => {
  const calls = [];
  const listeners = new Set();
  const replies = Array.from({ length: 5 }, (_, n) => msg(`$r${n}`, 100 + n));
  const session = {
    calls,
    replies,
    emit: (event) => listeners.forEach((l) => l(event)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async call(cmd, args = {}) {
      calls.push({ cmd, args });
      if (handlers[cmd]) return handlers[cmd](args, session);
      if (cmd !== 'backend_room_thread') throw new Error(`unexpected ${cmd}`);
      const end = args.from === null || args.from === undefined ? replies.length : Number(args.from);
      const start = Math.max(0, end - args.limit);
      return {
        ...(args.from == null ? { root: msg('$root', 1) } : {}),
        messages: replies.slice(start, end),
        prevBatch: start === 0 ? null : String(start),
      };
    },
  };
  return session;
};

test('the first page brings the root and the newest replies', async () => {
  const session = fakeSession();
  const thread = new NativeThread(session, '!r:hs', '$root', 2);
  await thread.open();
  const state = thread.getState();
  assert.equal(state.root.eventId, '$root');
  assert.deepEqual(ids(state.messages), ['$r3', '$r4']);
  assert.equal(state.prevBatch, '3');
  assert.deepEqual(plain(session.calls[0].args), {
    roomId: '!r:hs',
    rootId: '$root',
    from: null,
    limit: 2,
  });
});

test('older replies follow the token until the start of the thread', async () => {
  const session = fakeSession();
  const thread = new NativeThread(session, '!r:hs', '$root', 2);
  await thread.open();
  assert.equal(await thread.loadOlder(), true);
  assert.deepEqual(ids(thread.getState().messages), ['$r1', '$r2', '$r3', '$r4']);
  assert.equal(await thread.loadOlder(), true);
  assert.deepEqual(ids(thread.getState().messages), ['$r0', '$r1', '$r2', '$r3', '$r4']);
  assert.equal(thread.getState().prevBatch, null);
  assert.equal(await thread.loadOlder(), false);
  assert.equal(session.calls.length, 3, 'no request once the start is reached');
});

test('the same page is not requested twice at once', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const session = fakeSession({
    backend_room_thread: async () => {
      await gate;
      return { root: msg('$root', 1), messages: [msg('$r0', 100)], prevBatch: null };
    },
  });
  const thread = new NativeThread(session, '!r:hs', '$root');
  const first = thread.open();
  const second = thread.open();
  release();
  await Promise.all([first, second]);
  assert.equal(session.calls.length, 1);
});

test('a sync of the room re-reads the newest page without moving the cursor', async () => {
  const session = fakeSession();
  const thread = new NativeThread(session, '!r:hs', '$root', 2);
  await thread.open();
  session.replies.push(msg('$r5', 105));
  session.emit({ type: 'sync', roomIds: ['!other:hs'] });
  await tick();
  assert.equal(session.calls.length, 1, 'another room does not matter');
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  const state = thread.getState();
  assert.deepEqual(ids(state.messages), ['$r3', '$r4', '$r5']);
  assert.equal(state.prevBatch, '3', 'the token still points before the oldest loaded page');
});

test('an edit and a reaction that came with the page stay in the thread, once', async () => {
  const edit = msg('$e', 110, { relation: { relType: 'm.replace', eventId: '$r4' } });
  const session = fakeSession({
    backend_room_thread: async () => ({
      root: msg('$root', 1),
      messages: [msg('$r4', 104), edit, edit],
      prevBatch: null,
    }),
  });
  const thread = new NativeThread(session, '!r:hs', '$root');
  await thread.open();
  assert.deepEqual(ids(thread.getState().messages), ['$r4', '$e']);
});

test('a failed read is kept for the view and a retry recovers; a replaced session is no failure', async () => {
  let fail = true;
  const session = fakeSession({
    backend_room_thread: async () => {
      if (fail) throw new Error('thread: the server returned an error: [500]');
      return { root: msg('$root', 1), messages: [msg('$r0', 100)], prevBatch: null };
    },
  });
  const thread = new NativeThread(session, '!r:hs', '$root');
  await assert.rejects(thread.open());
  assert.match(thread.getState().error, /500/);
  assert.equal(thread.getState().loading, false);
  fail = false;
  await thread.open();
  assert.equal(thread.getState().error, undefined);
  assert.deepEqual(ids(thread.getState().messages), ['$r0']);

  const stale = fakeSession({
    backend_room_thread: async () => {
      throw Object.assign(new Error('stale session'), { code: 'stale_session' });
    },
  });
  const other = new NativeThread(stale, '!r:hs', '$root');
  await assert.rejects(other.open());
  assert.equal(other.getState().error, undefined);
});

test('after dispose an answer is dropped and the session is no longer listened to', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const session = fakeSession({
    backend_room_thread: async () => {
      await gate;
      return { root: msg('$root', 1), messages: [msg('$r0', 100)], prevBatch: null };
    },
  });
  const thread = new NativeThread(session, '!r:hs', '$root');
  const seen = [];
  thread.subscribe((state) => seen.push(state));
  const opening = thread.open();
  thread.dispose();
  release();
  await opening;
  assert.deepEqual(plain(thread.getState().messages), []);
  assert.equal(seen.filter((state) => state.messages.length > 0).length, 0);
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  assert.equal(session.calls.length, 1);
});

test('merging puts events in time order, unconfirmed ones last, and keeps the first of a duplicate', () => {
  const first = msg('$a', 5, { body: 'from the thread' });
  const merged = mergeThreadMessages(
    [msg('$c', 9), first],
    [msg('$a', 5, { body: 'from the room' }), msg('$b', 7), msg('local:t', null)]
  );
  assert.deepEqual(ids(merged), ['$a', '$b', '$c', 'local:t']);
  assert.equal(merged[0].body, 'from the thread');
});
