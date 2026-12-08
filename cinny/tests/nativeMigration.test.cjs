/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Moving a desktop session to the native backend (issue #296, src/client/nativeMigration.ts): the
// JS device is never taken over, a native session of the same account is restored, a JS-only
// account gets a new native device and keeps its JS data until the history is readable.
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
    { exports, require: (id) => load(path.basename(id), cache), URL },
    { filename }
  );
  return exports;
};
const { planNativeMigration, recoveryStep, canRemoveJsData } = load('nativeMigration');
const plain = (value) => JSON.parse(JSON.stringify(value));

const js = { userId: '@alice:example.org', baseUrl: 'https://matrix.example.org' };
const native = { userId: '@alice:example.org', homeserver: 'https://MATRIX.example.org:443/' };

test('without the native backend everything stays on JS', () => {
  assert.deepEqual(plain(planNativeMigration({ nativeAvailable: false, js, native })), {
    action: 'stay_js',
    reason: 'native_unavailable',
  });
  assert.equal(planNativeMigration({ nativeAvailable: true }).action, 'stay_js');
});

test('a native session of the same account is restored, also with a differently written URL', () => {
  assert.deepEqual(plain(planNativeMigration({ nativeAvailable: true, js, native })), {
    action: 'restore_native',
    homeserver: native.homeserver,
    userId: native.userId,
  });
});

test('a JS-only account logs in as a new device and keeps its JS data', () => {
  const plan = planNativeMigration({ nativeAvailable: true, js });
  assert.deepEqual(plain(plan), {
    action: 'login_new_device',
    homeserver: js.baseUrl,
    userId: js.userId,
    keepJs: true,
  });
  // A native store of another account is not this account's device.
  const other = planNativeMigration({
    nativeAvailable: true,
    js,
    native: { userId: '@bob:example.org', homeserver: 'https://matrix.example.org' },
  });
  assert.equal(other.action, 'login_new_device');
});

test('a rollback keeps the account on JS', () => {
  assert.equal(
    planNativeMigration({ nativeAvailable: true, js, native, rolledBack: true }).reason,
    'rolled_back'
  );
});

const state = (over) => ({
  crossSigning: true,
  crossSigningComplete: true,
  backup: 'unknown',
  backupOnServer: null,
  recovery: 'unknown',
  deviceVerified: false,
  ...over,
});

test('the recovery step follows the encryption state', () => {
  assert.equal(recoveryStep(state({ recovery: 'enabled', backup: 'enabled' })), 'done');
  assert.equal(recoveryStep(state({ recovery: 'incomplete', backup: 'enabled' })), 'done');
  assert.equal(recoveryStep(state({ recovery: 'incomplete' })), 'enter_recovery_key');
  assert.equal(
    recoveryStep(state({ recovery: 'disabled', backupOnServer: true })),
    'enter_recovery_key'
  );
  assert.equal(
    recoveryStep(state({ recovery: 'disabled', backupOnServer: false })),
    'verify_or_set_up'
  );
  assert.equal(
    recoveryStep(state({ recovery: 'disabled', backupOnServer: false, deviceVerified: true })),
    'verify_or_set_up'
  );
  assert.equal(
    recoveryStep(state({ recovery: 'disabled', backupOnServer: true, backup: 'enabled' })),
    'verify_or_set_up'
  );
  assert.equal(
    recoveryStep(state({ recovery: 'enabled', backupOnServer: false })),
    'unlocked_without_backup'
  );
  // Offline the backup question has no answer: wait instead of guessing.
  assert.equal(recoveryStep(state({ recovery: 'unknown', backupOnServer: null })), 'wait');
});

test('JS data goes only once the native device reads its history', () => {
  const plan = planNativeMigration({ nativeAvailable: true, js });
  assert.equal(canRemoveJsData(plan, 'enter_recovery_key'), false);
  assert.equal(canRemoveJsData(plan, 'unlocked_without_backup'), false);
  assert.equal(canRemoveJsData(plan, undefined), false);
  assert.equal(canRemoveJsData(plan, 'done'), true);
  assert.equal(canRemoveJsData({ action: 'stay_js', reason: 'rolled_back' }, 'done'), false);
});
