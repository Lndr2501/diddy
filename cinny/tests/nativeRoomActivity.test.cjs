/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Typing and read markers of the native room view (src/client/nativeRoomActivity.ts): the store
// that follows the sync deltas' ephemeral part, and the rules that put readers on messages.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// The code under test runs in its own realm, so compare structure through JSON.
const same = (actual, expected) =>
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)));

const srcDir = path.join(__dirname, '../src/client');
const sharedCache = new Map();
const load = (name, cache = sharedCache) => {
  if (cache.has(name)) return cache.get(name);
  const filename = path.join(srcDir, `${name}.ts`);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(name, exports);
  vm.runInNewContext(
    compiled,
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Error, Array, Object, Map, Set, WeakMap, Promise, JSON },
    { filename }
  );
  return exports;
};

const { NativeRoomActivity, readersByMessage, sharedNativeActivity, typingNames } =
  load('nativeRoomActivity');

const fakeSession = () => {
  const listeners = new Set();
  return {
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit: (event) => listeners.forEach((fn) => fn(event)),
    count: () => listeners.size,
  };
};
const sync = (ephemeral, extra = {}) => ({ type: 'sync', ephemeral, ...extra });
const receipt = (userId, eventId, ts, over = {}) => ({
  userId,
  eventId,
  ts,
  receiptType: 'm.read',
  ...over,
});

test('typing replaces the room list and is empty by default', () => {
  const session = fakeSession();
  const activity = new NativeRoomActivity(session);
  same([...activity.typingIn('!a:hs')], []);
  const v0 = activity.getVersion();
  session.emit(sync([{ roomId: '!a:hs', typingUserIds: ['@bob:hs', '@eve:hs', '@bob:hs'] }]));
  same([...activity.typingIn('!a:hs')], ['@bob:hs', '@eve:hs']);
  assert.ok(activity.getVersion() > v0);
  // The same list again changes nothing.
  const v1 = activity.getVersion();
  session.emit(sync([{ roomId: '!a:hs', typingUserIds: ['@bob:hs', '@eve:hs'] }]));
  assert.equal(activity.getVersion(), v1);
  session.emit(sync([{ roomId: '!a:hs', typingUserIds: [] }]));
  same([...activity.typingIn('!a:hs')], []);
});

test('only public main-timeline receipts count, the newest wins', () => {
  const session = fakeSession();
  const activity = new NativeRoomActivity(session);
  session.emit(
    sync([
      {
        roomId: '!a:hs',
        receipts: [
          receipt('@bob:hs', '$1', 10),
          receipt('@eve:hs', '$2', 10, { receiptType: 'm.read.private' }),
          receipt('@eve:hs', '$3', 10, { threadId: '$root' }),
          receipt('@kim:hs', '$4', 10, { threadId: 'main' }),
        ],
      },
    ])
  );
  same(
    activity.receiptsIn('!a:hs').map((r) => [r.userId, r.eventId]),
    [
      ['@bob:hs', '$1'],
      ['@kim:hs', '$4'],
    ]
  );
  session.emit(sync([{ roomId: '!a:hs', receipts: [receipt('@bob:hs', '$5', 20)] }]));
  // An older receipt arriving late does not move the marker back.
  session.emit(sync([{ roomId: '!a:hs', receipts: [receipt('@bob:hs', '$0', 5)] }]));
  assert.equal(activity.receiptsIn('!a:hs').find((r) => r.userId === '@bob:hs').eventId, '$5');
});

test('leaving a room and stopping clear what was known', () => {
  const session = fakeSession();
  const activity = new NativeRoomActivity(session);
  session.emit(
    sync([
      { roomId: '!a:hs', typingUserIds: ['@bob:hs'], receipts: [receipt('@bob:hs', '$1', 1)] },
      { roomId: '!b:hs', typingUserIds: ['@eve:hs'] },
    ])
  );
  session.emit(sync(undefined, { leftRoomIds: ['!a:hs'] }));
  same([...activity.typingIn('!a:hs')], []);
  same(activity.receiptsIn('!a:hs'), []);
  same([...activity.typingIn('!b:hs')], ['@eve:hs']);
  session.emit({ type: 'stopped' });
  same([...activity.typingIn('!b:hs')], []);
});

test('listeners hear updates and can unsubscribe; dispose detaches from the session', () => {
  const session = fakeSession();
  const activity = new NativeRoomActivity(session);
  let heard = 0;
  const off = activity.subscribe(() => {
    heard += 1;
  });
  session.emit(sync([{ roomId: '!a:hs', typingUserIds: ['@bob:hs'] }]));
  assert.equal(heard, 1);
  off();
  session.emit(sync([{ roomId: '!a:hs', typingUserIds: [] }]));
  assert.equal(heard, 1);
  activity.dispose();
  assert.equal(session.count(), 0);
});

test('one activity store per session', () => {
  const session = fakeSession();
  assert.equal(sharedNativeActivity(session), sharedNativeActivity(session));
  assert.notEqual(sharedNativeActivity(session), sharedNativeActivity(fakeSession()));
  assert.equal(session.count(), 1);
});

test('typing names leave out ourselves', () => {
  same(
    typingNames(['@me:hs', '@bob:hs'], '@me:hs', (id) => id.slice(1, 4)),
    ['bob']
  );
});

test('readers sit on the newest shown message at or before their receipt', () => {
  const messages = [{ eventId: '$1' }, { eventId: '$react' }, { eventId: '$2' }, { eventId: '$3' }];
  const shown = new Set(['$1', '$2', '$3']);
  const readers = readersByMessage(
    messages,
    shown,
    [
      receipt('@bob:hs', '$react', 2), // not shown: goes on $1
      receipt('@eve:hs', '$2', 1),
      receipt('@me:hs', '$3', 3), // our own is left out
      receipt('@kim:hs', '$unknown', 4), // not loaded
    ],
    '@me:hs'
  );
  same([...readers.entries()], [
    ['$2', ['@eve:hs']],
    ['$1', ['@bob:hs']],
  ]);
});
