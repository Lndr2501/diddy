// Native timeline state and the room-switch guard (src/client/nativeTimelineStore.ts,
// issue #297): the chronological merge and its dedupe, the upgrade of an event
// that arrives decrypted, timestamp stability, the epoch guard against stale
// and wrong-room responses, the hasMore flag, the sync-delta refresh filter
// and the reconciliation of a locally sent message.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/client/nativeTimelineStore.ts');
const source = fs.readFileSync(filename, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod }, { filename });
const {
  applyRoomList,
  applyRoomMessages,
  createNativeTimelineState,
  mergeChronologicalMessages,
  reconcileLocalEcho,
  roomsNeedingRefresh,
  switchActiveRoom,
} = mod;

// The module runs in its own VM realm, so the arrays it returns carry another
// prototype than the ones here, and `assert.deepEqual` compares prototypes.
// Everything is copied into this realm before it is compared.
const copy = (value) => [...value];
const eventIds = (messages) => copy(messages).map((message) => message.eventId);

const message = (eventId, timestampMs, extra = {}) => ({
  eventId,
  sender: '@alice:example.org',
  eventType: 'm.room.message',
  msgtype: 'm.text',
  body: `message ${eventId}`,
  timestampMs,
  utd: false,
  ...extra,
});

const room = (roomId, extra = {}) => ({
  roomId,
  name: roomId,
  topic: null,
  encrypted: false,
  ...extra,
});

test('merge: chronological oldest first, one copy per event id, inputs untouched', () => {
  const existing = [message('$b', 200), message('$a', 100)];
  const incoming = [message('$c', 150), message('$b', 200, { body: 'newer copy' })];
  const merged = mergeChronologicalMessages(existing, incoming);
  assert.deepEqual(eventIds(merged), ['$a', '$c', '$b']);
  assert.equal(merged[2].body, 'newer copy', 'the incoming copy replaces the existing one');
  assert.deepEqual(eventIds(existing), ['$b', '$a'], 'the existing list keeps its order');
  assert.deepEqual(eventIds(incoming), ['$c', '$b'], 'the incoming list keeps its order');
});

test('merge: an event that arrives decrypted replaces its undecryptable copy', () => {
  const locked = message('$1', 100, { utd: true, body: null, msgtype: null });
  const decrypted = message('$1', 100, { utd: false, body: 'hello' });
  const merged = mergeChronologicalMessages([locked], [decrypted]);
  assert.equal(merged.length, 1, 'the event stays a single entry');
  assert.equal(merged[0].eventId, '$1');
  assert.equal(merged[0].utd, false);
  assert.equal(merged[0].body, 'hello');
});

test('merge: equal timestamps keep existing before incoming, undated events stay last', () => {
  const existing = [message('$x1', null), message('$y', 100), message('$x2', null)];
  const incoming = [message('$p', 100), message('$q', null)];
  const merged = mergeChronologicalMessages(existing, incoming);
  assert.deepEqual(eventIds(merged), ['$y', '$p', '$x1', '$x2', '$q']);
});

test('room list: replacing it drops the rooms that left', () => {
  let state = createNativeTimelineState();
  state = applyRoomList(state, [room('!a'), room('!b')]);
  assert.deepEqual(Object.keys(state.rooms), ['!a', '!b']);
  const next = applyRoomList(state, [room('!b', { name: 'renamed' })]);
  assert.deepEqual(Object.keys(next.rooms), ['!b']);
  assert.equal(next.rooms['!b'].name, 'renamed');
  assert.deepEqual(Object.keys(state.rooms), ['!a', '!b'], 'the previous list is untouched');
});

