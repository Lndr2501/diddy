/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Native Inbox -> Notifications logic (src/client/nativeInboxNotifications.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.join(__dirname, '../src');
const load = (file, cache = new Map()) => {
  if (cache.has(file)) return cache.get(file);
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(file, exports);
  vm.runInNewContext(
    compiled,
    {
      exports,
      require: (id) => load(path.resolve(path.dirname(file), `${id}.ts`), cache),
      URL, Math, Date, Map, Set, Error, RegExp, Promise, console,
    },
    { filename: file }
  );
  return exports;
};

const loaded = load(path.join(root, 'client/nativeInboxNotifications.ts'));
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const api = Object.fromEntries(
  Object.entries(loaded).map(([name, fn]) => [
    name,
    typeof fn === 'function'
      ? (...args) => {
          const out = fn(...args);
          return out && typeof out.then === 'function'
            ? (async () => plain(await out))()
            : plain(out);
        }
      : fn,
  ])
);

const notif = (roomId, eventId, actions = ['notify']) => ({
  roomId,
  read: false,
  ts: 1000,
  actions,
  event: {
    eventId,
    sender: '@kim:hs',
    eventType: 'm.room.message',
    msgtype: 'm.text',
    body: eventId,
    timestampMs: 1000,
    utd: false,
  },
});

test('fetchNativeNotifications forwards pagination, limit, and highlight filter', async () => {
  const calls = [];
  const session = {
    async call(cmd, args) {
      calls.push({ cmd, args: JSON.parse(JSON.stringify(args)) });
      return { notifications: [], nextToken: null };
    },
  };
  await api.fetchNativeNotifications(session, {});
  await api.fetchNativeNotifications(session, { from: 'tok2', limit: 24, only: 'highlight' });
  assert.deepEqual(calls[0], { cmd: 'backend_notifications', args: {} });
  assert.deepEqual(calls[1], {
    cmd: 'backend_notifications',
    args: { from: 'tok2', limit: 24, only: 'highlight' },
  });
});

test('groupNativeNotifications filters to joined rooms, groups consecutive rooms, and deduplicates', () => {
  const allowed = new Set(['!a:hs', '!b:hs']);
  const seen = new Set();
  const page1 = api.groupNativeNotifications(
    [
      notif('!a:hs', '$1'),
      notif('!a:hs', '$2'),
      notif('!left:hs', '$x'),
      notif('!b:hs', '$3'),
      notif('!a:hs', '$4'),
    ],
    allowed,
    seen
  );
  assert.deepEqual(
    page1.map((g) => [g.roomId, g.notifications.map((n) => n.event.eventId)]),
    [
      ['!a:hs', ['$1', '$2']],
      ['!b:hs', ['$3']],
      ['!a:hs', ['$4']],
    ]
  );

  const page2 = api.groupNativeNotifications(
    [notif('!a:hs', '$4'), notif('!a:hs', '$5'), notif('!b:hs', '$6')],
    allowed,
    seen
  );
  const merged = api.appendNotificationGroups(page1, page2);
  assert.deepEqual(
    merged.map((g) => [g.roomId, g.notifications.map((n) => n.event.eventId)]),
    [
      ['!a:hs', ['$1', '$2']],
      ['!b:hs', ['$3']],
      ['!a:hs', ['$4', '$5']],
      ['!b:hs', ['$6']],
    ]
  );
  assert.equal(page1[2].notifications.length, 1, 'earlier page groups are not mutated');
});

test('notificationHasHighlight and isNotificationsUnsupportedError classify correctly', () => {
  assert.equal(api.notificationHasHighlight(notif('!a:hs', '$1', ['notify'])), false);
  assert.equal(
    api.notificationHasHighlight(notif('!a:hs', '$1', ['notify', { set_tweak: 'highlight' }])),
    true
  );
  assert.equal(
    api.notificationHasHighlight(
      notif('!a:hs', '$1', ['notify', { set_tweak: 'highlight', value: false }])
    ),
    false
  );
  assert.equal(api.isNotificationsUnsupportedError('unknown command: backend_notifications'), true);
  assert.equal(api.isNotificationsUnsupportedError('network error'), false);
});
