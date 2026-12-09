// Desktop hot paths: pure helpers behind the memoized selectors, presence/typing equality,
// the single-pass member sort, track-card ticking and the visible-only interval.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { atom, createStore } = require('jotai');

const appDir = path.join(__dirname, '../src/app');
const load = (file, requires = {}, globals = {}) => {
  const out = ts.transpileModule(fs.readFileSync(path.join(appDir, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exported = {};
  vm.runInNewContext(out, {
    exports: exported,
    require: (id) => {
      if (!(id in requires)) throw new Error(`unexpected import ${id} in ${file}`);
      return requires[id];
    },
    ...globals,
  });
  return exported;
};
const reactStub = { useCallback: (fn) => fn, useMemo: (fn) => fn() };

const unread = (total, highlight, from = null) => ({ total, highlight, from });
const unreadEqual = (a, b) =>
  a.total === b.total &&
  a.highlight === b.highlight &&
  (a.from === null) === (b.from === null) &&
  (a.from === null || (a.from.size === b.from.size && [...a.from].every((x) => b.from.has(x))));

test('unread: two read rooms (undefined) are equal, so they do not re-render', () => {
  const mod = load('state/hooks/unread.ts', {
    react: reactStub,
    jotai: { useAtomValue: () => undefined },
    'jotai/utils': { selectAtom: () => undefined },
    '../room/roomToUnread': { roomToUnreadAtom: {}, unreadEqual },
  });
  assert.equal(mod.compareUnreadEqual(undefined, undefined), true);
  assert.equal(mod.compareUnreadEqual(undefined, unread(1, 0)), false);
  assert.equal(mod.compareUnreadEqual(unread(1, 0), unread(1, 0)), true);
  assert.equal(mod.compareUnreadEqual(unread(1, 0), unread(2, 0)), false);

  const map = (entries) => new Map(Object.entries(entries));
  assert.equal(mod.getUnreadLevel(map({})), 'none');
  assert.equal(mod.getUnreadLevel(map({ a: unread(0, 0) })), 'none');
  assert.equal(mod.getUnreadLevel(map({ a: unread(3, 0), b: unread(1, 0) })), 'unread');
  assert.equal(mod.getUnreadLevel(map({ a: unread(3, 0), b: unread(1, 1) })), 'highlight');
  assert.equal(mod.hasUnreadHighlight(map({ a: unread(3, 0) })), false);
  assert.equal(mod.hasUnreadHighlight(map({ a: unread(3, 0), b: unread(1, 2) })), true);

  const rooms = mod.getRoomsUnread(['a', 'x'], map({ a: unread(2, 1) }));
  assert.equal(rooms.total, 2);
  assert.equal(mod.getRoomsUnread(['x'], map({ a: unread(2, 1) })), undefined);
});

test('unread level: new messages in an unread room keep the same level', () => {
  const mod = load('state/hooks/unread.ts', {
    react: reactStub,
    jotai: { useAtomValue: () => undefined },
    'jotai/utils': { selectAtom: () => undefined },
    '../room/roomToUnread': { roomToUnreadAtom: {}, unreadEqual },
  });
  const base = new Map([['a', unread(1, 0)]]);
  const more = new Map([
    ['a', unread(2, 0)],
    ['b', unread(5, 0)],
  ]);
  // the favicon effect depends on this value: equal levels mean no new favicon
  assert.equal(mod.getUnreadLevel(base), mod.getUnreadLevel(more));
});

test('typing members: equal lists and the shared empty list', () => {
  const mod = load('hooks/useRoomTypingMembers.ts', {
    jotai: { useAtomValue: () => undefined },
    'jotai/utils': { selectAtom: () => undefined },
    react: reactStub,
    '../state/typingMembers': { roomIdToTypingMembersAtom: {} },
  });
  const a = [{ userId: '@a:x', ts: 1 }];
  assert.equal(mod.equalTypingMembers(a, a), true);
  assert.equal(mod.equalTypingMembers(a, [{ userId: '@a:x', ts: 1 }]), true);
  assert.equal(mod.equalTypingMembers(a, [{ userId: '@a:x', ts: 2 }]), false);
  assert.equal(mod.equalTypingMembers(a, []), false);
});

test('presence: same data is equal, a new lastActiveTs is not; shown presence ignores the clock', () => {
  const mod = load('hooks/useUserPresence.ts', {
    react: { useEffect() {}, useState() {} },
    'matrix-js-sdk': { UserEvent: {} },
    './useMatrixClient': {},
  });
  const p = { presence: 'online', status: 's', active: true, lastActiveTs: 5 };
  assert.equal(mod.equalPresence(p, { ...p }), true);
  assert.equal(mod.equalPresence(p, { ...p, lastActiveTs: 6 }), false);
  assert.equal(mod.equalPresence(undefined, undefined), true);
  assert.equal(mod.equalPresence(p, undefined), false);

  const shown = load('utils/presenceState.ts');
  assert.equal(shown.sameShownPresence({ state: 'online' }, { state: 'online' }), true);
  assert.equal(
    shown.sameShownPresence({ state: 'online', message: 'a' }, { state: 'online', message: 'b' }),
    false
  );
  assert.equal(shown.sameShownPresence(undefined, undefined), true);
  assert.equal(shown.sameShownPresence({ state: 'idle' }, undefined), false);
});

test('presence: reuse switches to the new user on the first render before the effect runs', () => {
  const users = new Map([
    [
      '@a:x',
      {
        userId: '@a:x',
        presence: 'online',
        presenceStatusMsg: 'hi',
        currentlyActive: true,
        getLastActiveTs: () => 10,
        on() {},
        removeListener() {},
      },
    ],
    [
      '@b:x',
      {
        userId: '@b:x',
        presence: 'offline',
        presenceStatusMsg: 'bye',
        currentlyActive: false,
        getLastActiveTs: () => 20,
        on() {},
        removeListener() {},
      },
    ],
  ]);
  let state;
  let initialized = false;
  const mod = load('hooks/useUserPresence.ts', {
    react: {
      useEffect() {},
      useState(init) {
        if (!initialized) {
          state = init();
          initialized = true;
        }
        return [
          state,
          (updater) => {
            state = typeof updater === 'function' ? updater(state) : updater;
          },
        ];
      },
    },
    'matrix-js-sdk': { UserEvent: {} },
    './useMatrixClient': {
      useMatrixClient: () => ({ getUser: (id) => users.get(id) ?? null }),
      useMatrixClientOptional: () => ({ getUser: (id) => users.get(id) ?? null }),
    },
  });
  assert.equal(mod.useUserPresence('@a:x')?.presence, 'online');
  // before useEffect fires on row reuse, render must already return the next user's state
  assert.equal(mod.useUserPresence('@b:x')?.presence, 'offline');
  assert.equal(mod.useUserPresence(undefined), undefined);
});

test('member sort: precomputed power sort matches all real MemberSort modes with name ties and reads power once', () => {
  const { MemberSort, sortMembersWithPower, useMemberPowerSort } = load('hooks/useMemberSort.ts', {
    react: reactStub,
  });
  let seed = 7;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const modes = [
    MemberSort.Ascending,
    MemberSort.Descending,
    MemberSort.NewestFirst,
    MemberSort.Oldest,
  ];
  const names = ['Alice', 'alice', 'Bob', 'bob', 'carol', 'Carol'];
  for (let round = 0; round < 25; round += 1) {
    const members = Array.from({ length: 40 }, (_, i) => {
      const ts = rand(10) * 1000;
      return {
        userId: `@u${i}:x`,
        power: [0, 50, 100][rand(3)],
        name: names[rand(names.length)],
        events: { member: { getTs: () => ts } },
      };
    });
    const creators = new Set(['@u0:x', '@u5:x']);
    const powerById = new Map(members.map((m) => [m.userId, m.power]));
    const powerSort = useMemberPowerSort(creators, (id) => powerById.get(id) ?? 0);
    for (const mode of modes) {
      let lookups = 0;
      const expected = [...members].sort(mode).sort(powerSort);
      const actual = sortMembersWithPower(
        [...members],
        creators,
        (id) => {
          lookups += 1;
          return powerById.get(id) ?? 0;
        },
        mode
      );
      assert.deepEqual(
        actual.map((m) => m.userId),
        expected.map((m) => m.userId)
      );
      assert.equal(lookups, members.length - creators.size);
    }
  }
});

test('track card ticks only while playing, with a length, before its end', () => {
  const { trackTicks } = load('plugins/botCard.ts', { URL });
  const base = { state: 'playing', position: 10, startedAt: 1000, duration: 100 };
  assert.equal(trackTicks(base, 5000), true);
  assert.equal(trackTicks({ ...base, state: 'paused' }, 5000), false);
  assert.equal(trackTicks({ ...base, duration: undefined }, 5000), false);
  assert.equal(trackTicks({ ...base, startedAt: undefined }, 5000), false);
  assert.equal(trackTicks({ ...base, position: undefined }, 5000), false);
  // 10s + 90s elapsed reaches the 100s length: an old card in the history stops
  assert.equal(trackTicks(base, 1000 + 90_000), false);
  assert.equal(trackTicks(base, 1000 + 1_000_000), false);
});

test('sameJson: deep equality that ignores undefined keys', () => {
  const { sameJson, keepSame } = load('utils/sameJson.ts');
  assert.equal(sameJson({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(sameJson({ a: 1, b: undefined }, { a: 1 }), true);
  assert.equal(sameJson({ a: 1 }, { a: 2 }), false);
  assert.equal(sameJson([1, 2], [1, 2, 3]), false);
  assert.equal(sameJson([], {}), false);
  assert.equal(sameJson(null, {}), false);
  assert.equal(sameJson(NaN, NaN), true);
  const prev = { a: 1 };
  assert.equal(keepSame(prev, { a: 1 }), prev);
  const next = { a: 2 };
  assert.equal(keepSame(prev, next), next);
  assert.equal(keepSame(undefined, next), next);
});

test('visibleInterval: clears while hidden, restarts after fireOnVisible, and follows Electron window visibility', () => {
  const docListeners = new Set();
  const bridgeListeners = new Set();
  let docVisibility = 'hidden';
  let nativeVisible = true;
  let nextId = 1;
  const activeTimers = new Map();
  const events = [];
  const document = {
    get visibilityState() {
      return docVisibility;
    },
    addEventListener: (_type, fn) => docListeners.add(fn),
    removeEventListener: (_type, fn) => docListeners.delete(fn),
  };
  const window = {
    __DIDDY_WINDOW_VISIBILITY__: {
      isVisible: () => nativeVisible,
      subscribe: (fn) => {
        bridgeListeners.add(fn);
        return () => bridgeListeners.delete(fn);
      },
    },
    setInterval: (fn) => {
      const id = nextId++;
      activeTimers.set(id, fn);
      events.push('start');
      return id;
    },
    clearInterval: (id) => {
      activeTimers.delete(id);
      events.push('clear');
    },
  };
  const emitDoc = () => docListeners.forEach((fn) => fn());
  const emitBridge = () => bridgeListeners.forEach((fn) => fn(nativeVisible));

  const { setVisibleInterval, isPageVisible } = load(
    'utils/visibleInterval.ts',
    {},
    { window, document, Date }
  );
  let runs = 0;
  const stop = setVisibleInterval(
    () => {
      runs += 1;
      events.push('run');
    },
    60_000,
    { fireOnVisible: true }
  );
  assert.equal(activeTimers.size, 0, 'hidden on mount: no interval scheduled');
  assert.equal(isPageVisible(), false);

  docVisibility = 'visible';
  emitDoc();
  assert.equal(runs, 1, 'visible again: runs immediately');
  assert.deepEqual(events, ['run', 'start'], 'interval restarts only after fireOnVisible runs');
  assert.equal(activeTimers.size, 1);

  // duplicate visible event does not double-fire
  emitDoc();
  assert.equal(runs, 1);

  // Electron minimised with backgroundThrottling: false keeps document.visibilityState === visible
  nativeVisible = false;
  emitBridge();
  assert.equal(isPageVisible(), false);
  assert.equal(activeTimers.size, 0, 'minimised native window clears the interval');

  nativeVisible = true;
  emitBridge();
  assert.equal(isPageVisible(), true);
  assert.equal(runs, 2, 'restored native window triggers fireOnVisible');
  assert.equal(activeTimers.size, 1);

  stop();
  assert.equal(activeTimers.size, 0);
  assert.equal(docListeners.size, 0);
  assert.equal(bridgeListeners.size, 0);

  // without fireOnVisible, returning before ms only restarts the timer
  docVisibility = 'hidden';
  const stop2 = setVisibleInterval(() => (runs += 1), 60_000);
  assert.equal(activeTimers.size, 0);
  docVisibility = 'visible';
  emitDoc();
  assert.equal(runs, 2);
  assert.equal(activeTimers.size, 1);
  stop2();
});

test('stored ancestors are computed once per stored map and room', () => {
  let calls = 0;
  const mod = load('state/hooks/roomList.ts', {
    jotai: {},
    'jotai/utils': { selectAtom: () => undefined },
    react: reactStub,
    '../../utils/room': {
      getAllParents: (map, id) => {
        calls += 1;
        return new Set(map.get(id) ?? []);
      },
      isRoom: () => true,
      isSpace: () => true,
      isUnsupportedRoom: () => false,
    },
    '../room-list/utils': { compareRoomsEqual: () => true },
  });
  const map = new Map([['!r', new Set(['!s'])]]);
  assert.equal(mod.getStoredAllParents(map, '!r').has('!s'), true);
  mod.getStoredAllParents(map, '!r');
  assert.equal(calls, 1);
  // a new stored map (every atom update makes one) is read again
  const next = new Map([['!r', new Set(['!t'])]]);
  assert.equal(mod.getStoredAllParents(next, '!r').has('!t'), true);
  assert.equal(calls, 2);
});

test('setting setter: an unchanged value writes nothing', () => {
  const store = createStore();
  const settingsAtom = atom({ a: 1, b: 2 });
  let writes = 0;
  const writable = atom(
    (get) => get(settingsAtom),
    (get, set, value) => {
      writes += 1;
      set(settingsAtom, value);
    }
  );
  const mod = load('state/hooks/settings.ts', {
    jotai: {
      atom,
      useAtomValue: () => undefined,
      useSetAtom: (a) => (value) => store.set(a, value),
    },
    'jotai/utils': { selectAtom: () => undefined },
    react: reactStub,
    '../settings': { settingsAtom: undefined },
  });
  const set = mod.useSetSetting(writable, 'a');
  set(1);
  set((v) => v);
  assert.equal(writes, 0);
  set(5);
  set((v) => v + 1);
  assert.equal(writes, 2);
  assert.equal(JSON.stringify(store.get(settingsAtom)), JSON.stringify({ a: 6, b: 2 }));
});
