/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The device commands of the page bridge (src/client/rustBackend.ts, #312): command names and
// argument shapes the sidecar expects (rust-core/src/devices.rs), and that the password only
// travels inside the one `auth` argument of backend_delete_devices.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const calls = [];
let answer = () => undefined;
const stubs = {
  tauri: {
    canInvoke: () => true,
    invoke: async (cmd, args) => {
      calls.push({ cmd, args: args === undefined ? undefined : JSON.parse(JSON.stringify(args)) });
      return answer(cmd, args);
    },
  },
  backendSyncLoop: { runBackendSyncLoop: async () => undefined },
};
const filename = path.join(__dirname, '../src/client/rustBackend.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const moduleExports = {};
vm.runInNewContext(
  compiled,
  { exports: moduleExports, require: (id) => stubs[path.basename(id)], Promise },
  { filename }
);
const bridge = moduleExports;
const plain = (value) => JSON.parse(JSON.stringify(value));

test('devices and rename call the sidecar commands', async () => {
  calls.length = 0;
  answer = () => [{ deviceId: 'A', isCurrent: true }];
  assert.deepEqual(plain(await bridge.backendDevices()), [{ deviceId: 'A', isCurrent: true }]);
  answer = () => undefined;
  await bridge.backendRenameDevice('A', 'Laptop');
  assert.deepEqual(plain(calls), [
    { cmd: 'backend_devices' },
    { cmd: 'backend_rename_device', args: { deviceId: 'A', displayName: 'Laptop' } },
  ]);
});

test('deleting devices starts without auth, then carries the password and the session', async () => {
  calls.length = 0;
  answer = () => ({ deleted: false, uia: { flows: [{ stages: ['m.login.password'] }], session: 's1' } });
  const first = plain(await bridge.backendDeleteDevices(['A', 'B']));
  assert.equal(first.deleted, false);
  assert.equal(first.uia.session, 's1');
  answer = () => ({ deleted: true });
  assert.deepEqual(
    plain(await bridge.backendDeleteDevices(['A', 'B'], { password: 'pw', session: first.uia.session })),
    { deleted: true }
  );
  assert.deepEqual(plain(calls), [
    { cmd: 'backend_delete_devices', args: { deviceIds: ['A', 'B'] } },
    {
      cmd: 'backend_delete_devices',
      args: { deviceIds: ['A', 'B'], auth: { password: 'pw', session: 's1' } },
    },
  ]);
  assert.ok(!JSON.stringify(calls[0]).includes('auth'), 'the first call has no auth');
});