test('room switch: bumps the epoch by one and keeps the loaded state', () => {
  const empty = createNativeTimelineState();
  assert.equal(empty.activeRoomId, null);
  assert.equal(empty.requestEpoch, 0);
  let state = applyRoomList(empty, [room('!a'), room('!b')]);
  state = switchActiveRoom(state, '!a');
  assert.equal(state.activeRoomId, '!a');
  assert.equal(state.requestEpoch, 1);
  const switched = switchActiveRoom(state, '!b');
  assert.equal(switched.activeRoomId, '!b');
  assert.equal(switched.requestEpoch, 2, 'every switch bumps the epoch');
  assert.deepEqual(Object.keys(switched.rooms), ['!a', '!b'], 'the room list survives a switch');
  assert.equal(state.requestEpoch, 1, 'the state before the switch is untouched');
  const closed = switchActiveRoom(switched, null);
  assert.equal(closed.activeRoomId, null);
  assert.equal(closed.requestEpoch, 3);
});

test('messages: a response is merged and hasMore follows the page size', () => {
  const open = switchActiveRoom(createNativeTimelineState(), '!a');
  const full = applyRoomMessages(open, {
    roomId: '!a',
    epoch: open.requestEpoch,
    messages: [message('$1', 100), message('$2', 200), message('$3', 300)],
    requestedLimit: 3,
  });
  assert.deepEqual(eventIds(full.messagesByRoom['!a']), ['$1', '$2', '$3']);
  assert.equal(full.hasMoreByRoom['!a'], true, 'a full page means there is more history');

  const partial = applyRoomMessages(full, {
    roomId: '!a',
    epoch: full.requestEpoch,
    messages: [message('$4', 400)],
    requestedLimit: 3,
  });
  assert.deepEqual(eventIds(partial.messagesByRoom['!a']), ['$1', '$2', '$3', '$4']);
  assert.equal(partial.hasMoreByRoom['!a'], false, 'a short page ends the history');

  const empty = applyRoomMessages(partial, {
    roomId: '!a',
    epoch: partial.requestEpoch,
    messages: [],
    requestedLimit: 3,
  });
  assert.deepEqual(eventIds(empty.messagesByRoom['!a']), ['$1', '$2', '$3', '$4']);
  assert.equal(empty.hasMoreByRoom['!a'], false);
});

test('messages: paging backwards merges into what is already loaded', () => {
  let state = switchActiveRoom(createNativeTimelineState(), '!a');
  state = applyRoomMessages(state, {
    roomId: '!a',
    epoch: state.requestEpoch,
    messages: [message('$3', 300)],
    requestedLimit: 3,
  });
  const older = applyRoomMessages(state, {
    roomId: '!a',
    epoch: state.requestEpoch,
    messages: [message('$1', 100), message('$2', 200)],
    requestedLimit: 3,
  });
  assert.deepEqual(eventIds(older.messagesByRoom['!a']), ['$1', '$2', '$3']);
  assert.equal(older.hasMoreByRoom['!a'], false);
});

test('room switch guard: a response sent before the switch is stale', () => {
  let state = switchActiveRoom(createNativeTimelineState(), '!a');
  state = applyRoomMessages(state, {
    roomId: '!a',
    epoch: state.requestEpoch,
    messages: [message('$1', 100)],
    requestedLimit: 3,
  });
  state = switchActiveRoom(state, '!b');
  const late = applyRoomMessages(state, {
    roomId: '!a',
    epoch: 1,
    messages: [message('$late', 500)],
    requestedLimit: 3,
  });
  assert.equal(late, state, 'the state is handed back unchanged');
  assert.equal(late.messagesByRoom['!a'].length, 1, 'room A keeps only what it had loaded');
  assert.equal(late.messagesByRoom['!b'], undefined, 'room B stays empty');
});

test('room switch guard: a response for another room is ignored', () => {
  const state = switchActiveRoom(createNativeTimelineState(), '!a');
  const ignored = applyRoomMessages(state, {
    roomId: '!b',
    epoch: state.requestEpoch,
    messages: [message('$1', 100)],
    requestedLimit: 3,
  });
  assert.equal(ignored, state);
  assert.equal(ignored.messagesByRoom['!b'], undefined);
  const accepted = applyRoomMessages(state, {
    roomId: '!a',
    epoch: state.requestEpoch,
    messages: [message('$1', 100)],
    requestedLimit: 3,
  });
  assert.deepEqual(eventIds(accepted.messagesByRoom['!a']), ['$1']);
});

