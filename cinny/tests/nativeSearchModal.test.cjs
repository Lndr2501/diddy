/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
  const fn = vm.runInThisContext(`(function(exports, require) {\n${compiled}\n})`, { filename });
  fn(exports, (id) => load(path.basename(id), cache));
  return exports;
};

const mod = load('nativeSearchModal');

const makeRoom = (roomId, name, extra = {}) => ({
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
  notifications: 0,
  highlights: 0,
  ...extra,
});

test('parseNativeSearchQuery extracts #, *, @ prefixes and trims', () => {
  assert.deepEqual(mod.parseNativeSearchQuery('  #dev  '), { filter: 'rooms', term: 'dev' });
  assert.deepEqual(mod.parseNativeSearchQuery('*team'), { filter: 'spaces', term: 'team' });
  assert.deepEqual(mod.parseNativeSearchQuery('@anton'), { filter: 'directs', term: 'anton' });
  assert.deepEqual(mod.parseNativeSearchQuery('hello'), { filter: undefined, term: 'hello' });
  assert.deepEqual(mod.parseNativeSearchQuery('#'), { filter: 'rooms', term: '' });
});

test('buildDmUserByRoom inverts m.direct keeping first user per room', () => {
  const map = mod.buildDmUserByRoom({
    '@anton:test.local': ['!dm1:test.local', '!dm2:test.local'],
    '@kim:test.local': ['!dm2:test.local', '!dm3:test.local'],
  });
  assert.equal(map.get('!dm1:test.local'), '@anton:test.local');
  assert.equal(map.get('!dm2:test.local'), '@anton:test.local');
  assert.equal(map.get('!dm3:test.local'), '@kim:test.local');
});

test('partitionNativeSearchRooms, selectNativeSearchTargets, and selectTopActiveNativeRooms', () => {
  const roomsById = {
    '!r1:hs': makeRoom('!r1:hs', 'Alpha'),
    '!r2:hs': makeRoom('!r2:hs', 'Beta'),
    '!dm1:hs': makeRoom('!dm1:hs', 'Anton', { isDirect: true }),
    '!sp1:hs': makeRoom('!sp1:hs', 'Team', { isSpace: true }),
  };
  const directRoomIds = new Set(['!dm1:hs']);
  const part = mod.partitionNativeSearchRooms(roomsById, directRoomIds, ['!sp1:hs'], ['!dm1:hs']);
  assert.deepEqual(part.rooms.sort(), ['!r1:hs', '!r2:hs']);
  assert.deepEqual(part.directs, ['!dm1:hs']);
  assert.deepEqual(part.spaces, ['!sp1:hs']);

  assert.deepEqual(
    mod.selectNativeSearchTargets(undefined, part.rooms, part.directs, part.spaces).length,
    4
  );
  assert.deepEqual(mod.selectNativeSearchTargets('spaces', part.rooms, part.directs, part.spaces), [
    '!sp1:hs',
  ]);

  const activity = { '!r1:hs': 100, '!r2:hs': 300, '!dm1:hs': 200 };
  assert.deepEqual(
    mod.selectTopActiveNativeRooms(
      undefined,
      part.rooms,
      part.directs,
      part.spaces,
      activity,
      roomsById
    ),
    ['!r2:hs', '!dm1:hs', '!r1:hs']
  );
  assert.deepEqual(
    mod.selectTopActiveNativeRooms('spaces', part.rooms, part.directs, part.spaces, activity, roomsById),
    ['!sp1:hs']
  );
});

test('nativeSearchStringsForRoom includes DM localpart, userId, and canonicalAlias', () => {
  const roomsById = {
    '!dm1:hs': makeRoom('!dm1:hs', 'Anton', { isDirect: true }),
    '!dev:hs': makeRoom('!dev:hs', 'Diddy Dev', { canonicalAlias: '#dev:hs' }),
    '!plain:hs': makeRoom('!plain:hs', 'Plain'),
  };
  const dmByRoom = new Map([['!dm1:hs', '@anton:hs']]);
  assert.deepEqual(mod.nativeSearchStringsForRoom('!dm1:hs', roomsById, dmByRoom), [
    'Anton',
    'anton',
    '@anton:hs',
  ]);
  assert.deepEqual(mod.nativeSearchStringsForRoom('!dev:hs', roomsById, dmByRoom), [
    'Diddy Dev',
    '#dev:hs',
  ]);
  assert.equal(mod.nativeSearchStringsForRoom('!plain:hs', roomsById, dmByRoom), 'Plain');
});

test('resolveNativeSearchParents returns top-level orphan and direct parent', () => {
  const roomToParents = new Map([
    ['!sub:hs', new Set(['!top:hs'])],
    ['!room:hs', new Set(['!sub:hs'])],
  ]);
  const res = mod.resolveNativeSearchParents('!room:hs', roomToParents, ['!top:hs']);
  assert.deepEqual(res, { orphanParent: '!top:hs', directParent: '!sub:hs' });
});
