/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Unit tests for the native room-list store (issues #297, #300, src/client/nativeRoomListStore.ts):
// classification (home, DMs, spaces, subspaces, cycles), ordering (A-Z, activity, space order key),
// unread/highlight counts and space aggregation, sync deltas (changed/invited/left/ephemeral),
// refresh coalescing, and actions (join, leave, accept/decline invite, create room/DM/space, tags).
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
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date },
    { filename }
  );
  return exports;
};

const {
  NativeRoomListStore,
  buildRoomToParents,
  buildSpaceJoinedHierarchy,
  canonicalAliasOrRoomId,
  computeUnreadMap,
  findDmRoomForUser,
  parseSpaceChildEvents,
  resolveRoomIdFromAlias,
} = load('nativeRoomListStore');

const tick = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeRoom = (roomId, overrides = {}) => ({
  roomId,
  name: overrides.name ?? roomId,
  displayName: overrides.displayName ?? overrides.name ?? roomId,
  topic: null,
  encrypted: false,
  avatarUrl: null,
  canonicalAlias: null,
  isDirect: false,
  isSpace: false,
  joinedMembers: 2,
  notifications: 0,
  highlights: 0,
  ...overrides,
});

const fakeSession = (config = {}) => {
  const calls = [];
  const listeners = new Set();
  let rooms = config.rooms ? [...config.rooms] : [];
  let invites = config.invites ? [...config.invites] : [];
  const accountData = new Map(Object.entries(config.accountData ?? {}));
  const roomAccountData = new Map(Object.entries(config.roomAccountData ?? {}));
  const spaceState = new Map(Object.entries(config.spaceState ?? {}));
  const messagesByRoom = new Map(Object.entries(config.messagesByRoom ?? {}));
  const handlers = config.handlers ?? {};

  const session = {
    calls,
    setAccountData: (type, content) => accountData.set(type, content),
    setRooms: (next) => {
      rooms = [...next];
    },
    setInvites: (next) => {
      invites = [...next];
    },
    setSpaceState: (spaceId, events) => {
      spaceState.set(spaceId, events);
    },
    identity: () => ({
      userId: config.userId ?? '@me:hs',
      deviceId: 'DEV1',
      homeserver: 'https://hs',
    }),
    emit: (event) => listeners.forEach((l) => l(event)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async call(cmd, args = {}) {
      calls.push({ cmd, args });
      if (handlers[cmd]) return handlers[cmd](args, session);
      if (cmd === 'backend_rooms') return [...rooms];
      if (cmd === 'backend_invites') return [...invites];
      if (cmd === 'backend_get_account_data') {
        if (args.roomId) return roomAccountData.get(`${args.roomId}:${args.eventType}`) ?? null;
        return accountData.get(args.eventType) ?? null;
      }
      if (cmd === 'backend_set_account_data') {
        if (args.roomId) {
          roomAccountData.set(`${args.roomId}:${args.eventType}`, args.content);
        } else {
          accountData.set(args.eventType, args.content);
        }
        return undefined;
      }
      if (cmd === 'backend_room_state') {
        return spaceState.get(args.roomId) ?? [];
      }
      if (cmd === 'backend_join') {
        const joinedId = args.room.startsWith('#') ? '!joined-alias:hs' : args.room;
        if (!rooms.some((r) => r.roomId === joinedId)) {
          rooms.push(makeRoom(joinedId, { name: 'Joined Room' }));
        }
        invites = invites.filter((i) => i.roomId !== joinedId && i.roomId !== args.room);
        return joinedId;
      }
      if (cmd === 'backend_leave') {
        rooms = rooms.filter((r) => r.roomId !== args.roomId);
        invites = invites.filter((i) => i.roomId !== args.roomId);
        return undefined;
      }
      if (cmd === 'backend_create_room') {
        let newId = '!new-room:hs';
        if (args.options?.creation_content?.type === 'm.space') newId = '!new-space:hs';
        else if (args.options?.is_direct) newId = '!new-dm:hs';
        rooms.push(
          makeRoom(newId, {
            name: args.options?.name ?? newId,
            isDirect: Boolean(args.options?.is_direct),
            isSpace: args.options?.creation_content?.type === 'm.space',
          })
        );
        return newId;
      }
      if (cmd === 'backend_send_state') {
        if (args.eventType === 'm.space.child') {
          const existing = spaceState.get(args.roomId) ?? [];
          spaceState.set(args.roomId, [
            ...existing,
            {
              type: 'm.space.child',
              state_key: args.stateKey,
              content: args.content,
              origin_server_ts: 5000,
            },
          ]);
        }
        return '$state-ev';
      }
      if (cmd === 'backend_invite') return undefined;
      if (cmd === 'backend_room_messages') return messagesByRoom.get(args.roomId) ?? [];
      if (cmd === 'backend_send_receipt') return undefined;
      throw new Error(`unexpected ${cmd}`);
    },
  };
  return session;
};

test('classifies home rooms, DMs, spaces, and children with A-Z home ordering', async () => {
  const session = fakeSession({
    rooms: [
      makeRoom('!z:hs', { name: '#Zebra' }),
      makeRoom('!a:hs', { name: 'alpha' }),
      makeRoom('!dm1:hs', { name: 'Bob', isDirect: true }),
      makeRoom('!dm2:hs', { name: 'Carol' }),
      makeRoom('!sp1:hs', { name: 'Root Space', isSpace: true }),
      makeRoom('!sub1:hs', { name: 'Sub Space', isSpace: true }),
      makeRoom('!child1:hs', { name: 'Child Room' }),
    ],
    accountData: {
      'm.direct': { '@carol:hs': ['!dm2:hs'] },
    },
    spaceState: {
      '!sp1:hs': [
        { type: 'm.space.child', state_key: '!sub1:hs', content: { via: ['hs'], order: 'a' }, origin_server_ts: 100 },
        { type: 'm.space.child', state_key: '!child1:hs', content: { via: ['hs'], order: 'b' }, origin_server_ts: 200 },
      ],
    },
    roomAccountData: {
      '!z:hs:m.tag': { tags: { 'm.favourite': {} } },
    },
  });

  const store = new NativeRoomListStore(session);
  await store.load();
  const state = store.getState();

  assert.equal(state.loaded, true);
  // Home rooms: !a:hs before !z:hs (ignoring '#' and case); !child1:hs excluded because it has parent !sp1:hs
  assert.deepEqual([...state.homeRoomIds], ['!a:hs', '!z:hs']);
  // Direct messages come from both isDirect flag and m.direct account data
  assert.deepEqual([...state.directIds].sort(), ['!dm1:hs', '!dm2:hs']);
  assert.deepEqual([...state.spaceIds].sort(), ['!sp1:hs', '!sub1:hs']);
  assert.deepEqual([...state.orphanSpaceIds], ['!sp1:hs']);
  assert.deepEqual([...state.favouriteHomeRoomIds], ['!z:hs']);
  assert.equal(state.roomToParents.get('!child1:hs')?.has('!sp1:hs'), true);
  assert.equal(state.roomToParents.get('!sub1:hs')?.has('!sp1:hs'), true);

  store.dispose();
});

test('handles cyclic m.space.child relationships safely without infinite recursion', () => {
  const spaceChildren = {
    '!s1:hs': parseSpaceChildEvents([
      { type: 'm.space.child', state_key: '!s2:hs', content: { via: ['hs'] } },
    ]),
    '!s2:hs': parseSpaceChildEvents([
      { type: 'm.space.child', state_key: '!s1:hs', content: { via: ['hs'] } },
      { type: 'm.space.child', state_key: '!r1:hs', content: { via: ['hs'] } },
    ]),
  };
  const map = buildRoomToParents(['!s1:hs', '!s2:hs'], spaceChildren);
  assert.equal(map.get('!s2:hs')?.has('!s1:hs'), true);
  // Cycle edge s2 -> s1 must be dropped
  assert.equal(map.has('!s1:hs'), false);
  assert.equal(map.get('!r1:hs')?.has('!s2:hs'), true);
});

test('aggregates unread and highlight counts from nested child rooms up to ancestor spaces', () => {
  const roomsById = {
    '!root:hs': makeRoom('!root:hs', { isSpace: true }),
    '!sub:hs': makeRoom('!sub:hs', { isSpace: true }),
    '!r1:hs': makeRoom('!r1:hs', { notifications: 3, highlights: 1 }),
    '!r2:hs': makeRoom('!r2:hs', { notifications: 2, highlights: 0 }),
    '!read:hs': makeRoom('!read:hs', { notifications: 0, highlights: 0 }),
  };
  const roomToParents = buildRoomToParents(['!root:hs', '!sub:hs'], {
    '!root:hs': [{ roomId: '!sub:hs', via: ['hs'], ts: 1 }],
    '!sub:hs': [
      { roomId: '!r1:hs', via: ['hs'], ts: 2 },
      { roomId: '!r2:hs', via: ['hs'], ts: 3 },
      { roomId: '!read:hs', via: ['hs'], ts: 4 },
    ],
  });

  const unread = computeUnreadMap(roomsById, roomToParents);
  assert.equal(unread.get('!r1:hs')?.total, 3);
  assert.equal(unread.get('!r1:hs')?.highlight, 1);
  assert.equal(unread.get('!sub:hs')?.total, 5);
  assert.equal(unread.get('!sub:hs')?.highlight, 1);
  assert.deepEqual(Array.from(unread.get('!sub:hs')?.from ?? []).sort(), ['!r1:hs', '!r2:hs']);
  assert.equal(unread.get('!root:hs')?.total, 5);
  assert.equal(unread.get('!root:hs')?.highlight, 1);
  assert.equal(unread.has('!read:hs'), false);
});

test('orders DMs by activity on sync deltas and updates ephemeral typing & read receipts', async () => {
  let clock = 1000;
  const session = fakeSession({
    rooms: [
      makeRoom('!dmA:hs', { name: 'Alice', isDirect: true, notifications: 2, highlights: 1 }),
      makeRoom('!dmB:hs', { name: 'Bob', isDirect: true, notifications: 0, highlights: 0 }),
    ],
  });
  const store = new NativeRoomListStore(session, {
    now: () => {
      clock += 100;
      return clock;
    },
  });
  await store.load();
  // Initial tie-break A-Z: Alice before Bob
  assert.deepEqual([...store.getState().directIds], ['!dmA:hs', '!dmB:hs']);

  // New event arrives in !dmB:hs -> moves to top
  session.setRooms([
    makeRoom('!dmA:hs', { name: 'Alice', isDirect: true, notifications: 2, highlights: 1 }),
    makeRoom('!dmB:hs', { name: 'Bob', isDirect: true, notifications: 1, highlights: 0 }),
  ]);
  session.emit({
    type: 'sync',
    roomIds: ['!dmB:hs'],
    activityRoomIds: ['!dmB:hs'],
    ephemeral: [{ roomId: '!dmB:hs', typingUserIds: ['@bob:hs'] }],
  });
  await tick();
  await tick();

  assert.deepEqual(Array.from(store.getState().directIds), ['!dmB:hs', '!dmA:hs']);
  assert.deepEqual(Array.from(store.getState().typingByRoom['!dmB:hs'] ?? []), ['@bob:hs']);
  assert.equal(store.getState().unreadByRoom.get('!dmB:hs')?.total, 1);

  session.emit({
    type: 'sync',
    roomIds: ['!dmA:hs'],
    activityRoomIds: [],
    ephemeral: [{ roomId: '!dmA:hs', typingUserIds: ['@alice:hs'] }],
  });
  await tick();
  assert.deepEqual(Array.from(store.getState().directIds), ['!dmB:hs', '!dmA:hs']);

  session.emit({
    type: 'sync',
    roomIds: ['!dmA:hs'],
    activityRoomIds: [],
    ephemeral: [{
      roomId: '!dmA:hs',
      receipts: [{ eventId: '$thread', userId: '@me:hs', receiptType: 'm.read', threadId: '$root' }],
    }],
  });
  await tick();
  assert.equal(store.getState().unreadByRoom.get('!dmA:hs')?.total, 2);

  // The main-timeline receipt refreshes the sidecar's unread count.
  session.setRooms([
    makeRoom('!dmA:hs', { name: 'Alice', isDirect: true, notifications: 0, highlights: 0 }),
    makeRoom('!dmB:hs', { name: 'Bob', isDirect: true, notifications: 1, highlights: 0 }),
  ]);
  session.emit({
    type: 'sync',
    roomIds: [],
    ephemeral: [
      {
        roomId: '!dmA:hs',
        receipts: [{ eventId: '$e1', userId: '@me:hs', receiptType: 'm.read' }],
      },
      { roomId: '!dmB:hs', typingUserIds: [] },
    ],
  });
  await tick();

  assert.equal(store.getState().unreadByRoom.has('!dmA:hs'), false);
  assert.equal(store.getState().typingByRoom['!dmB:hs'], undefined);

  store.dispose();
});

test('an m.direct-only sync refreshes the DM classification', async () => {
  const session = fakeSession({ rooms: [makeRoom('!r:hs', { name: 'Room' })] });
  const store = new NativeRoomListStore(session);
  await store.load();
  assert.deepEqual(Array.from(store.getState().directIds), []);
  session.setAccountData('m.direct', { '@a:hs': ['!r:hs'] });
  session.emit({ type: 'sync', roomIds: [], accountData: ['m.direct'] });
  await tick();
  assert.deepEqual(Array.from(store.getState().directIds), ['!r:hs']);
  session.setAccountData('m.direct', {});
  session.emit({ type: 'sync', roomIds: [], accountData: ['m.direct'] });
  await tick();
  assert.deepEqual(Array.from(store.getState().directIds), []);
  store.dispose();
});

test('handles invitedRoomIds and leftRoomIds deltas and invite accept/decline flows', async () => {
  const session = fakeSession({
    rooms: [makeRoom('!existing:hs', { name: 'Existing' })],
    invites: [],
  });
  const store = new NativeRoomListStore(session);
  await store.load();
  assert.deepEqual([...store.getState().inviteIds], []);

  // Invite arrives via sync delta
  session.setInvites([
    {
      roomId: '!inv-dm:hs',
      displayName: 'Eve',
      avatarUrl: null,
      isDirect: true,
      inviter: '@eve:hs',
    },
    {
      roomId: '!inv-room:hs',
      displayName: 'Project',
      avatarUrl: null,
      isDirect: false,
      inviter: '@bob:hs',
    },
  ]);
  session.emit({ type: 'sync', roomIds: [], invitedRoomIds: ['!inv-dm:hs', '!inv-room:hs'] });
  await tick();
  await tick();

  assert.deepEqual([...store.getState().inviteIds].sort(), ['!inv-dm:hs', '!inv-room:hs']);

  // Accept DM invite: calls backend_join and adds to m.direct
  const joinedId = await store.acceptInvite('!inv-dm:hs');
  assert.equal(joinedId, '!inv-dm:hs');
  assert.equal(store.getState().invitesById['!inv-dm:hs'], undefined);
  assert.equal(store.getState().directRoomIds.has('!inv-dm:hs'), true);
  assert.deepEqual(Array.from(store.getState().mDirectContent['@eve:hs'] ?? []), ['!inv-dm:hs']);

  // Decline room invite: calls backend_leave and removes from invites
  await store.declineInvite('!inv-room:hs');
  assert.equal(store.getState().invitesById['!inv-room:hs'], undefined);
  assert.deepEqual([...store.getState().inviteIds], []);

  // Leave via sync delta removes room immediately
  session.setRooms([makeRoom('!inv-dm:hs', { name: 'Eve', isDirect: true })]);
  session.emit({ type: 'sync', roomIds: [], leftRoomIds: ['!existing:hs'] });
  assert.equal(store.getState().roomsById['!existing:hs'], undefined);

  store.dispose();
});

test('coalesces concurrent sync refreshes so backend_rooms is not stampeded', async () => {
  const gate = deferred();
  let roomsCalls = 0;
  const session = fakeSession({
    rooms: [makeRoom('!r1:hs', { name: 'R1' })],
    handlers: {
      backend_rooms: async () => {
        roomsCalls += 1;
        if (roomsCalls === 1) await gate.promise;
        return [makeRoom('!r1:hs', { name: 'R1' })];
      },
    },
  });

  const store = new NativeRoomListStore(session);
  const firstLoad = store.load();
  // Fire 4 sync deltas while the first refresh is still in flight
  session.emit({ type: 'sync', roomIds: ['!r1:hs'] });
  session.emit({ type: 'sync', roomIds: ['!r1:hs'] });
  session.emit({ type: 'sync', roomIds: ['!r1:hs'] });
  session.emit({ type: 'sync', roomIds: ['!r1:hs'] });

  assert.equal(roomsCalls, 1);
  gate.resolve();
  await firstLoad;
  await tick();
  // Coalesced into 1 follow-up pass, not 4
  assert.equal(roomsCalls, 2);

  store.dispose();
});

test('builds space joined hierarchy sorted by order/ts when open and activity when closed', () => {
  const roomsById = {
    '!root:hs': makeRoom('!root:hs', { name: 'Root', isSpace: true }),
    '!sub:hs': makeRoom('!sub:hs', { name: 'Sub', isSpace: true }),
    '!emptySub:hs': makeRoom('!emptySub:hs', { name: 'Empty', isSpace: true }),
    '!r1:hs': makeRoom('!r1:hs', { name: 'First' }),
    '!r2:hs': makeRoom('!r2:hs', { name: 'Second' }),
    '!r3:hs': makeRoom('!r3:hs', { name: 'SubChild' }),
  };
  const state = {
    roomsById,
    spaceChildrenBySpace: {
      '!root:hs': [
        { roomId: '!r1:hs', via: ['hs'], order: '2', ts: 100 },
        { roomId: '!r2:hs', via: ['hs'], order: '1', ts: 200 },
        { roomId: '!sub:hs', via: ['hs'], order: 'a', ts: 50 },
        { roomId: '!emptySub:hs', via: ['hs'], order: 'b', ts: 60 },
      ],
      '!sub:hs': [{ roomId: '!r3:hs', via: ['hs'], ts: 300 }],
      '!emptySub:hs': [],
    },
    activityTsByRoom: {
      '!r1:hs': 900,
      '!r2:hs': 100,
    },
  };

  // Open: ordered by order key ('1' before '2'); empty subspace omitted
  const openItems = buildSpaceJoinedHierarchy(
    '!root:hs',
    state,
    () => false,
    () => false
  );
  assert.deepEqual(
    Array.from(openItems, (i) => i.roomId),
    ['!root:hs', '!r2:hs', '!r1:hs', '!sub:hs', '!r3:hs']
  );

  // Closed root: sorted by activity (!r1:hs before !r2:hs) and excludes !r2:hs
  const closedItems = buildSpaceJoinedHierarchy(
    '!root:hs',
    state,
    (parentId, roomId) => parentId === '!root:hs' && roomId === '!r2:hs',
    (spaceId) => spaceId === '!root:hs'
  );
  assert.deepEqual(
    Array.from(closedItems, (i) => i.roomId),
    ['!root:hs', '!r1:hs', '!sub:hs', '!r3:hs']
  );
});

test('create room (with parent space), create DM, toggle favourite, markAsRead, and aliases', async () => {
  const session = fakeSession({
    rooms: [
      makeRoom('!sp:hs', { name: 'Space', isSpace: true, canonicalAlias: '#space:hs' }),
      makeRoom('!r:hs', { name: 'General', notifications: 3, canonicalAlias: '#general:hs' }),
    ],
    messagesByRoom: {
      '!r:hs': [{ eventId: '$latest', sender: '@bob:hs', eventType: 'm.room.message', msgtype: 'm.text', body: 'hi', timestampMs: 1, utd: false }],
    },
  });
  const store = new NativeRoomListStore(session);
  await store.load();

  // Alias helpers
  assert.equal(resolveRoomIdFromAlias(store.getState().roomsById, '#general:hs'), '!r:hs');
  assert.equal(canonicalAliasOrRoomId(store.getState().roomsById, '!r:hs'), '#general:hs');

  // Create child room under !sp:hs
  const childId = await store.createRoom({ name: 'Child' }, '!sp:hs');
  assert.equal(childId, '!new-room:hs');
  const sendStateCall = session.calls.find((c) => c.cmd === 'backend_send_state');
  assert.equal(sendStateCall.args.roomId, '!sp:hs');
  assert.equal(sendStateCall.args.eventType, 'm.space.child');
  assert.equal(sendStateCall.args.stateKey, '!new-room:hs');
  assert.equal(store.getState().roomToParents.get('!new-room:hs')?.has('!sp:hs'), true);

  // Create DM updates m.direct and findDmRoomForUser finds it
  const dmId = await store.createDirectRoom('@dave:hs', true);
  assert.equal(dmId, '!new-dm:hs');
  assert.equal(
    findDmRoomForUser(store.getState().mDirectContent, store.getState().roomsById, '@dave:hs'),
    '!new-dm:hs'
  );

  // Toggle favourite on and off
  await store.toggleFavourite('!r:hs');
  assert.equal(store.getState().favouriteRoomIds.has('!r:hs'), true);
  await store.toggleFavourite('!r:hs');
  assert.equal(store.getState().favouriteRoomIds.has('!r:hs'), false);

  // Mark as read sends receipt and clears unread locally
  assert.equal(store.getState().unreadByRoom.get('!r:hs')?.total, 3);
  await store.markAsRead('!r:hs', true);
  const receiptCall = session.calls.find((c) => c.cmd === 'backend_send_receipt');
  assert.equal(receiptCall.args.roomId, '!r:hs');
  assert.equal(receiptCall.args.eventId, '$latest');
  assert.equal(receiptCall.args.receiptType, 'm.read.private');
  assert.equal(store.getState().unreadByRoom.has('!r:hs'), false);

  // Invite user & join by alias & leave
  await store.inviteUser('!r:hs', '@frank:hs');
  assert.ok(session.calls.some((c) => c.cmd === 'backend_invite' && c.args.userId === '@frank:hs'));
  const joinedAlias = await store.joinRoom('#public:hs');
  assert.equal(joinedAlias, '!joined-alias:hs');
  await store.leaveRoom('!joined-alias:hs');
  assert.equal(store.getState().roomsById['!joined-alias:hs'], undefined);

  // A directory join from another server names that server; a plain join sends no via.
  await store.joinRoom('!remote:other.hs', ['other.hs']);
  const joins = session.calls.filter((c) => c.cmd === 'backend_join').map((c) => c.args);
  assert.deepEqual(JSON.parse(JSON.stringify(joins.at(-1))), {
    room: '!remote:other.hs',
    via: ['other.hs'],
  });
  assert.equal('via' in joins.at(-2), false);

  store.dispose();
});


test('a sync gap reloads the room list, invites and account data from the sidecar', async () => {
  const session = fakeSession({ rooms: [makeRoom('!old:hs')] });
  const store = new NativeRoomListStore(session);
  await store.load();
  session.emit({
    type: 'sync',
    roomIds: [],
    ephemeral: [{ roomId: '!old:hs', typingUserIds: ['@other:hs'] }],
  });
  assert.equal(store.getState().typingByRoom['!old:hs'].length, 1);

  session.setRooms([makeRoom('!new:hs')]);
  const start = session.calls.length;
  session.emit({ type: 'sync_gap' });
  await tick();
  await tick();
  assert.ok(store.getState().roomsById['!new:hs']);
  assert.equal(store.getState().roomsById['!old:hs'], undefined);
  assert.equal(store.getState().typingByRoom['!old:hs'], undefined);
  const calls = session.calls.slice(start);
  assert.ok(calls.some(({ cmd }) => cmd === 'backend_invites'));
  assert.ok(calls.some(({ cmd, args }) => cmd === 'backend_get_account_data' && args.eventType === 'm.direct'));
  store.dispose();
});
