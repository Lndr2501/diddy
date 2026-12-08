/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Search, public room directory, user directory and own profile on the native session
// (src/client/nativeDirectory.ts) against a fake sidecar.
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
      URL, Math, Date, Map, Set, Error, TextEncoder, RegExp, Uint8Array, Promise, console,
      btoa: (text) => Buffer.from(text, 'binary').toString('base64'),
    },
    { filename: file }
  );
  return exports;
};
const loaded = load(path.join(root, 'client/nativeDirectory.ts'));
// Arrays made inside the vm context are not the host's: plain copies compare as values.
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const dir = Object.fromEntries(
  Object.entries(loaded).map(([name, fn]) => [
    name,
    typeof fn === 'function'
      ? (...args) => {
          const out = fn(...args);
          return out && typeof out.then === 'function' ? (async () => plain(await out))() : plain(out);
        }
      : fn,
  ])
);

const hit = (roomId, eventId, extra = {}) => ({
  rank: null,
  roomId,
  eventId,
  originalEventId: eventId,
  edited: false,
  sender: '@a:hs',
  eventType: 'm.room.message',
  timestampMs: 1,
  msgtype: 'm.text',
  body: eventId,
  formattedBody: null,
  event: {},
  ...extra,
});
const fake = (handlers) => {
  const calls = [];
  return {
    calls,
    async call(cmd, args = {}) {
      calls.push({ cmd, args: JSON.parse(JSON.stringify(args)) });
      if (!handlers[cmd]) throw new Error(`unexpected ${cmd}`);
      return handlers[cmd](args);
    },
  };
};

test('a search sends the trimmed term, the rooms and the page token, and leaves empty lists out', async () => {
  const session = fake({ backend_search_messages: () => ({ results: [], nextBatch: null }) });
  await dir.searchNativeMessages(session, { term: '  hello  ', roomIds: [], senders: [] });
  await dir.searchNativeMessages(session, {
    term: 'x', roomIds: ['!a:hs'], order: 'rank', limit: 5, nextBatch: 't1',
  });
  assert.deepEqual(session.calls[0].args, { term: 'hello' });
  assert.deepEqual(session.calls[1].args, {
    term: 'x', roomIds: ['!a:hs'], orderBy: 'rank', limit: 5, nextBatch: 't1',
  });
});

test('hits group by room, an edit and its original count once, a repeated page adds nothing', () => {
  const seen = new Set();
  const first = dir.groupSearchHits(
    [hit('!a:hs', '$1'), hit('!b:hs', '$2'), hit('!a:hs', '$3'), hit('!a:hs', '$4', { originalEventId: '$1', edited: true })],
    seen
  );
  assert.deepEqual(first.map((g) => [g.roomId, g.hits.map((h) => h.eventId)]), [
    ['!a:hs', ['$1', '$3']],
    ['!b:hs', ['$2']],
  ]);
  const again = dir.groupSearchHits([hit('!a:hs', '$3'), hit('!c:hs', '$5')], seen);
  assert.deepEqual(again.map((g) => g.roomId), ['!c:hs']);
  const merged = dir.appendSearchGroups(first, [{ roomId: '!b:hs', hits: [hit('!b:hs', '$6')] }, ...again]);
  assert.deepEqual(merged.map((g) => [g.roomId, g.hits.length]), [['!a:hs', 2], ['!b:hs', 2], ['!c:hs', 1]]);
  assert.equal(first[1].hits.length, 1, 'the earlier groups stay untouched');
});

test('only rooms the server can read are searched, and the encrypted ones are counted', () => {
  const rooms = [
    { roomId: '!a:hs', encrypted: false },
    { roomId: '!b:hs', encrypted: true },
    { roomId: '!c:hs', encrypted: false },
  ];
  assert.deepEqual(dir.searchableRoomIds(rooms), { roomIds: ['!a:hs', '!c:hs'], encrypted: 1 });
  assert.deepEqual(dir.searchableRoomIds(rooms, new Set(['!b:hs', '!c:hs'])), { roomIds: ['!c:hs'], encrypted: 1 });
});

test('highlights mark every word, longest first, ignoring case and regex characters', () => {
  assert.deepEqual(dir.highlightParts('Hello big World (x)', ['world', '(x)']), [
    { text: 'Hello big ', match: false },
    { text: 'World', match: true },
    { text: ' ', match: false },
    { text: '(x)', match: true },
  ]);
  assert.deepEqual(dir.highlightParts('plain', []), [{ text: 'plain', match: false }]);
  assert.deepEqual(dir.highlightParts('', ['a']), [{ text: '', match: false }]);
});

test('server names are cleaned, anything else asks the own server', () => {
  assert.equal(dir.normalizeServerName(' https://matrix.org/ '), 'matrix.org');
  assert.equal(dir.normalizeServerName('example.com:8448'), 'example.com:8448');
  assert.equal(dir.normalizeServerName(''), undefined);
  assert.equal(dir.normalizeServerName('bad server'), undefined);
  assert.equal(dir.normalizeServerName('@u:matrix.org'), undefined);
});

test('the directory call carries server, filter and page token', async () => {
  const session = fake({ backend_public_rooms: () => ({ chunk: [], nextBatch: null }) });
  await dir.fetchNativePublicRooms(session, { server: 'matrix.org', filter: ' rust ', limit: 30 }, 'p2');
  await dir.fetchNativePublicRooms(session, { server: '', filter: '  ' });
  assert.deepEqual(session.calls[0].args, { server: 'matrix.org', filter: 'rust', since: 'p2', limit: 30 });
  assert.deepEqual(session.calls[1].args, {});
});

