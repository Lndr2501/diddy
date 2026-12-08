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
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Map, Set, WeakMap },
    { filename }
  );
  return exports;
};
const { NativeRoomTimeline, sharedNativeTimeline } = load('nativeRoomTimeline');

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

test('A → B → A starts a new request for the current A view', async () => {
  const firstA = deferred();
  let requestsForA = 0;
  const session = fakeSession({
    backend_room_history: ({ roomId }) => {
      if (roomId === '!b:hs') return { messages: [], prevBatch: null };
      requestsForA += 1;
      return requestsForA === 1 ? firstA.promise : { messages: [msg('$current', 2)], prevBatch: null };
    },
  });
  const timeline = new NativeRoomTimeline(session);
  const old = timeline.open('!a:hs');
  await timeline.open('!b:hs');
  await timeline.open('!a:hs');
  assert.deepEqual(ids(timeline.visibleMessages()), ['$current']);
  firstA.resolve({ messages: [msg('$late', 1)], prevBatch: null });
  await old;
  assert.deepEqual(ids(timeline.visibleMessages()), ['$current']);
});

test('account replacement clears cached history and pending actions before validating the new route', async () => {
  const oldSend = deferred();
  const access = deferred();
  let account = 'A';
  const session = fakeSession({
    backend_room_history: () => account === 'A'
      ? { messages: [msg('$private', 1)], prevBatch: null }
      : access.promise,
    backend_send_message: () => oldSend.promise,
  });
  const timeline = sharedNativeTimeline(session);
  await timeline.open('!private:hs');
  const sent = timeline.send('!private:hs', 'pending plaintext');
  assert.equal(Object.keys(timeline.getState().pending).length, 1);
  timeline.close('!private:hs');
  await timeline.open('!private:hs'); // Within A, the room is validated again too.
  assert.equal(session.calls.filter(({ cmd }) => cmd === 'backend_room_history').length, 2);
  session.emit({ type: 'state', state: 'starting' });
  account = 'B';
  session.emit({ type: 'state', state: 'syncing' });
  const opening = timeline.open('!private:hs');
  const rejected = assert.rejects(opening, /M_FORBIDDEN/);
  assert.deepEqual(ids(timeline.visibleMessages()), []);
  assert.equal(timeline.getState().messagesByRoom['!private:hs'], undefined);
  assert.deepEqual(Object.keys(timeline.getState().pending), []);
  assert.equal(timeline.getState().activeRoomId, null);
  access.reject(new Error('messages: M_FORBIDDEN'));
  await rejected;
  oldSend.resolve('$late');
  await sent;
  assert.deepEqual(ids(timeline.visibleMessages()), []);
  session.emit({ type: 'state', state: 'signed_out' });
  assert.equal(timeline.getState().lastError, null);
});

test('a large sync fills the gap even when all prior history is already loaded', async () => {
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  while (await timeline.loadOlder()) {
    // Load to the beginning before the next sync.
  }
  session.room.push(...Array.from({ length: 28 }, (_, n) => msg(`$new-${n}`, 2000 + n)));
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  assert.deepEqual(ids(timeline.visibleMessages()), ids(session.room));
  assert.equal(timeline.getState().hasMoreByRoom['!r:hs'], false);
});

