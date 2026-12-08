/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The native chat timeline (issue #297, src/client/nativeRoomTimeline.ts) against a fake session:
// backward pagination with the backend's cursor, no duplicate page requests, room switches drop
// late pages, sync refreshes never end pagination, room keys re-read undecryptable messages, and
// sending keeps its transaction id across a retry.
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
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date },
    { filename }
  );
  return exports;
};
const { NativeRoomTimeline } = load('nativeRoomTimeline');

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
const ids = (messages) => Array.from(messages, (m) => m.eventId);

/** A room of 25 messages served in pages; tokens are the index of the oldest message returned. */
const fakeSession = (handlers = {}) => {
  const calls = [];
  const listeners = new Set();
  const room = Array.from({ length: 25 }, (_, n) => msg(`$${n}`, 1000 + n));
  const session = {
    calls,
    room,
    emit: (event) => listeners.forEach((l) => l(event)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async call(cmd, args = {}) {
      calls.push({ cmd, args });
      if (handlers[cmd]) return handlers[cmd](args, session);
      if (cmd === 'backend_room_history') {
        const end = args.from === null || args.from === undefined ? room.length : Number(args.from);
        const start = Math.max(0, end - args.limit);
        return { messages: room.slice(start, end), prevBatch: start === 0 ? null : String(start) };
      }
      if (cmd === 'backend_rooms')
        return [{ roomId: '!r:hs', name: 'R', topic: null, encrypted: true }];
      if (cmd === 'backend_send_message') return `$sent-${args.txnId}`;
      throw new Error(`unexpected ${cmd}`);
    },
  };
  return session;
};

test('pages back with the cursor until the start of the room', async () => {
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  assert.deepEqual(ids(timeline.visibleMessages()), ids(session.room.slice(15)));
  assert.equal(timeline.getState().hasMoreByRoom['!r:hs'], true);
  assert.equal(await timeline.loadOlder(), true);
  assert.equal(await timeline.loadOlder(), true);
  assert.deepEqual(ids(timeline.visibleMessages()), ids(session.room));
  assert.equal(timeline.getState().prevBatchByRoom['!r:hs'], null);
  assert.equal(timeline.getState().hasMoreByRoom['!r:hs'], false);
  // At the start nothing more is requested.
  const before = session.calls.length;
  assert.equal(await timeline.loadOlder(), false);
  assert.equal(session.calls.length, before);
});

test('the same page is not requested twice while it loads', async () => {
  const gate = deferred();
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  const original = session.call.bind(session);
  session.call = async (cmd, args) => {
    if (cmd === 'backend_room_history' && args.from) await gate.promise;
    return original(cmd, args);
  };
  const first = timeline.loadOlder();
  const second = timeline.loadOlder();
  gate.resolve();
  assert.deepEqual([await first, await second], [true, false]);
  assert.equal(session.calls.filter((c) => c.args.from === '15').length, 1);
});

test('a page of the previous room never lands in the room opened after it', async () => {
  const slow = deferred();
  const session = fakeSession({
    backend_room_history: (args, s) =>
      args.roomId === '!old:hs' ? slow.promise : { messages: [msg('$new', 1)], prevBatch: null },
  });
  const timeline = new NativeRoomTimeline(session, 10);
  const opening = timeline.open('!old:hs');
  await timeline.open('!new:hs');
  slow.resolve({ messages: [msg('$from-old', 1)], prevBatch: 'x' });
  await opening;
  assert.deepEqual(ids(timeline.visibleMessages()), ['$new']);
  assert.equal(timeline.getState().messagesByRoom['!old:hs'], undefined);
});

test('a sync refresh adds new messages but keeps the pagination cursor', async () => {
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  session.room.push(msg('$25', 2000));
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  await tick();
  assert.equal(timeline.visibleMessages().at(-1).eventId, '$25');
  assert.equal(timeline.getState().prevBatchByRoom['!r:hs'], '15');
  assert.equal(timeline.getState().hasMoreByRoom['!r:hs'], true);
  // The room list follows invites and leaves too.
  session.emit({ type: 'sync', roomIds: [], invitedRoomIds: ['!inv:hs'] });
  await tick();
  assert.ok(session.calls.filter((c) => c.cmd === 'backend_rooms').length >= 2);
});

test('arriving room keys re-read undecryptable messages of the open room', async () => {
  const session = fakeSession();
  session.room.splice(0, 25, msg('$secret', 1, { utd: true, body: null }));
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  assert.equal(timeline.visibleMessages()[0].utd, true);
  session.room[0] = msg('$secret', 1, { body: 'now readable' });
  session.emit({ type: 'room_keys', roomIds: ['!other:hs'] });
  await tick();
  assert.equal(timeline.visibleMessages()[0].utd, true, 'keys of another room change nothing');
  session.emit({ type: 'room_keys', roomIds: ['!r:hs'] });
  await tick();
  await tick();
  assert.equal(timeline.visibleMessages()[0].utd, false);
  assert.equal(timeline.visibleMessages()[0].body, 'now readable');
});

test('a failed send keeps its echo and the retry reuses the transaction id', async () => {
  let attempts = 0;
  const session = fakeSession({
    backend_send_message: (args) => {
      attempts += 1;
      if (attempts === 1) throw new Error('network error');
      return `$sent-${args.txnId}`;
    },
  });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  await assert.rejects(timeline.send('!r:hs', 'hello'), /network error/);
  const [echo] = Object.values(timeline.getState().pending);
  assert.equal(echo.status, 'failed');
  assert.equal(timeline.visibleMessages().at(-1).body, 'hello');
  const eventId = await timeline.retry(echo.txnId);
  const sends = session.calls.filter((c) => c.cmd === 'backend_send_message');
  assert.equal(sends.length, 2);
  assert.equal(sends[0].args.txnId, sends[1].args.txnId);
  assert.equal(eventId, `$sent-${echo.txnId}`);
  assert.equal(Object.keys(timeline.getState().pending).length, 0);
});

test('transaction ids differ per send', async () => {
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  await timeline.send('!r:hs', 'a');
  await timeline.send('!r:hs', 'b');
  const txns = session.calls
    .filter((c) => c.cmd === 'backend_send_message')
    .map((c) => c.args.txnId);
  assert.equal(new Set(txns).size, 2);
});
