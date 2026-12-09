/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Native Space Lobby hierarchy, permissions, drag-reorder planning and state writes
// (src/client/nativeSpaceLobby.ts).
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
      URL, Math, Date, Map, Set, Error, RegExp, Promise, console, Number, Object, Array, String,
    },
    { filename: file }
  );
  return exports;
};

const api = load(path.join(root, 'client/nativeSpaceLobby.ts'));
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const room = (roomId, name, extra = {}) => ({
  roomId,
  name,
  topic: null,
  encrypted: false,
  displayName: name,
  avatarUrl: null,
  canonicalAlias: null,
  isDirect: false,
  isSpace: false,
  joinedMembers: 3,
  ...extra,
});

const child = (roomId, extra = {}) => ({
  roomId,
  via: ['hs'],
  ts: 1000,
  ...extra,
});

const meta = (users, extra = {}) => ({
  powerLevels: {
    users_default: 0,
    state_default: 50,
    events_default: 0,
    invite: 0,
    events: {},
    users,
    ...(extra.powerLevels || {}),
  },
  creators: new Set(extra.creators || []),
  joinRule: extra.joinRule || 'invite',
  joinRuleContent: extra.joinRuleContent,
});

test('buildNativeSpaceLobbyHierarchy groups root, subspaces, and rooms ordered by order key then ts', () => {
  const roomsById = {
    '!root:hs': room('!root:hs', 'Root', { isSpace: true }),
    '!sub1:hs': room('!sub1:hs', 'Sub 1', { isSpace: true }),
    '!r1:hs': room('!r1:hs', 'R1'),
    '!r2:hs': room('!r2:hs', 'R2'),
    '!r3:hs': room('!r3:hs', 'R3'),
  };
  const spaceChildren = {
    '!root:hs': [
      child('!r2:hs', { order: 'b', ts: 100 }),
      child('!r1:hs', { order: 'a', ts: 200 }),
      child('!sub1:hs', { order: 'a', ts: 300 }),
      child('!sub-unjoined:hs', { order: 'b', ts: 100 }),
      child('!unjoined-room:hs', { ts: 400 }),
    ],
    '!sub1:hs': [child('!r3:hs', { ts: 100 })],
  };

  const hierarchy = plain(
    api.buildNativeSpaceLobbyHierarchy(
      '!root:hs',
      roomsById,
      spaceChildren,
      new Set(['!sub-unjoined:hs']),
      () => false
    )
  );

  assert.deepEqual(
    hierarchy.map((g) => [g.space.roomId, g.rooms ? g.rooms.map((r) => r.roomId) : null]),
    [
      ['!root:hs', ['!r1:hs', '!r2:hs', '!unjoined-room:hs']],
      ['!sub1:hs', ['!r3:hs']],
      ['!sub-unjoined:hs', null],
    ]
  );

  const collapsed = plain(
    api.buildNativeSpaceLobbyHierarchy(
      '!root:hs',
      roomsById,
      spaceChildren,
      new Set(),
      (id) => id === '!sub1:hs'
    )
  );
  assert.equal(collapsed[1].rooms, undefined);
});

test('canDropNativeLobbyItem enforces power levels and restricted join rule permissions', () => {
  const roomsById = {
    '!root:hs': room('!root:hs', 'Root', { isSpace: true }),
    '!sub:hs': room('!sub:hs', 'Sub', { isSpace: true }),
    '!r1:hs': room('!r1:hs', 'R1'),
  };
  const metaMap = new Map([
    ['!root:hs', meta({ '@admin:hs': 100, '@user:hs': 0 })],
    ['!sub:hs', meta({ '@admin:hs': 100, '@user:hs': 0 })],
    [
      '!r1:hs',
      meta(
        { '@admin:hs': 0 },
        {
          joinRule: 'restricted',
          joinRuleContent: { join_rule: 'restricted', allow: [{ type: 'm.room_membership', room_id: '!root:hs' }] },
        }
      ),
    ],
  ]);

  const roomItem = { roomId: '!r1:hs', parentId: '!root:hs', content: { via: ['hs'] }, ts: 1 };
  const rootItem = { roomId: '!root:hs', content: { via: [] }, ts: 0, space: true };
  const subItem = { roomId: '!sub:hs', parentId: '!root:hs', content: { via: ['hs'] }, ts: 1, space: true };

  // Regular user cannot drop
  assert.equal(
    api.canDropNativeLobbyItem('!root:hs', roomItem, { item: rootItem }, roomsById, metaMap, '@user:hs'),
    false
  );
  // Admin can reorder within same space
  assert.equal(
    api.canDropNativeLobbyItem('!root:hs', roomItem, { item: rootItem }, roomsById, metaMap, '@admin:hs'),
    true
  );
  // Admin cannot drag restricted room across spaces without m.room.join_rules permission on the room
  assert.equal(
    api.canDropNativeLobbyItem('!root:hs', roomItem, { item: subItem }, roomsById, metaMap, '@admin:hs'),
    false
  );
  // Granting creator or join_rules power allows cross-space move
  metaMap.set(
    '!r1:hs',
    meta({ '@admin:hs': 50 }, { joinRule: 'restricted', joinRuleContent: { join_rule: 'restricted', allow: [] } })
  );
  assert.equal(
    api.canDropNativeLobbyItem('!root:hs', roomItem, { item: subItem }, roomsById, metaMap, '@admin:hs'),
    true
  );
  // Cannot drop a room onto itself or immediately before itself
  assert.equal(
    api.canDropNativeLobbyItem('!root:hs', roomItem, { item: roomItem }, roomsById, metaMap, '@admin:hs'),
    false
  );
  assert.equal(
    api.canDropNativeLobbyItem(
      '!root:hs',
      roomItem,
      { item: rootItem, nextRoomId: '!r1:hs' },
      roomsById,
      metaMap,
      '@admin:hs'
    ),
    false
  );
  // Space can only drop after another space
  assert.equal(
    api.canDropNativeLobbyItem('!root:hs', subItem, { item: roomItem }, roomsById, metaMap, '@admin:hs'),
    false
  );
  assert.equal(
    api.canDropNativeLobbyItem('!root:hs', subItem, { item: rootItem }, roomsById, metaMap, '@admin:hs'),
    true
  );
});

