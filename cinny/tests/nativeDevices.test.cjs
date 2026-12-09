/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Settings > Devices on the native backend: the other sessions list is sorted without the current
// device, and a password challenge is only offered when the server asks for exactly that stage.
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
const { sortOtherDevices, passwordStepOffered } = load('nativeDevices.ts');

const device = (deviceId, extra) => ({
  deviceId,
  displayName: deviceId,
  verified: false,
  lastSeenTs: null,
  lastSeenIp: null,
  isCurrent: false,
  ...extra,
});

test('other devices exclude the current one and show the latest activity first', () => {
  const sorted = sortOtherDevices([
    device('OLD', { lastSeenTs: 1000 }),
    device('ME', { isCurrent: true, lastSeenTs: 9999 }),
    device('NEW', { lastSeenTs: 5000 }),
    device('NEVER', { lastSeenTs: null }),
  ]);
  assert.deepEqual(
    sorted.map((d) => d.deviceId),
    ['NEW', 'OLD', 'NEVER']
  );
});

test('the password step is offered only for a password-only flow with a session', () => {
  assert.equal(passwordStepOffered(undefined), false);
  assert.equal(passwordStepOffered({ flows: [{ stages: ['m.login.password'] }] }), false);
  assert.equal(
    passwordStepOffered({ flows: [{ stages: ['m.login.password'] }], session: 'abc' }),
    true
  );
  assert.equal(
    passwordStepOffered({
      flows: [{ stages: ['m.login.sso'] }],
      session: 'abc',
    }),
    false
  );
  assert.equal(
    passwordStepOffered({
      flows: [{ stages: ['m.login.sso', 'm.login.password'] }],
      session: 'abc',
    }),
    false
  );
});
