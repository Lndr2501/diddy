/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The status becomes the same Matrix presence on the native backend as in the JS shell.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const load = (file) => {
  const source = fs.readFileSync(path.join(__dirname, '../src/client', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  // eslint-disable-next-line no-new-func -- test helper: evaluates the transpiled module
  new Function('exports', 'require', outputText)(exports, require);
  return exports;
};
const { setNativePresence } = load('nativePresence.ts');

const recorder = () => {
  const calls = [];
  return { calls, call: async (cmd, args) => calls.push([cmd, args]) };
};

test('a plain presence has no status message', async () => {
  const session = recorder();
  await setNativePresence(session, { presence: 'unavailable' });
  assert.deepEqual(session.calls, [['backend_set_presence', { presence: 'unavailable' }]]);
});

test('do not disturb sends its status message', async () => {
  const session = recorder();
  await setNativePresence(session, { presence: 'online', statusMsg: 'Do not disturb' });
  assert.deepEqual(session.calls, [
    ['backend_set_presence', { presence: 'online', statusMsg: 'Do not disturb' }],
  ]);
});
