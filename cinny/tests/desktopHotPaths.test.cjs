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

test('member sort: one combined sort equals power sort after the chosen sort', () => {
  const { thenSort } = load('hooks/useMemberSort.ts', { react: reactStub });
  let seed = 7;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 50; round += 1) {
    const members = Array.from({ length: 40 }, (_, i) => ({
      userId: `@u${i}:x`,
      power: [0, 50, 100][rand(3)],
      name: `n${rand(8)}`,
    }));
    const power = (a, b) => b.power - a.power;
    // like MemberSort.Ascending: never 0, so ties keep a defined order
    const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const two = [...members].sort(byName).sort(power);
    const one = [...members].sort(thenSort(power, byName));
    assert.deepEqual(
      one.map((m) => m.userId),
      two.map((m) => m.userId)
    );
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

test('visibleInterval: fireOnVisible runs right when the window returns', () => {
  const listeners = new Map();
  let visibility = 'hidden';
  let tick;
  let cleared = false;
  const document = {
    get visibilityState() {
      return visibility;
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const window = {
    setInterval: (fn) => {
      tick = fn;
      return 1;
    },
    clearInterval: () => {
      cleared = true;
    },
  };
  const { setVisibleInterval } = load('utils/visibleInterval.ts', {}, { window, document, Date });
  let runs = 0;
  const stop = setVisibleInterval(() => (runs += 1), 60_000, { fireOnVisible: true });
  tick();
  assert.equal(runs, 0, 'hidden: no run');
  visibility = 'visible';
  listeners.get('visibilitychange')();
  assert.equal(runs, 1, 'visible again: runs although the interval is not overdue');
  stop();
  assert.equal(cleared, true);
  assert.equal(listeners.size, 0);

  // without the option the old behaviour stays: only an overdue run fires on return
  visibility = 'hidden';
  const stop2 = setVisibleInterval(() => (runs += 1), 60_000);
  visibility = 'visible';
  listeners.get('visibilitychange')();
  assert.equal(runs, 1);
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
