/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Custom emoji and sticker packs on the native session (src/client/nativeImagePacks.ts): the
// personal pack, the room's packs and the rooms enabled for every room, read through the sidecar.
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
    {
      exports,
      require: (id) => load(path.basename(id), cache),
      URL,
      Math,
      Date,
      Map,
      Set,
      Error,
      String,
      Number,
      Array,
      Object,
    },
    { filename }
  );
  return exports;
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const deepEqual = (actual, expected) => assert.deepEqual(plain(actual), plain(expected));
const {
  loadNativePacks,
  loadNativeRoomPacksForRooms,
  loadNativeRoomPack,
  saveNativeRoomPack,
  saveNativeUserPack,
  buildUpdatedGlobalPacksContent,
  parseGlobalPackAddresses,
  saveNativeGlobalPacks,
  canEditNativeRoomPack,
  MAX_GLOBAL_PACK_ROOMS,
} = load('nativeImagePacks');

const pack = (...shortcodes) => ({
  pack: { display_name: 'P' },
  images: Object.fromEntries(shortcodes.map((s) => [s, { url: `mxc://hs/${s}` }])),
});

const fakeSession = ({ account = {}, state = {}, fail = [] } = {}) => {
  const calls = [];
  const accountStore = { ...account };
  return {
    calls,
    accountStore,
    async call(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === 'backend_get_account_data') {
        if (fail.includes(args.eventType)) throw new Error('server');
        return accountStore[args.eventType] ?? null;
      }
      if (cmd === 'backend_set_account_data') {
        accountStore[args.eventType] = args.content;
        return null;
      }
      if (cmd === 'backend_room_state') {
        if (fail.includes(args.roomId)) throw new Error('not in room');
        const events = (state[args.roomId] ?? []).filter(
          (e) => e.type === undefined || e.type === args.eventType
        );
        return args.stateKey === undefined
          ? events
          : events.filter((e) => e.state_key === args.stateKey);
      }
      if (cmd === 'backend_send_state') {
        return '$st1';
      }
      throw new Error(`unexpected ${cmd}`);
    },
  };
};

test('the personal pack comes first, then the room packs', async () => {
  const session = fakeSession({
    account: { 'im.ponies.user_emotes': pack('mine') },
    state: { '!r:hs': [{ state_key: '', content: pack('room') }, { state_key: 'extra', content: pack('more') }] },
  });
  const packs = await loadNativePacks(session, '@me:hs', '!r:hs');
  deepEqual(
    plain(packs.map((p) => [p.id, p.kind])),
    [
      ['@me:hs', 'user'],
      ['!r:hs', 'room'],
      ['!r:hs|extra', 'room'],
    ]
  );
  assert.equal(packs[0].content.images.mine.url, 'mxc://hs/mine');
});

test('packs without images are left out', async () => {
  const session = fakeSession({
    account: { 'im.ponies.user_emotes': { pack: { display_name: 'empty' }, images: {} } },
    state: { '!r:hs': [{ state_key: '', content: {} }] },
  });
  deepEqual(await loadNativePacks(session, '@me:hs', '!r:hs'), []);
});

test('rooms enabled for every room add their packs, once, and a room we cannot read is skipped', async () => {
  const session = fakeSession({
    account: {
      'im.ponies.emote_rooms': {
        rooms: {
          '!g:hs': { '': {} },
          '!r:hs': { '': {} },
          '!gone:hs': { '': {} },
        },
      },
    },
    state: {
      '!r:hs': [{ state_key: '', content: pack('room') }],
      '!g:hs': [{ state_key: '', content: pack('global') }],
    },
    fail: ['!gone:hs'],
  });
  const packs = await loadNativePacks(session, '@me:hs', '!r:hs');
  deepEqual(plain(packs.map((p) => p.id)), ['!r:hs', '!g:hs']);
  const global = session.calls.filter((c) => c.args.roomId === '!g:hs');
  assert.equal(global[0].args.stateKey, '', 'a global pack is read by its state key');
});

test('a failing source never fails the rest', async () => {
  const session = fakeSession({
    account: { 'im.ponies.user_emotes': pack('mine') },
    fail: ['im.ponies.emote_rooms', '!r:hs'],
  });
  const packs = await loadNativePacks(session, '@me:hs', '!r:hs');
  deepEqual(plain(packs.map((p) => p.id)), ['@me:hs']);
});

