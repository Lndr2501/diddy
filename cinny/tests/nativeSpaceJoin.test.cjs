/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Native Space Lobby "Join All Rooms" and "Auto-Join Rooms" (src/client/nativeSpaceJoin.ts).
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
      URL,
      Math,
      Date,
      Map,
      Set,
      Error,
      RegExp,
      Promise,
      console,
      JSON,
      Object,
      Array,
      String,
      window: undefined,
    },
    { filename: file }
  );
  return exports;
};

const api = load(path.join(root, 'client/nativeSpaceJoin.ts'));

// Objects built by the sandboxed module have another realm's prototypes: compare plain copies.
const same = (actual, expected) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
const backendError = load(path.join(root, 'client/nativeBackendError.ts'));

const room = (roomId, extra = {}) => ({
  roomId,
  name: roomId,
  topic: null,
  canonicalAlias: null,
  avatarUrl: null,
  numJoinedMembers: 1,
  worldReadable: false,
  guestCanJoin: false,
  joinRule: 'restricted',
  roomType: null,
  childrenState: [],
  ...extra,
});

/** A fake sidecar: `pages` are answered in order for `backend_space_hierarchy`. */
const fakeSession = (pages) => {
  const calls = [];
  let next = 0;
  return {
    calls,
    call: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd !== 'backend_space_hierarchy') throw new Error(`unexpected ${cmd}`);
      const page = pages[next];
      next += 1;
      if (page instanceof Error) throw page;
      return page;
    },
  };
};

/** A fake room list store that records joins and fails for the rooms in `failing`. */
const fakeJoiner = (failing = new Set()) => {
  const joins = [];
  return {
    joins,
    joinRoom: async (roomId, via = []) => {
      joins.push({ roomId, via });
      if (failing.has(roomId)) throw new Error('forbidden');
      return roomId;
    },
  };
};

/** In-memory localStorage stand-in. */
const fakeStorage = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, value),
    dump: () => Object.fromEntries(data),
  };
};

test('joinable rooms are the public, restricted and knock-restricted ones that are not joined', () => {
  const rooms = [
    room('!a', { joinRule: 'public' }),
    room('!b', { joinRule: 'invite' }),
    room('!c', { joinRule: 'restricted' }),
    room('!d', { joinRule: 'knock_restricted' }),
    room('!e', { joinRule: null }),
    room('!f', { joinRule: 'public' }),
  ];
  const joinable = api.getNativeJoinableRooms(rooms, (id) => id === '!f');
  same(
    joinable.map((r) => r.roomId),
    ['!a', '!c', '!d']
  );
});

test('fetching the tree follows every page, drops the space itself and collects the via servers', async () => {
  const session = fakeSession([
    {
      rooms: [
        room('!team', {
          roomType: 'm.space',
          childrenState: [
            { type: 'm.space.child', stateKey: '!a', content: { via: ['x.org'] } },
            { type: 'm.space.child', stateKey: '!b', content: {} },
          ],
        }),
        room('!a'),
      ],
      nextBatch: 'p2',
    },
    { rooms: [room('!b')], nextBatch: null },
  ]);
  const { rooms, via } = await api.fetchAllNativeSpaceRooms(session, '!team');
  same(
    rooms.map((r) => r.roomId),
    ['!a', '!b']
  );
  same(via.get('!a'), ['x.org']);
  assert.equal(via.has('!b'), false);
  same(session.calls[1].args.from, 'p2');
  assert.equal(session.calls[0].args.maxDepth, undefined, 'the whole tree, not only one level');
});

test('a sidecar without backend_space_hierarchy surfaces as not_installed', async () => {
  const session = fakeSession([new Error('unknown command: backend_space_hierarchy')]);
  await assert.rejects(api.fetchAllNativeSpaceRooms(session, '!team'), (err) => {
    assert.equal(backendError.asNativeError(err).code, 'not_installed');
    return true;
  });
});

test('joining runs sub-spaces first and retries the failures once', async () => {
  const joiner = fakeJoiner(new Set(['!child-of-sub']));
  const rooms = [room('!child-of-sub'), room('!sub', { roomType: 'm.space' }), room('!plain')];
  const summary = await api.joinNativeRooms(joiner, rooms, new Map([['!plain', ['y.org']]]));
  assert.equal(joiner.joins[0].roomId, '!sub', 'sub-space is joined first');
  same(summary.joined.sort(), ['!plain', '!sub']);
  same(summary.failed, ['!child-of-sub']);
  // the retry pass tried the failing room a second time
  assert.equal(joiner.joins.filter((j) => j.roomId === '!child-of-sub').length, 2);
  same(joiner.joins.find((j) => j.roomId === '!plain').via, ['y.org']);
});

