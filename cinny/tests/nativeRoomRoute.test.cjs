/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Room aliases in native room URLs (resolveRouteRoomId in src/client/nativeRoomListStore.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// The code under test runs in its own realm, so compare structure through JSON.
const same = (actual, expected) =>
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)));

const srcDir = path.join(__dirname, '../src/client');
const sharedCache = new Map();
const load = (name, cache = sharedCache) => {
  if (cache.has(name)) return cache.get(name);
  const filename = path.join(srcDir, `${name}.ts`);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(name, exports);
  vm.runInNewContext(
    compiled,
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Error, Array, Object, Map, Set, WeakMap, Promise, JSON },
    { filename }
  );
  return exports;
};

const { resolveRouteRoomId } = load('nativeRoomListStore');

const rooms = {
  '!a:hs': { roomId: '!a:hs', canonicalAlias: '#lobby:hs' },
  '!b:hs': { roomId: '!b:hs', canonicalAlias: null },
};

test('a room id stays as it is', () => {
  assert.equal(resolveRouteRoomId(rooms, '!b:hs'), '!b:hs');
  assert.equal(resolveRouteRoomId({}, '!unknown:hs'), '!unknown:hs');
});

test('an alias resolves to the joined room that has it', () => {
  assert.equal(resolveRouteRoomId(rooms, '#lobby:hs'), '!a:hs');
});

test('an alias no joined room has resolves to nothing', () => {
  assert.equal(resolveRouteRoomId(rooms, '#other:hs'), undefined);
  assert.equal(resolveRouteRoomId({}, '#lobby:hs'), undefined);
});
