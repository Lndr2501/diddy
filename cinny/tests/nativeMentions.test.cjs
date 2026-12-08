/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Mentions in the native composer (src/client/nativeMentions.ts): who the editor content mentions
// (`m.mentions`) and what the `@` and `#` autocomplete offers.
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
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Map, Set, Error, String },
    { filename }
  );
  return exports;
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const deepEqual = (actual, expected) => assert.deepEqual(plain(actual), plain(expected));
const {
  collectMentions,
  mentionContent,
  searchMembers,
  searchRooms,
  mentionRoomName,
  guessUserId,
  isMentionUserId,
} = load('nativeMentions');

const mention = (id, name) => ({ type: 'mention', id, name, children: [{ text: '' }] });
const para = (...children) => ({ type: 'paragraph', children });

test('mentions are collected once, in order, without ourselves and without code blocks', () => {
  const data = collectMentions(
    [
      para({ text: 'hi ' }, mention('@b:hs', '@b'), { text: ' and ' }, mention('@me:hs', '@me')),
      para(mention('@c:hs', '@c'), mention('@b:hs', '@b')),
      { type: 'code-block', children: [para(mention('@code:hs', '@code'))] },
      para(mention('#room:hs', '#room')),
    ],
    '@me:hs'
  );
  deepEqual(plain(data), { userIds: ['@b:hs', '@c:hs'], room: false });
});

test('@room mentions the room', () => {
  const data = collectMentions([para(mention('!r:hs', '@room'))], '@me:hs');
  deepEqual(plain(data), { userIds: [], room: true });
  deepEqual(plain(mentionContent(data)), { room: true });
});

test('the m.mentions content lists users, adds the answered one once and is empty for nobody', () => {
  deepEqual(plain(mentionContent({ userIds: [], room: false })), {});
  deepEqual(
    plain(mentionContent({ userIds: ['@b:hs'], room: false }, ['@b:hs', '@c:hs'])),
    { user_ids: ['@b:hs', '@c:hs'] }
  );
  deepEqual(
    plain(mentionContent({ userIds: ['@b:hs'], room: true })),
    { user_ids: ['@b:hs'], room: true }
  );
});

const members = [
  { userId: '@alice:hs', displayName: 'Alice Smith', membership: 'join' },
  { userId: '@bob:hs', displayName: 'Bob', membership: 'join' },
  { userId: '@malice:hs', displayName: null, membership: 'join' },
  { userId: '@carol:hs', displayName: 'Carol', membership: 'leave' },
  { userId: '@dave:hs', displayName: 'Dave', membership: 'invite' },
  { userId: '@eve:hs', displayName: 'Eve', membership: 'ban' },
];

test('member search ranks name prefixes first and skips people who left or are banned', () => {
  deepEqual(
    searchMembers(members, 'ali').map((m) => m.userId),
    ['@alice:hs', '@malice:hs']
  );
  deepEqual(
    searchMembers(members, '@bo').map((m) => m.userId),
    ['@bob:hs']
  );
  deepEqual(
    searchMembers(members, 'hs').map((m) => m.userId),
    ['@alice:hs', '@bob:hs', '@malice:hs', '@dave:hs'],
    'a user id match comes last and keeps order'
  );
  deepEqual(searchMembers(members, 'carol'), []);
  assert.equal(searchMembers(members, '').length, 4);
  assert.equal(searchMembers(members, '', 2).length, 2);
});

test('a search is case-insensitive and sees through accents', () => {
  const list = [{ userId: '@jose:hs', displayName: 'José', membership: 'join' }];
  assert.equal(searchMembers(list, 'JOSE').length, 1);
  assert.equal(searchMembers(list, 'josé').length, 1);
});

const rooms = [
  { roomId: '!1:hs', displayName: 'General', canonicalAlias: '#general:hs' },
  { roomId: '!2:hs', displayName: null, name: 'Random', canonicalAlias: null },
  { roomId: '!3:hs', displayName: null, name: null, canonicalAlias: '#ops:hs' },
  { roomId: '!4:hs' },
];

test('room search matches by name or alias and names a room without a name', () => {
  deepEqual(
    searchRooms(rooms, 'gen').map((r) => r.roomId),
    ['!1:hs']
  );
  deepEqual(
    searchRooms(rooms, '#ops').map((r) => r.roomId),
    ['!3:hs']
  );
  deepEqual(
    searchRooms(rooms, 'dom').map((r) => r.roomId),
    ['!2:hs']
  );
  deepEqual(searchRooms(rooms, 'zzz'), []);
  assert.equal(mentionRoomName(rooms[2]), '#ops:hs');
  assert.equal(mentionRoomName(rooms[3]), '!4:hs');
});

test('a typed id nobody matched becomes a user on our own server', () => {
  assert.equal(guessUserId('zed', '@me:example.org'), '@zed:example.org');
  assert.equal(guessUserId('@zed:other.org', '@me:example.org'), '@zed:other.org');
  assert.equal(guessUserId('zed:', '@me:example.org'), '@zed:example.org');
  assert.equal(isMentionUserId('@a:b'), true);
  assert.equal(isMentionUserId('#a:b'), false);
  assert.equal(isMentionUserId('@a'), false);
});
