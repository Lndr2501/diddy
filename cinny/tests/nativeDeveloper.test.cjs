/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Developer tools on the native backend list the known account-data keys first, then the others.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const load = (file, deps = {}) => {
  const source = fs.readFileSync(path.join(__dirname, '../src/client', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  // eslint-disable-next-line no-new-func, global-require, import/no-dynamic-require -- test helper
  new Function('exports', 'require', outputText)(exports, (id) => (id in deps ? deps[id] : require(id)));
  return exports;
};
const KNOWN = ['m.direct', 'm.push_rules'];
const { mergeAccountDataTypes, getNativeAccessToken, listNativeAccountDataTypes } = load(
  'nativeDeveloper.ts',
  { './nativeAccountData': { KNOWN_NATIVE_ACCOUNT_DATA_KEYS: KNOWN } }
);

test('known keys come first, the others follow sorted without doubles', () => {
  assert.deepEqual(mergeAccountDataTypes(['z.type', 'm.push_rules', 'a.type', 'a.type']), [
    'm.direct',
    'm.push_rules',
    'a.type',
    'z.type',
  ]);
  assert.deepEqual(mergeAccountDataTypes(undefined), KNOWN);
});

test('a helper without the list command keeps the known keys', async () => {
  const session = { call: async () => Promise.reject(new Error('unknown command')) };
  assert.deepEqual(await listNativeAccountDataTypes(session), KNOWN);
});

test('the access token is the one the helper returns, an empty answer is an error', async () => {
  assert.equal(await getNativeAccessToken({ call: async () => ({ accessToken: 'tok' }) }), 'tok');
  await assert.rejects(getNativeAccessToken({ call: async () => ({}) }));
});