test('room switch guard: a background prefetch fills another room despite its epoch', () => {
  let state = switchActiveRoom(createNativeTimelineState(), '!a');
  state = switchActiveRoom(state, '!b'); // epoch 2, the prefetch below is older
  const prefetched = applyRoomMessages(state, {
    roomId: '!c',
    epoch: 1,
    requireActive: false,
    messages: [message('$1', 100)],
    requestedLimit: 3,
  });
  assert.notEqual(prefetched, state, 'the cache of room C is filled');
  assert.deepEqual(eventIds(prefetched.messagesByRoom['!c']), ['$1']);
  assert.equal(prefetched.hasMoreByRoom['!c'], false);
  // A background response for the room that is open is still epoch-guarded.
  const active = applyRoomMessages(state, {
    roomId: '!b',
    epoch: 1,
    requireActive: false,
    messages: [message('$2', 200)],
    requestedLimit: 3,
  });
  assert.equal(active, state);
});

test('sync delta: only rooms with new events or a truncated timeline are refreshed', () => {
  const delta = {
    nextBatch: 'b2',
    rooms: [
      { roomId: '!a', newEvents: 2, limited: false },
      { roomId: '!b', newEvents: 0, limited: false },
      { roomId: '!c', newEvents: 0, limited: true },
      { roomId: '!a', newEvents: 1, limited: false },
      { roomId: '!d', newEvents: 0, limited: false },
    ],
  };
  assert.deepEqual(copy(roomsNeedingRefresh(delta)), ['!a', '!c'], 'once per room, in order');
  assert.deepEqual(copy(roomsNeedingRefresh({ nextBatch: 'b3', rooms: [] })), []);
  assert.deepEqual(copy(roomsNeedingRefresh({ nextBatch: 'b4' })), [], 'a delta without rooms');
  assert.deepEqual(
    copy(roomsNeedingRefresh({ rooms: [{ roomId: '!e', newEvents: 0, limited: true }] })),
    ['!e']
  );
});

test('local echo: the placeholder takes the confirmed event id', () => {
  const messages = [message('$local', 100, { body: 'hi' }), message('$other', 200)];
  const reconciled = reconcileLocalEcho(messages, '$local', '$real');
  assert.deepEqual(eventIds(reconciled), ['$real', '$other']);
  assert.equal(reconciled[0].body, 'hi', 'the placeholder keeps its content');
  assert.deepEqual(eventIds(messages), ['$local', '$other'], 'the input list is untouched');
  assert.equal(messages[0].eventId, '$local');
});

test('local echo: an event that already arrived drops the placeholder', () => {
  const messages = [
    message('$real', 100, { body: 'hi' }),
    message('$local', 100, { body: 'hi' }),
    message('$other', 200),
  ];
  const reconciled = reconcileLocalEcho(messages, '$local', '$real');
  assert.deepEqual(eventIds(reconciled), ['$real', '$other'], 'no duplicate of the message');
  assert.deepEqual(eventIds(messages), ['$real', '$local', '$other'], 'the input is untouched');
});

test('local echo: a list without the placeholder is returned as it is', () => {
  const messages = [message('$real', 100)];
  const reconciled = reconcileLocalEcho(messages, '$local', '$real');
  assert.deepEqual(eventIds(reconciled), ['$real']);
  assert.notEqual(reconciled, messages);
});

test('the store needs no SDK: a type-only import and nothing else', () => {
  assert.equal(/from '(matrix-js-sdk|react)'/.test(source), false);
  assert.equal(compiled.includes('require('), false, 'the type import is erased at runtime');
  const state = createNativeTimelineState();
  assert.deepEqual(Object.keys(state).sort(), [
    'activeRoomId',
    'hasMoreByRoom',
    'messagesByRoom',
    'nextBatch',
    'requestEpoch',
    'rooms',
  ]);
});