test('a newly received redaction strips an older cached event immediately', async () => {
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  await timeline.loadOlder();
  session.room.push(msg('$redaction', 2000, { eventType: 'm.room.redaction', redacts: '$8' }));
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  const target = timeline.visibleMessages().find(({ eventId }) => eventId === '$8');
  assert.equal(target.redacted, true);
  assert.equal(target.body, null);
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

test('room keys refresh UTDs older than the newest history page', async () => {
  const session = fakeSession();
  session.room[7] = msg('$7', 1007, { utd: true, body: null });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  await timeline.loadOlder();
  assert.equal(timeline.visibleMessages()[2].utd, true);
  session.room[7] = msg('$7', 1007, { body: 'old message decrypted' });
  session.emit({ type: 'room_keys', roomIds: ['!r:hs'] });
  await tick();
  assert.equal(timeline.visibleMessages()[2].body, 'old message decrypted');
  assert.equal(timeline.getState().prevBatchByRoom['!r:hs'], '5');
});

test('unlocking recovery retries decryption of the open room immediately', async () => {
  const session = fakeSession();
  session.room.splice(0, 25, msg('$backed-up', 1, { utd: true, body: null }));
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  session.room[0] = msg('$backed-up', 1, { body: 'restored history' });
  session.emit({ type: 'recovery_unlocked' });
  await tick();
  assert.equal(timeline.visibleMessages()[0].body, 'restored history');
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

test('a rich send goes out as an event with its content and txn id, and shows as an echo', async () => {
  const session = fakeSession({ backend_send_event: (args) => `$sent-${args.txnId}` });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  const sending = timeline.sendContent(
    '!r:hs',
    { msgtype: 'm.text', body: '**hi**', format: 'org.matrix.custom.html', formatted_body: '<b>hi</b>' },
    { eventId: '$7' }
  );
  const echo = timeline.visibleMessages().at(-1);
  assert.equal(echo.body, '**hi**');
  assert.equal(echo.formattedBody, '<b>hi</b>');
  assert.equal(echo.relation.inReplyTo, '$7');
  await sending;
  const [send] = session.calls.filter((c) => c.cmd === 'backend_send_event');
  assert.equal(send.args.eventType, 'm.room.message');
  assert.equal(send.args.content['m.relates_to']['m.in_reply_to'].event_id, '$7');
  assert.ok(send.args.txnId);
  assert.equal(Object.keys(timeline.getState().pending).length, 0);
});

test('a failed rich send keeps its error text and retries under the same txn id', async () => {
  let attempts = 0;
  const session = fakeSession({
    backend_send_event: (args) => {
      attempts += 1;
      if (attempts === 1) throw new Error('M_FORBIDDEN: you cannot post here');
      return `$sent-${args.txnId}`;
    },
  });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  await assert.rejects(timeline.sendContent('!r:hs', { msgtype: 'm.emote', body: 'waves' }));
  const [echo] = Object.values(timeline.getState().pending);
  assert.equal(echo.status, 'failed');
  assert.match(echo.error, /cannot post here/);
  await timeline.retry(echo.txnId);
  const sends = session.calls.filter((c) => c.cmd === 'backend_send_event');
  assert.equal(sends[0].args.txnId, sends[1].args.txnId);
});

test('a failed send can be discarded', async () => {
  const session = fakeSession({
    backend_send_message: () => {
      throw new Error('network error');
    },
  });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  await assert.rejects(timeline.send('!r:hs', 'x'));
  const [echo] = Object.values(timeline.getState().pending);
  timeline.discard(echo.txnId);
  assert.equal(Object.keys(timeline.getState().pending).length, 0);
});

test('edit, reaction, undo and delete go through the sidecar and refresh the open room', async () => {
  const session = fakeSession({
    backend_send_event: (args) => `$${args.eventType}-${args.txnId}`,
    backend_redact: () => '$redaction',
  });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  const reads = () => session.calls.filter((c) => c.cmd === 'backend_room_history').length;
  const before = reads();
  await timeline.edit('!r:hs', '$24', { msgtype: 'm.text', body: 'fixed' });
  const reaction = await timeline.react('!r:hs', '$24', '👍');
  await timeline.unreact('!r:hs', reaction);
  await timeline.redact('!r:hs', '$23', 'oops');
  await tick();
  const [edit, react] = session.calls.filter((c) => c.cmd === 'backend_send_event');
  assert.equal(edit.args.content['m.relates_to'].rel_type, 'm.replace');
  assert.equal(edit.args.content['m.new_content'].body, 'fixed');
  assert.equal(react.args.eventType, 'm.reaction');
  assert.equal(react.args.content['m.relates_to'].key, '👍');
  const redactions = session.calls.filter((c) => c.cmd === 'backend_redact');
  assert.deepEqual(
    redactions.map((c) => c.args.eventId),
    [reaction, '$23']
  );
  assert.equal(redactions[1].args.reason, 'oops');
  assert.ok(reads() > before, 'the open room is read again');
});

test('a failed action rejects to the caller', async () => {
  const session = fakeSession({
    backend_redact: () => {
      throw new Error('M_FORBIDDEN: not allowed');
    },
  });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  await assert.rejects(timeline.redact('!r:hs', '$1'), /not allowed/);
});

test('a failed background refresh is kept for the view and cleared by the next success', async () => {
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  const original = session.call.bind(session);
  let down = true;
  session.call = async (cmd, args) => {
    if (down && cmd === 'backend_room_history') throw new Error('network error');
    return original(cmd, args);
  };
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  await tick();
  assert.equal(timeline.getState().lastError.code, 'network');
  assert.match(timeline.getState().lastError.message, /network error/);
  down = false;
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  await tick();
  assert.equal(timeline.getState().lastError, null);
});

test('the answer of a replaced session is not a failure', async () => {
  const session = fakeSession();
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  session.call = async () => {
    throw new Error('stale session: the answer belongs to a replaced session');
  };
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  await tick();
  await tick();
  assert.equal(timeline.getState().lastError, null);
});

test('a session has one shared timeline', () => {
  const session = fakeSession();
  assert.equal(sharedNativeTimeline(session), sharedNativeTimeline(session));
  assert.notEqual(sharedNativeTimeline(session), sharedNativeTimeline(fakeSession()));
});

test('an attachment shows from its uploaded source while it is unconfirmed', async () => {
  const session = fakeSession({ backend_send_event: (args) => `$sent-${args.txnId}` });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  const sending = timeline.sendContent('!r:hs', {
    msgtype: 'm.image',
    body: 'p.png',
    filename: 'p.png',
    info: { w: 4, h: 3, mimetype: 'image/png', size: 9 },
    url: 'mxc://hs/p',
  });
  const echo = timeline.visibleMessages().at(-1);
  assert.equal(echo.msgtype, 'm.image');
  assert.deepEqual(JSON.parse(JSON.stringify(echo.media)), {
    url: 'mxc://hs/p',
    info: { w: 4, h: 3, mimetype: 'image/png', size: 9 },
    filename: 'p.png',
  });
  await sending;
});

test('a thread reply is an echo of its thread, and a sticker goes out as m.sticker with the relation', async () => {
  const session = fakeSession({ backend_send_event: (args) => `$sent-${args.txnId}` });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  const reply = timeline.sendContent(
    '!r:hs',
    { msgtype: 'm.text', body: 'in the thread' },
    { eventId: '$last', threadRootId: '$root', fallback: true }
  );
  const echo = timeline.visibleMessages().at(-1);
  assert.equal(echo.relation.relType, 'm.thread');
  assert.equal(echo.relation.eventId, '$root');
  assert.equal(echo.relation.inReplyTo, '$last');
  assert.equal(echo.relation.isFallingBack, true);
  await reply;

  const sticker = timeline.sendEvent(
    '!r:hs',
    'm.sticker',
    { body: 'wave', url: 'mxc://hs/s', info: { w: 1, h: 1 } },
    'wave',
    { eventId: '$last', threadRootId: '$root', fallback: true }
  );
  const stickerEcho = timeline.visibleMessages().at(-1);
  assert.equal(stickerEcho.eventType, 'm.sticker');
  assert.equal(stickerEcho.media.url, 'mxc://hs/s');
  await sticker;
  const sends = session.calls.filter((c) => c.cmd === 'backend_send_event');
  const last = sends.at(-1);
  assert.equal(last.args.eventType, 'm.sticker');
  assert.equal(last.args.content.url, 'mxc://hs/s');
  assert.equal(last.args.content['m.relates_to'].rel_type, 'm.thread');
  assert.ok(last.args.txnId);
});

test('a sync gap reloads the active timeline and ignores a pre-gap result', async () => {
  const beforeGap = deferred();
  let requests = 0;
  const session = fakeSession({
    backend_room_history: () => {
      requests += 1;
      if (requests === 2) return beforeGap.promise;
      return { messages: [msg(requests === 1 ? '$old' : '$snapshot', 1)], prevBatch: null };
    },
  });
  const timeline = new NativeRoomTimeline(session, 10);
  await timeline.open('!r:hs');
  session.emit({ type: 'sync', roomIds: ['!r:hs'] });
  session.emit({ type: 'sync_gap' });
  await tick();
  assert.deepEqual(ids(timeline.visibleMessages()), ['$snapshot']);

  beforeGap.resolve({ messages: [msg('$stale', 2)], prevBatch: null });
  await tick();
  assert.deepEqual(ids(timeline.visibleMessages()), ['$snapshot']);
  timeline.dispose();
});
