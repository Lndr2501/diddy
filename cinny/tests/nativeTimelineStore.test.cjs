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
  DEFAULT_ROOM_MESSAGES_LIMIT,
  MAX_ROOM_MESSAGES_LIMIT,
  MIN_ROOM_MESSAGES_LIMIT,
  applyRoomList,
  applyRoomMessages,
  clampRoomMessagesLimit,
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

test('merge: decrypted messages never downgrade to UTD regardless of arrival order or duplicates', () => {
  const locked = message('$1', 100, { utd: true, body: null, msgtype: null });
  const decrypted = message('$1', 100, { utd: false, body: 'hello' });

  // UTD first, decrypted later -> upgrades to plaintext.
  const upgraded = mergeChronologicalMessages([locked], [decrypted]);
  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0].utd, false);
  assert.equal(upgraded[0].body, 'hello');

  // Plaintext already loaded, late UTD snapshot arrives -> plaintext stays.
  const preserved = mergeChronologicalMessages([decrypted], [locked]);
  assert.equal(preserved.length, 1);
  assert.equal(preserved[0].utd, false);
  assert.equal(preserved[0].body, 'hello');

  // Duplicates within existing list: [UTD, plaintext] -> plaintext wins.
  const dedupedExisting = mergeChronologicalMessages([locked, decrypted], []);
  assert.equal(dedupedExisting.length, 1);
  assert.equal(dedupedExisting[0].utd, false);
  assert.equal(dedupedExisting[0].body, 'hello');

  // Duplicates within incoming list: [plaintext, UTD] -> plaintext wins.
  const dedupedIncoming = mergeChronologicalMessages([], [decrypted, locked]);
  assert.equal(dedupedIncoming.length, 1);
  assert.equal(dedupedIncoming[0].utd, false);
  assert.equal(dedupedIncoming[0].body, 'hello');
});

test('merge: replacing an existing event keeps its equal-timestamp position stable', () => {
  const existing = [message('$a', 100, { body: 'old a' }), message('$b', 100)];
  const incoming = [message('$a', 100, { body: 'new a' })];
  const merged = mergeChronologicalMessages(existing, incoming);
  assert.deepEqual(eventIds(merged), ['$a', '$b'], '$a stays before $b after reload');
  assert.equal(merged[0].body, 'new a');
});