test('only a bounded number of global rooms is read', async () => {
  const rooms = Object.fromEntries(
    Array.from({ length: MAX_GLOBAL_PACK_ROOMS + 20 }, (_, n) => [`!g${n}:hs`, { '': {} }])
  );
  const session = fakeSession({ account: { 'im.ponies.emote_rooms': { rooms } } });
  await loadNativePacks(session, '@me:hs', '!r:hs');
  const reads = session.calls.filter((c) => c.cmd === 'backend_room_state' && c.args.roomId !== '!r:hs');
  assert.equal(reads.length, MAX_GLOBAL_PACK_ROOMS);
});

test('loadNativeRoomPacksForRooms includes defined packs across rooms and skips deleted ones', async () => {
  const session = fakeSession({
    state: {
      '!a:hs': [
        { state_key: '', content: pack('cat') },
        { state_key: 'empty', content: { pack: { display_name: 'Empty Pack' }, images: {} } },
        { state_key: 'gone', content: {} },
      ],
      '!b:hs': [{ state_key: 'stickers', content: pack('wave') }],
    },
  });
  const packs = await loadNativeRoomPacksForRooms(session, ['!a:hs', '!b:hs']);
  deepEqual(
    packs.map((p) => [p.id, p.roomId, p.stateKey]),
    [
      ['!a:hs', '!a:hs', ''],
      ['!a:hs|empty', '!a:hs', 'empty'],
      ['!b:hs|stickers', '!b:hs', 'stickers'],
    ]
  );
});

test('buildUpdatedGlobalPacksContent and saveNativeGlobalPacks add, remove and prune empty rooms', async () => {
  const updated = buildUpdatedGlobalPacksContent(
    { rooms: { '!a:hs': { '': {}, extra: {} }, '!b:hs': { '': {} } } },
    [{ roomId: '!c:hs', stateKey: '' }],
    [
      { roomId: '!a:hs', stateKey: 'extra' },
      { roomId: '!b:hs', stateKey: '' },
    ]
  );
  deepEqual(updated, {
    rooms: {
      '!a:hs': { '': {} },
      '!c:hs': { '': {} },
    },
  });
  deepEqual(parseGlobalPackAddresses(updated), [
    { roomId: '!a:hs', stateKey: '' },
    { roomId: '!c:hs', stateKey: '' },
  ]);

  const account = { 'im.ponies.emote_rooms': { rooms: { '!a:hs': { '': {} } } } };
  const session = fakeSession({ account });
  await saveNativeGlobalPacks(session, [{ roomId: '!d:hs', stateKey: 's1' }], [{ roomId: '!a:hs', stateKey: '' }]);
  deepEqual(session.accountStore['im.ponies.emote_rooms'], { rooms: { '!d:hs': { s1: {} } } });
});

test('loadNativeRoomPack, saveNativeRoomPack and saveNativeUserPack send expected commands', async () => {
  const account = {};
  const session = fakeSession({
    account,
    state: { '!r:hs': [{ state_key: 'k1', content: pack('hi') }] },
  });
  const loaded = await loadNativeRoomPack(session, '!r:hs', 'k1');
  assert.equal(loaded.id, '!r:hs|k1');
  await saveNativeRoomPack(session, '!r:hs', 'k1', pack('hi', 'bye'));
  const sendState = session.calls.find((c) => c.cmd === 'backend_send_state');
  assert.equal(sendState.args.eventType, 'im.ponies.room_emotes');
  assert.equal(sendState.args.stateKey, 'k1');

  await saveNativeUserPack(session, pack('mine'));
  assert.equal(session.accountStore['im.ponies.user_emotes'].images.mine.url, 'mxc://hs/mine');
});

test('canEditNativeRoomPack checks room power levels and v12 creators', async () => {
  const session = fakeSession({
    state: {
      '!pl:hs': [
        { type: 'm.room.create', state_key: '', sender: '@owner:hs', content: { room_version: '10' } },
        {
          type: 'm.room.power_levels',
          state_key: '',
          content: { users: { '@mod:hs': 50, '@user:hs': 0 }, users_default: 0, state_default: 50 },
        },
      ],
      '!v12:hs': [
        { type: 'm.room.create', state_key: '', sender: '@creator:hs', content: { room_version: '12' } },
        { type: 'm.room.power_levels', state_key: '', content: { users: {}, users_default: 0, state_default: 50 } },
      ],
    },
  });
  assert.equal(await canEditNativeRoomPack(session, '!pl:hs', '@mod:hs'), true);
  assert.equal(await canEditNativeRoomPack(session, '!pl:hs', '@user:hs'), false);
  assert.equal(await canEditNativeRoomPack(session, '!v12:hs', '@creator:hs'), true);
});