test('directory pages merge without doubles; join by alias when there is one', () => {
  const room = (roomId, extra = {}) => ({
    roomId, name: null, topic: null, canonicalAlias: null, avatarUrl: null, numJoinedMembers: 1,
    worldReadable: false, guestCanJoin: false, joinRule: 'public', roomType: null, ...extra,
  });
  const merged = dir.mergePublicRooms([room('!a:hs')], [room('!a:hs'), room('!b:hs', { canonicalAlias: '#b:hs', name: ' B ' })]);
  assert.deepEqual(merged.map((r) => r.roomId), ['!a:hs', '!b:hs']);
  assert.equal(dir.publicRoomJoinTarget(merged[1]), '#b:hs');
  assert.equal(dir.publicRoomJoinTarget(merged[0]), '!a:hs');
  assert.equal(dir.publicRoomTitle(merged[1]), 'B');
  assert.equal(dir.publicRoomTitle(merged[0]), '!a:hs');
  assert.equal(dir.publicRoomJoinable(room('!c:hs', { joinRule: 'invite' })), false);
  assert.equal(dir.publicRoomJoinable(room('!c:hs')), true);
});

test('user search skips short terms and puts a typed full id first', async () => {
  const session = fake({
    backend_search_users: () => ({
      results: [
        { userId: '@bob:hs', displayName: 'Bob', avatarUrl: null },
        { userId: '@me:hs', displayName: 'Me', avatarUrl: null },
      ],
      limited: false,
    }),
  });
  assert.deepEqual(await dir.searchNativeUsers(session, ' b '), []);
  assert.equal(session.calls.length, 0);
  const found = await dir.searchNativeUsers(session, ' bob ', 5);
  assert.deepEqual(session.calls[0].args, { term: 'bob', limit: 5 });
  assert.deepEqual(
    dir.userSuggestions('bob', found, new Set(['@me:hs'])).map((u) => u.userId),
    ['@bob:hs']
  );
  assert.deepEqual(
    dir.userSuggestions('@zed:other.org', found).map((u) => u.userId),
    ['@zed:other.org', '@bob:hs', '@me:hs']
  );
  assert.deepEqual(
    dir.userSuggestions('@bob:hs', found).map((u) => [u.userId, u.displayName]),
    [['@bob:hs', 'Bob'], ['@me:hs', 'Me']]
  );
});

test('a display name is trimmed, checked and saved alone', async () => {
  const session = fake({ backend_set_profile: () => null });
  assert.equal(await dir.setNativeDisplayName(session, '  Ada  '), 'Ada');
  assert.deepEqual(session.calls[0].args, { displayName: 'Ada' });
  await assert.rejects(dir.setNativeDisplayName(session, '   '), /Enter a name/);
  await assert.rejects(dir.setNativeDisplayName(session, 'ä'.repeat(129)), /too long/);
  assert.equal(dir.displayNameProblem('ä'.repeat(128)), undefined);
  assert.equal(session.calls.length, 1);
});

test('an avatar is checked, uploaded unchanged, then set; removing sends null', async () => {
  const session = fake({
    backend_media_upload_begin: () => ({ handle: 7, size: 3 }),
    backend_media_upload_append: () => 3,
    backend_media_upload_finish: () => ({ url: 'mxc://hs/abc' }),
    backend_set_profile: () => null,
  });
  const file = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/gif' });
  assert.equal(await dir.uploadNativeProfileAvatar(session, file), 'mxc://hs/abc');
  assert.deepEqual(session.calls.map((c) => c.cmd), [
    'backend_media_upload_begin', 'backend_media_upload_append', 'backend_media_upload_finish', 'backend_set_profile',
  ]);
  assert.equal(session.calls[0].args.mimetype, 'image/gif');
  assert.deepEqual(session.calls[2].args, { handle: 7, encrypt: false });
  assert.deepEqual(session.calls[3].args, { avatarUrl: 'mxc://hs/abc' });
  await assert.rejects(dir.uploadNativeProfileAvatar(session, new Blob(['x'], { type: 'text/plain' })), /PNG, JPG/);
  await assert.rejects(dir.uploadNativeProfileAvatar(session, file, 2), /at most/);
  assert.equal(session.calls.length, 4, 'a refused file never reaches the server');
  await dir.removeNativeProfileAvatar(session);
  assert.deepEqual(session.calls[4].args, { avatarUrl: null });
});

test('a failing call comes back as a native error', async () => {
  const session = fake({ backend_get_profile: () => { throw 'M_NOT_FOUND: no profile'; } });
  await assert.rejects(dir.getNativeProfile(session, '@x:hs'), (error) => error instanceof Error && /no profile/.test(error.message));
});

test('the rooms of a space include those of its subspaces, once, and no spaces', () => {
  const roomsById = {
    '!s:hs': { isSpace: true }, '!sub:hs': { isSpace: true },
    '!a:hs': { isSpace: false }, '!b:hs': {}, '!c:hs': { isSpace: false },
  };
  const children = {
    '!s:hs': [{ roomId: '!a:hs' }, { roomId: '!sub:hs' }, { roomId: '!left:hs' }],
    '!sub:hs': [{ roomId: '!b:hs' }, { roomId: '!a:hs' }, { roomId: '!s:hs' }],
  };
  assert.deepEqual(dir.spaceDescendantRoomIds('!s:hs', children, roomsById), ['!a:hs', '!b:hs']);
  assert.deepEqual(dir.spaceDescendantRoomIds('!none:hs', children, roomsById), []);
});
