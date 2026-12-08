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
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Map, Set, Error, String },
    { filename }
  );
  return exports;
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const deepEqual = (actual, expected) => assert.deepEqual(plain(actual), plain(expected));
const { loadNativePacks, MAX_GLOBAL_PACK_ROOMS } = load('nativeImagePacks');

const pack = (...shortcodes) => ({
  pack: { display_name: 'P' },
  images: Object.fromEntries(shortcodes.map((s) => [s, { url: `mxc://hs/${s}` }])),
});

const fakeSession = ({ account = {}, state = {}, fail = [] } = {}) => {
  const calls = [];
  return {
    calls,
    async call(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === 'backend_get_account_data') {
        if (fail.includes(args.eventType)) throw new Error('server');
        return account[args.eventType] ?? null;
      }
      if (cmd === 'backend_room_state') {
        if (fail.includes(args.roomId)) throw new Error('not in room');
        const events = state[args.roomId] ?? [];
        return args.stateKey === undefined
          ? events
          : events.filter((e) => e.state_key === args.stateKey);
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
