/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Native Diddy profile, status, options room and badge helpers (src/client/nativeDiddyProfile.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const srcRoot = path.join(__dirname, '../src');
const resolveTs = (fromFile, specifier) => {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const found = [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find((candidate) =>
    fs.existsSync(candidate)
  );
  if (found) return found;
  throw new Error(`cannot resolve ${specifier} from ${fromFile}`);
};

const loadFile = (filename, cache = new Map()) => {
  if (cache.has(filename)) return cache.get(filename);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(filename, exports);
  vm.runInNewContext(
    compiled,
    {
      exports,
      require: (id) => {
        if (id.startsWith('.')) return loadFile(resolveTs(filename, id), cache);
        throw new Error(`unexpected external require: ${id}`);
      },
      URL,
      Math,
      Date,
      Map,
      Set,
      WeakMap,
      Error,
      String,
      Number,
      Array,
      Object,
      JSON,
      Promise,
      TextEncoder,
    },
    { filename }
  );
  return exports;
};

const mod = loadFile(path.join(srcRoot, 'client/nativeDiddyProfile.ts'));
const plain = (v) => JSON.parse(JSON.stringify(v));

const fakeSession = ({ account = {}, state = {}, members = {}, messages = {}, failCmds = [] } = {}) => {
  const calls = [];
  const accountStore = { ...account };
  const stateStore = JSON.parse(JSON.stringify(state));
  const sentEvents = [];
  return {
    calls,
    accountStore,
    stateStore,
    sentEvents,
    async call(cmd, args = {}) {
      calls.push({ cmd, args });
      if (failCmds.includes(cmd)) throw new Error(`failed ${cmd}`);
      if (cmd === 'backend_get_account_data') {
        return accountStore[args.eventType] ?? null;
      }
      if (cmd === 'backend_set_account_data') {
        accountStore[args.eventType] = args.content;
        return null;
      }
      if (cmd === 'backend_room_state') {
        const list = (stateStore[args.roomId] ?? []).filter(
          (e) =>
            e.type === args.eventType &&
            (args.stateKey === undefined || e.state_key === args.stateKey)
        );
        return list;
      }
      if (cmd === 'backend_send_state') {
        const list = stateStore[args.roomId] ?? [];
        const filtered = list.filter(
          (e) => !(e.type === args.eventType && e.state_key === args.stateKey)
        );
        filtered.push({
          type: args.eventType,
          state_key: args.stateKey,
          content: args.content,
          sender: '@me:hs',
          origin_server_ts: Date.now(),
        });
        stateStore[args.roomId] = filtered;
        return '$st1';
      }
      if (cmd === 'backend_send_event') {
        sentEvents.push(args);
        return '$ev1';
      }
      if (cmd === 'backend_room_members') {
        return members[args.roomId] ?? [{ userId: '@me:hs', membership: 'join', powerLevel: 100 }];
      }
      if (cmd === 'backend_room_messages') {
        return messages[args.roomId] ?? [];
      }
      if (cmd === 'backend_create_room') {
        return '!created:hs';
      }
      throw new Error(`unexpected ${cmd}`);
    },
  };
};

test('writeNativeOwnProfile and readNativeOwnProfile round-trip status and bio via account data', async () => {
  const session = fakeSession();
  const now = () => 1_700_000_000_000;
  await mod.writeNativeOwnProfile(
    session,
    '@me:hs',
    { v: 1, status: 'dnd', bio: 'Hello native' },
    { shareVersion: '1.16.1', now }
  );
  const stored = session.accountStore['app.diddy.my_profile'];
  assert.equal(stored.v, 1);
  assert.equal(stored.ts, 1_700_000_000_000);
  assert.equal(stored.profile.status, 'dnd');
  assert.equal(stored.profile.clientVersion, '1.16.1');

  const read = await mod.readNativeOwnProfile(session, now);
  assert.equal(read.status, 'dnd');
  assert.equal(read.bio, 'Hello native');
  assert.equal(read.clientVersion, '1.16.1');
});

test('patchNativeOwnProfile merges status without wiping existing fields', async () => {
  const now = () => 1_700_000_000_000;
  const session = fakeSession({
    account: {
      'app.diddy.my_profile': {
        v: 1,
        ts: now() - 1000,
        profile: { v: 1, bio: 'Keep me', status: 'online' },
      },
    },
  });
  const next = await mod.patchNativeOwnProfile(session, '@me:hs', { status: 'idle' }, { now });
  assert.equal(next.bio, 'Keep me');
  assert.equal(next.status, 'idle');
  const read = await mod.readNativeOwnProfile(session, now);
  assert.equal(read.bio, 'Keep me');
  assert.equal(read.status, 'idle');
});

test('writeNativeOwnProfile writes to options rooms (state mode and message mode fallback)', async () => {
  const now = () => 1_700_000_000_000;
  const session = fakeSession();
  const rooms = [
    { roomId: '!opt:hs', name: 'Diddy Options', encrypted: false, isMarker: true, isLight: false, mode: 'state' },
    { roomId: '!enc:hs', name: 'Enc', encrypted: true, isMarker: false, isLight: true, mode: 'message' },
  ];
  await mod.writeNativeOwnProfile(
    session,
    '@me:hs',
    { v: 1, status: 'invisible' },
    { optionsRooms: rooms, now }
  );
  const stateWrites = session.calls.filter((c) => c.cmd === 'backend_send_state');
  assert.equal(stateWrites.length, 1);
  assert.equal(stateWrites[0].args.roomId, '!opt:hs');
  assert.equal(stateWrites[0].args.stateKey, '@me:hs');
  assert.equal(session.sentEvents.length, 1);
  assert.equal(session.sentEvents[0].roomId, '!enc:hs');
  assert.equal(session.sentEvents[0].content['app.diddy.key'], '@me:hs');
});

test('detectNativeOptionsRooms finds marked and light rooms and skips spaces', async () => {
  const session = fakeSession({
    state: {
      '!opt:hs': [{ type: 'app.diddy.options', state_key: '', content: { v: 1 } }],
    },
  });
  const rooms = [
    { roomId: '!space:hs', name: 'Team', isSpace: true, encrypted: false },
    { roomId: '!opt:hs', name: 'Diddy Options', isSpace: false, encrypted: false },
    { roomId: '!light:hs', name: 'General', isSpace: false, encrypted: true },
    { roomId: '!other:hs', name: 'Random', isSpace: false, encrypted: false },
  ];
  const found = await mod.detectNativeOptionsRooms(session, rooms, ['!light:hs']);
  assert.deepEqual(
    plain(found.map((r) => [r.roomId, r.mode])),
    [
      ['!light:hs', 'message'],
      ['!opt:hs', 'state'],
    ]
  );
});

test('createNativeCustomBadge, awardNativeBadge, loadNativeDiddySnapshot and revokeNativeBadge', async () => {
  const now = () => Date.now();
  const session = fakeSession({
    state: {
      '!opt:hs': [{ type: 'app.diddy.options', state_key: '', content: { v: 1 }, sender: '@me:hs', origin_server_ts: now() - 5000 }],
    },
  });
  const rooms = [{ roomId: '!opt:hs', name: 'Diddy Options', isSpace: false, encrypted: false }];
  const optionsRooms = await mod.detectNativeOptionsRooms(session, rooms, []);
  const id = await mod.createNativeCustomBadge(session, '@me:hs', optionsRooms, {
    name: 'Rustacean',
    emoji: '🦀',
    color: '#F08A3C',
  });
  await mod.awardNativeBadge(session, '@me:hs', optionsRooms, id, '@me:hs');
  await mod.awardNativeBadge(session, '@me:hs', optionsRooms, 'g.star', '@me:hs');

  const snap = await mod.loadNativeDiddySnapshot(session, '@me:hs', rooms, [], now);
  assert.ok(snap.allBadgeDefs.some((b) => b.id === id && b.name === 'Rustacean'));
  const mine = snap.awardedByUser['@me:hs'] ?? [];
  assert.ok(mine.some((b) => b.id === id));
  assert.ok(mine.some((b) => b.id === 'g.star'));

  await mod.revokeNativeBadge(session, optionsRooms, id, '@me:hs');
  const after = await mod.loadNativeDiddySnapshot(session, '@me:hs', rooms, [], now);
  assert.ok(!(after.awardedByUser['@me:hs'] ?? []).some((b) => b.id === id));
});

test('adoptNativeOptionsRoom updates power levels, sets marker and tags topic', async () => {
  const session = fakeSession({
    state: {
      '!r:hs': [
        { type: 'm.room.power_levels', state_key: '', content: { users_default: 0, events: {} } },
        { type: 'm.room.topic', state_key: '', content: { topic: 'Team chat' } },
      ],
    },
  });
  await mod.adoptNativeOptionsRoom(session, '!r:hs', true);
  const pl = session.stateStore['!r:hs'].find((e) => e.type === 'm.room.power_levels');
  assert.equal(pl.content.events['app.diddy.profile'], 0);
  assert.equal(pl.content.events['app.diddy.badge'], 100);
  assert.ok(session.stateStore['!r:hs'].some((e) => e.type === 'app.diddy.options'));
  const topic = session.stateStore['!r:hs'].find((e) => e.type === 'm.room.topic');
  assert.ok(topic.content.topic.includes('[diddy-options]'));
});
