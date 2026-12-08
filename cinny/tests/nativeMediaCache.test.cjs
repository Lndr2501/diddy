/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The chat's media cache on the native session (src/client/nativeMediaCache.ts): keys per account
// and variant, bounded, least recently used out first.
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
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Number, Map },
    { filename }
  );
  return exports;
};
const { MediaBlobCache, mediaKeyOf, sourceUri } = load('nativeMediaCache');

test('a key names the account, the file and the variant', () => {
  const source = { url: 'mxc://hs/abc' };
  const a = mediaKeyOf('hs|@a:hs', source);
  assert.ok(a);
  assert.notEqual(a, mediaKeyOf('hs|@b:hs', source), 'another account never shares bytes');
  assert.notEqual(a, mediaKeyOf('hs|@a:hs', source, { width: 800, height: 600 }));
  assert.equal(
    mediaKeyOf('hs|@a:hs', source, { width: 800, height: 600, method: 'scale' }),
    mediaKeyOf('hs|@a:hs', source, { width: 800, height: 600 })
  );
});

test('an encrypted file is keyed by the url inside it; a source without a url has no key', () => {
  assert.equal(sourceUri({ file: { url: 'mxc://hs/enc' } }), 'mxc://hs/enc');
  assert.ok(mediaKeyOf('k', { file: { url: 'mxc://hs/enc' } }));
  assert.equal(mediaKeyOf('k', { file: {} }), undefined);
  assert.equal(mediaKeyOf('k', { url: 'https://example.org/x' }), undefined);
});

test('the cache is bounded and drops the least recently used first', () => {
  const cache = new MediaBlobCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
  cache.clear();
  assert.equal(cache.size, 0);
});