test('join all reports an already joined tree without joining anything', async () => {
  const session = fakeSession([
    { rooms: [room('!team', { roomType: 'm.space' }), room('!a')], nextBatch: null },
  ]);
  const joiner = fakeJoiner();
  const result = await api.joinAllNativeSpaceRooms(session, joiner, '!team', (id) => id === '!a');
  assert.equal(result.alreadyJoined, true);
  assert.equal(joiner.joins.length, 0);
});

test('join all joins every joinable room that is missing', async () => {
  const session = fakeSession([
    { rooms: [room('!a'), room('!b', { joinRule: 'invite' })], nextBatch: null },
  ]);
  const joiner = fakeJoiner();
  const result = await api.joinAllNativeSpaceRooms(session, joiner, '!team', () => false);
  assert.equal(result.alreadyJoined, false);
  same(result.joined, ['!a']);
  same(
    joiner.joins.map((j) => j.roomId),
    ['!a']
  );
});

test('the auto-join store uses the JS shell key and format', () => {
  assert.equal(api.nativeAutoJoinStorageKey('@luis:test.local'), 'autoJoinSpaces:@luis:test.local');
  const storage = fakeStorage();
  api.writeNativeAutoJoinStore('@luis:test.local', { '!team:test.local': ['!a'] }, storage);
  assert.equal(
    storage.getItem('autoJoinSpaces:@luis:test.local'),
    JSON.stringify({ '!team:test.local': ['!a'] })
  );
  same(api.readNativeAutoJoinStore('@luis:test.local', storage), {
    '!team:test.local': ['!a'],
  });
});

test('reading a broken or missing store gives an empty store', () => {
  same(api.readNativeAutoJoinStore('@u:x', undefined), {});
  same(api.readNativeAutoJoinStore('@u:x', fakeStorage({ 'autoJoinSpaces:@u:x': '{nope' })), {});
  same(api.readNativeAutoJoinStore('@u:x', fakeStorage({ 'autoJoinSpaces:@u:x': '"text"' })), {});
});

test('switching auto-join on starts with an empty memory, off removes the space', () => {
  const on = api.setNativeAutoJoinStore({ '!other': ['!x'] }, '!team', true);
  same(on, { '!other': ['!x'], '!team': [] });
  const again = api.setNativeAutoJoinStore(on, '!team', true);
  same(again['!team'], [], 'turning on twice keeps the memory');
  const off = api.setNativeAutoJoinStore(on, '!team', false);
  same(off, { '!other': ['!x'] });
  assert.equal(Object.keys(on).length, 2, 'the input is not mutated');
});

test('auto-join does nothing for a space that is not switched on', async () => {
  const session = fakeSession([]);
  const joiner = fakeJoiner();
  await api.runNativeSpaceAutoJoin(session, joiner, {
    userId: '@u:x',
    spaceId: '!team',
    isJoined: () => false,
    storage: fakeStorage(),
  });
  assert.equal(session.calls.length, 0);
  assert.equal(joiner.joins.length, 0);
});

test('auto-join joins only the rooms that are new since the last run and remembers them', async () => {
  const storage = fakeStorage({
    'autoJoinSpaces:@u:x': JSON.stringify({ '!team': ['!old'] }),
  });
  const session = fakeSession([
    { rooms: [room('!old'), room('!new', { joinRule: 'public' })], nextBatch: null },
  ]);
  const joiner = fakeJoiner();
  await api.runNativeSpaceAutoJoin(session, joiner, {
    userId: '@u:x',
    spaceId: '!team',
    isJoined: () => false,
    storage,
  });
  same(
    joiner.joins.map((j) => j.roomId),
    ['!new']
  );
  same(api.readNativeAutoJoinStore('@u:x', storage)['!team'].sort(), ['!new', '!old']);
});

test('auto-join keeps failed rooms out of memory so the next run retries them', async () => {
  const storage = fakeStorage({
    'autoJoinSpaces:@u:x': JSON.stringify({ '!team': [] }),
  });
  const session = fakeSession([
    { rooms: [room('!flaky', { joinRule: 'public' })], nextBatch: null },
  ]);
  await api.runNativeSpaceAutoJoin(session, fakeJoiner(new Set(['!flaky'])), {
    userId: '@u:x',
    spaceId: '!team',
    isJoined: () => false,
    storage,
  });
  same(api.readNativeAutoJoinStore('@u:x', storage)['!team'], []);
});

test('auto-join does not write when the user switched it off during the run', async () => {
  const storage = fakeStorage({
    'autoJoinSpaces:@u:x': JSON.stringify({ '!team': [] }),
  });
  const session = {
    call: async () => {
      // the user turns the switch off while the hierarchy is being loaded
      storage.setItem('autoJoinSpaces:@u:x', JSON.stringify({}));
      return { rooms: [room('!new', { joinRule: 'public' })], nextBatch: null };
    },
  };
  await api.runNativeSpaceAutoJoin(session, fakeJoiner(), {
    userId: '@u:x',
    spaceId: '!team',
    isJoined: () => false,
    storage,
  });
  same(api.readNativeAutoJoinStore('@u:x', storage), {});
});