test('planNativeRoomReorder computes lexical orders and cross-space restricted allow updates', () => {
  const r1 = { roomId: '!r1:hs', parentId: '!root:hs', content: { via: ['hs'], order: 'B' }, ts: 1 };
  const r2 = { roomId: '!r2:hs', parentId: '!root:hs', content: { via: ['hs'], order: 'D' }, ts: 2 };
  const r3 = { roomId: '!r3:hs', parentId: '!sub:hs', content: { via: ['hs'], order: 'C' }, ts: 3 };
  const rootSpace = { roomId: '!root:hs', content: { via: [] }, ts: 0, space: true };
  const subSpace = { roomId: '!sub:hs', parentId: '!root:hs', content: { via: ['hs'] }, ts: 1, space: true };

  const hierarchy = [
    { space: rootSpace, rooms: [r1, r2] },
    { space: subSpace, rooms: [r3] },
  ];
  const metaMap = new Map([
    [
      '!r1:hs',
      meta(
        { '@admin:hs': 100 },
        {
          joinRule: 'restricted',
          joinRuleContent: {
            join_rule: 'restricted',
            allow: [{ type: 'm.room_membership', room_id: '!root:hs' }],
          },
        }
      ),
    ],
  ]);

  // Move r2 before r1 (drop after rootSpace)
  const sameSpaceWrites = plain(api.planNativeRoomReorder(hierarchy, r2, rootSpace, metaMap));
  assert.equal(sameSpaceWrites.length, 1);
  assert.equal(sameSpaceWrites[0].roomId, '!root:hs');
  assert.equal(sameSpaceWrites[0].stateKey, '!r2:hs');
  assert.ok(sameSpaceWrites[0].content.order < 'B', 'new order sorts before r1');

  // Move restricted r1 from rootSpace into subSpace after r3
  const crossSpaceWrites = plain(api.planNativeRoomReorder(hierarchy, r1, r3, metaMap));
  assert.deepEqual(crossSpaceWrites[0], {
    roomId: '!root:hs',
    eventType: 'm.space.child',
    stateKey: '!r1:hs',
    content: {},
  });
  assert.deepEqual(crossSpaceWrites[1], {
    roomId: '!r1:hs',
    eventType: 'm.room.join_rules',
    stateKey: '',
    content: {
      join_rule: 'restricted',
      allow: [{ type: 'm.room_membership', room_id: '!sub:hs' }],
    },
  });
  const addWrite = crossSpaceWrites.find((w) => w.roomId === '!sub:hs' && w.stateKey === '!r1:hs');
  assert.ok(addWrite && addWrite.content.order > 'C', 'new order sorts after r3');
});

test('fetchNativeSpaceHierarchy paginates and falls back cleanly when command is not installed', async () => {
  const pages = [
    { rooms: [{ roomId: '!a:hs', name: 'A', roomType: null, childrenState: [] }], nextBatch: 'p2' },
    { rooms: [{ roomId: '!sub:hs', name: 'Sub', roomType: 'm.space', childrenState: [] }], nextBatch: null },
  ];
  let i = 0;
  const session = {
    async call(cmd) {
      assert.equal(cmd, 'backend_space_hierarchy');
      return pages[i++];
    },
  };
  const res = await api.fetchNativeSpaceHierarchy(session, '!root:hs');
  assert.equal(res.supported, true);
  assert.equal(res.error, null);
  assert.equal(res.rooms.size, 2);
  assert.deepEqual(
    plain(api.subspacesFromHierarchy(res.rooms).map((s) => s.roomId)),
    ['!sub:hs']
  );

  const unsupportedSession = {
    async call() {
      const err = new Error('unknown command: backend_space_hierarchy');
      err.code = 'not_installed';
      err.retryable = false;
      throw err;
    },
  };
  const fallback = await api.fetchNativeSpaceHierarchy(unsupportedSession, '!root:hs');
  assert.equal(fallback.supported, false);
  assert.equal(fallback.error, null);
  assert.equal(fallback.rooms.size, 0);
});

test('add/remove/toggle suggested space children send exact m.space.child state events', async () => {
  const calls = [];
  const session = {
    async call(cmd, args) {
      calls.push({ cmd, args: JSON.parse(JSON.stringify(args)) });
      return '$ev';
    },
  };
  await api.addNativeSpaceChildren(session, '!root:hs', ['!r1:other.org'], 'hs');
  await api.toggleNativeSpaceChildSuggested(session, '!root:hs', '!r1:other.org', {
    via: ['other.org'],
    suggested: false,
  });
  await api.removeNativeSpaceChild(session, '!root:hs', '!r1:other.org');

  assert.deepEqual(calls[0], {
    cmd: 'backend_send_state',
    args: {
      roomId: '!root:hs',
      eventType: 'm.space.child',
      stateKey: '!r1:other.org',
      content: { auto_join: false, suggested: false, via: ['other.org'] },
    },
  });
  assert.deepEqual(calls[1].args.content, { via: ['other.org'], suggested: true });
  assert.deepEqual(calls[2].args.content, {});
});
