'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTs(relPath, mocks = {}) {
  const fullPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require(spec) {
      if (spec in mocks) return mocks[spec];
      throw new Error(`Unexpected import ${spec} from ${relPath}`);
    },
  };
  vm.runInNewContext(outputText, sandbox, { filename: fullPath });
  return mod.exports;
}

const nativeBackendError = loadTs('src/client/nativeBackendError.ts');
const nativeDevices = loadTs('src/client/nativeDevices.ts', {
  './nativeBackendError': nativeBackendError,
});

test('splitNativeDevices separates current device and sorts others by lastSeenTs descending', () => {
  const list = [
    { deviceId: 'OLD', displayName: 'Old', verified: false, lastSeenTs: 100, lastSeenIp: null, isCurrent: false },
    { deviceId: 'NONE', displayName: 'Unknown', verified: false, lastSeenTs: null, lastSeenIp: null, isCurrent: false },
    { deviceId: 'CUR', displayName: 'Diddy', verified: true, lastSeenTs: 200, lastSeenIp: '127.0.0.1', isCurrent: true },
    { deviceId: 'NEW', displayName: 'Phone', verified: true, lastSeenTs: 500, lastSeenIp: '10.0.0.2', isCurrent: false },
  ];

  const [current, others] = nativeDevices.splitNativeDevices(list, 'CUR');
  assert.equal(current.deviceId, 'CUR');
  assert.deepEqual(
    others.map((d) => d.deviceId),
    ['NEW', 'OLD', 'NONE']
  );
});

test('splitNativeDevices falls back to currentDeviceId when isCurrent is false', () => {
  const list = [
    { deviceId: 'A', displayName: 'A', verified: false, lastSeenTs: 10, lastSeenIp: null, isCurrent: false },
    { deviceId: 'B', displayName: 'B', verified: false, lastSeenTs: 20, lastSeenIp: null, isCurrent: false },
  ];

  const [current, others] = nativeDevices.splitNativeDevices(list, 'A');
  assert.equal(current.deviceId, 'A');
  assert.deepEqual(
    others.map((d) => d.deviceId),
    ['B']
  );
});

test('toMatrixDevice maps BackendDevice fields to IMyDevice', () => {
  const mapped = nativeDevices.toMatrixDevice({
    deviceId: 'DEV1',
    displayName: 'Laptop',
    verified: true,
    lastSeenTs: 12345,
    lastSeenIp: '192.168.1.5',
    isCurrent: true,
  });
  assert.deepEqual(mapped, {
    device_id: 'DEV1',
    display_name: 'Laptop',
    last_seen_ts: 12345,
    last_seen_ip: '192.168.1.5',
  });

  const sparse = nativeDevices.toMatrixDevice({
    deviceId: 'DEV2',
    displayName: null,
    verified: false,
    lastSeenTs: null,
    lastSeenIp: null,
    isCurrent: false,
  });
  assert.deepEqual(sparse, {
    device_id: 'DEV2',
    display_name: undefined,
    last_seen_ts: undefined,
    last_seen_ip: undefined,
  });
});

test('fetchNativeDevices, renameNativeDevice and deleteNativeDevices call expected commands', async () => {
  const calls = [];
  const session = {
    async call(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === 'backend_devices') {
        return [{ deviceId: 'DEV1', displayName: 'Diddy', verified: true, lastSeenTs: 1, lastSeenIp: null, isCurrent: true }];
      }
      if (cmd === 'backend_rename_device') return null;
      if (cmd === 'backend_delete_devices') {
        if (!args.auth) {
          return {
            deleted: false,
            uia: { session: 's1', flows: [{ stages: ['m.login.password'] }] },
          };
        }
        return { deleted: true };
      }
      throw new Error(`unexpected ${cmd}`);
    },
  };

  const list = await nativeDevices.fetchNativeDevices(session);
  assert.equal(list.length, 1);

  await nativeDevices.renameNativeDevice(session, 'DEV1', '  Work Mac  ');
  assert.deepEqual(calls[1], {
    cmd: 'backend_rename_device',
    args: { deviceId: 'DEV1', displayName: 'Work Mac' },
  });

  await assert.rejects(() => nativeDevices.renameNativeDevice(session, 'DEV1', '   '));

  const challenge = await nativeDevices.deleteNativeDevices(session, ['OTHER', 'OTHER']);
  assert.equal(challenge.deleted, false);
  assert.equal(nativeDevices.uiaSupportsPassword(challenge.uia), true);
  assert.deepEqual(calls[2], {
    cmd: 'backend_delete_devices',
    args: { deviceIds: ['OTHER'] },
  });

  const done = await nativeDevices.deleteNativeDevices(session, ['OTHER'], {
    password: 'secret',
    session: 's1',
  });
  assert.deepEqual(done, { deleted: true });
  assert.deepEqual(calls[3], {
    cmd: 'backend_delete_devices',
    args: { deviceIds: ['OTHER'], auth: { password: 'secret', session: 's1' } },
  });
});

test('uiaSupportsPassword rejects missing session or non-password flows', () => {
  assert.equal(nativeDevices.uiaSupportsPassword(undefined), false);
  assert.equal(
    nativeDevices.uiaSupportsPassword({ flows: [{ stages: ['m.login.password'] }], session: null }),
    false
  );
  assert.equal(
    nativeDevices.uiaSupportsPassword({ flows: [{ stages: ['m.login.sso'] }], session: 's1' }),
    false
  );
  assert.equal(
    nativeDevices.uiaSupportsPassword({
      flows: [{ stages: ['m.login.password', 'm.login.email.identity'] }],
      session: 's1',
    }),
    false
  );
  assert.equal(
    nativeDevices.uiaSupportsPassword({
      flows: [{ stages: ['m.login.sso'] }, { stages: ['m.login.password'] }],
      session: 's1',
    }),
    true
  );
});
