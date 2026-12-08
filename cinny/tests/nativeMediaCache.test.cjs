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
const { MediaBlobCache, mediaKeyOf, sourceUri, sessionMediaCache } = load('nativeMediaCache');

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

test('avatar and chat media caches are bounded to the active session generation', () => {
  let generation = 1;
  const listeners = new Set();
  const session = {
    activeGeneration: () => generation,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (state) => listeners.forEach((listener) => listener({ type: 'state', state }));
  const cacheA = sessionMediaCache(session);
  const key = 'mxc://hs/shared|96';
  cacheA.set(key, new Blob(['A image']));
  assert.equal(sessionMediaCache(session).get(key), cacheA.get(key));
  generation = undefined;
  emit('starting');
  assert.equal(cacheA.size, 0);
  assert.equal(sessionMediaCache(session), undefined);
  generation = 2;
  emit('syncing');
  const cacheB = sessionMediaCache(session);
  assert.notEqual(cacheB, cacheA);
  assert.equal(cacheB.get(key), undefined);
  cacheB.set(key, new Blob(['B image']));
  generation = undefined;
  emit('signed_out');
  assert.equal(cacheB.size, 0);
  assert.equal(listeners.size, 0);
});

test('native layout mounts the viewer and the host owns URLs for viewer blobs', () => {
  const readSource = (file) => fs.readFileSync(path.join(srcDir, '../app', file), 'utf8');
  assert.match(readSource('pages/client/native/NativeClientLayout.tsx'), /<ImageViewerHost \/>/);
  assert.match(readSource('pages/client/native/NativeClientRoot.tsx'), /<JotaiProvider key=\{currentSession\}>/);
  const image = readSource('features/room/native/NativeMedia.tsx');
  assert.match(image, /setViewer\(\{ blob, alt \}\)/);
  const host = readSource('components/image-viewer/ImageViewerHost.tsx');
  assert.match(host, /URL\.createObjectURL\(blob\)/);
  assert.match(host, /return \(\) => URL\.revokeObjectURL\(src\);\s*\}, \[blob\]\)/);
  assert.match(host, /const close = \(\) => setImage\(undefined\)/);
});