test('merge: equal timestamps keep existing before incoming; invalid/negative/null timestamps stay last', () => {
  const existing = [
    message('$x1', null),
    message('$y', 100),
    message('$neg', -5),
    message('$x2', NaN),
  ];
  const incoming = [message('$p', 100), message('$inf', Infinity), message('$ninf', -Infinity)];
  const merged = mergeChronologicalMessages(existing, incoming);
  assert.deepEqual(eventIds(merged), ['$y', '$p', '$x1', '$neg', '$x2', '$inf', '$ninf']);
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

test('messages: a short sync tail keeps hasMore intact while history pages update it', () => {
  const open = switchActiveRoom(createNativeTimelineState(), '!a');
  const full = applyRoomMessages(open, {
    roomId: '!a',
    epoch: open.requestEpoch,
    messages: [message('$1', 100), message('$2', 200), message('$3', 300)],
    requestedLimit: 3,
  });
  assert.equal(full.hasMoreByRoom['!a'], true);

  // Sync tail brings 1 new message; updatesHasMore: false preserves backward pagination.
  const afterTail = applyRoomMessages(full, {
    roomId: '!a',
    epoch: full.requestEpoch,
    messages: [message('$4', 400)],
    requestedLimit: 30,
    updatesHasMore: false,
  });
  assert.deepEqual(eventIds(afterTail.messagesByRoom['!a']), ['$1', '$2', '$3', '$4']);
  assert.equal(afterTail.hasMoreByRoom['!a'], true, 'sync tail does not clobber hasMore');
  assert.equal(afterTail.hasMoreByRoom, full.hasMoreByRoom);
});

test('messages: requestedLimit is clamped to the Rust 1..=100 range', () => {
  assert.equal(MIN_ROOM_MESSAGES_LIMIT, 1);
  assert.equal(DEFAULT_ROOM_MESSAGES_LIMIT, 30);
  assert.equal(MAX_ROOM_MESSAGES_LIMIT, 100);
  assert.equal(clampRoomMessagesLimit(0), 1);
  assert.equal(clampRoomMessagesLimit(-5), 1);
  assert.equal(clampRoomMessagesLimit(200), 100);
  assert.equal(clampRoomMessagesLimit(undefined), 30);
  assert.equal(clampRoomMessagesLimit(NaN), 30);

  const open = switchActiveRoom(createNativeTimelineState(), '!a');
  // requestedLimit 0 clamps to 1 so an empty page is NOT hasMore: true.
  const emptyZero = applyRoomMessages(open, {
    roomId: '!a',
    epoch: open.requestEpoch,
    messages: [],
    requestedLimit: 0,
  });
  assert.equal(emptyZero.hasMoreByRoom['!a'], false);

  // requestedLimit 200 clamps to 100 so a 100-message backend page IS hasMore: true.
  const hundred = Array.from({ length: 100 }, (_, i) => message(`$m${i}`, 1000 + i));
  const fullHundred = applyRoomMessages(open, {
    roomId: '!a',
    epoch: open.requestEpoch,
    messages: hundred,
    requestedLimit: 200,
  });
  assert.equal(fullHundred.hasMoreByRoom['!a'], true);
});

test('room switch guard: rejects stale epochs (including A -> B -> A) and future epochs', () => {
  let state = switchActiveRoom(createNativeTimelineState(), '!a'); // epoch 1
  state = applyRoomMessages(state, {
    roomId: '!a',
    epoch: state.requestEpoch,
    messages: [message('$1', 100)],
    requestedLimit: 3,
  });
  state = switchActiveRoom(state, '!b'); // epoch 2
  const late = applyRoomMessages(state, {
    roomId: '!a',
    epoch: 1,
    messages: [message('$late', 500)],
    requestedLimit: 3,
  });
  assert.equal(late, state, 'the state is handed back unchanged');
  assert.equal(late.messagesByRoom['!a'].length, 1, 'room A keeps only what it had loaded');
  assert.equal(late.messagesByRoom['!b'], undefined, 'room B stays empty');

  // Switch back to !a (epoch 3): an epoch 1 response for !a is still stale.
  const backToA = switchActiveRoom(state, '!a');
  assert.equal(backToA.requestEpoch, 3);
  const lateBackToA = applyRoomMessages(backToA, {
    roomId: '!a',
    epoch: 1,
    messages: [message('$stale-a', 600)],
    requestedLimit: 3,
  });
  assert.equal(lateBackToA, backToA, 'A -> B -> A still drops epoch 1 responses');

  // A future epoch is also rejected for active room responses (and requireActive: false on active room).
  const future = applyRoomMessages(backToA, {
    roomId: '!a',
    epoch: 99,
    messages: [message('$future', 700)],
    requestedLimit: 3,
  });
  assert.equal(future, backToA, 'future epoch is rejected');
  const futureBg = applyRoomMessages(backToA, {
    roomId: '!a',
    epoch: 99,
    requireActive: false,
    messages: [message('$future-bg', 701)],
    requestedLimit: 3,
  });
  assert.equal(futureBg, backToA, 'future epoch on active room is rejected even when requireActive is false');
});

test('prototype safety: room ids like __proto__ and constructor never collide with Object.prototype', () => {
  let state = createNativeTimelineState();
  assert.equal(Object.getPrototypeOf(state.rooms), null);
  assert.equal(Object.getPrototypeOf(state.messagesByRoom), null);
  assert.equal(Object.getPrototypeOf(state.hasMoreByRoom), null);

  state = applyRoomList(state, [room('__proto__'), room('constructor')]);
  assert.equal(Object.getPrototypeOf(state.rooms), null);
  assert.equal(state.rooms.constructor.roomId, 'constructor');

  state = switchActiveRoom(state, 'constructor');
  state = applyRoomMessages(state, {
    roomId: 'constructor',
    epoch: state.requestEpoch,
    messages: [message('$1', 100)],
    requestedLimit: 3,
  });
  assert.equal(Object.getPrototypeOf(state.messagesByRoom), null);
  assert.equal(Object.getPrototypeOf(state.hasMoreByRoom), null);
  assert.deepEqual(eventIds(state.messagesByRoom.constructor), ['$1']);

  state = switchActiveRoom(state, '__proto__');
  state = applyRoomMessages(state, {
    roomId: '__proto__',
    epoch: state.requestEpoch,
    messages: [message('$2', 200)],
    requestedLimit: 3,
  });
  assert.deepEqual(eventIds(state.messagesByRoom['__proto__']), ['$2']);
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

test('local echo: duplicate placeholders or confirmed copies collapse to one confirmed entry', () => {
  const dupLocal = [
    message('$local', 100, { body: 'first' }),
    message('$local', 100, { body: 'second' }),
    message('$other', 200),
  ];
  const fromDupLocal = reconcileLocalEcho(dupLocal, '$local', '$real');
  assert.deepEqual(eventIds(fromDupLocal), ['$real', '$other']);

  const dupBoth = [
    message('$local', 100, { body: 'local' }),
    message('$real', 100, { utd: true, body: null }),
    message('$real', 100, { utd: false, body: 'decrypted real' }),
    message('$other', 200),
  ];
  const fromDupBoth = reconcileLocalEcho(dupBoth, '$local', '$real');
  assert.deepEqual(eventIds(fromDupBoth), ['$real', '$other']);
  assert.equal(fromDupBoth[0].body, 'decrypted real');
  assert.equal(fromDupBoth[0].utd, false);

  const sameIdDups = [
    message('$same', 100, { utd: true, body: null }),
    message('$same', 100, { utd: false, body: 'ok' }),
    message('$other', 200),
  ];
  const collapsedSame = reconcileLocalEcho(sameIdDups, '$same', '$same');
  assert.deepEqual(eventIds(collapsedSame), ['$same', '$other']);
  assert.equal(collapsedSame[0].body, 'ok');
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
