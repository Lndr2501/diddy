/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads CommonJS. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const setup = (invoke) => {
  const cache = new Map([['../app/plugins/tauri', { invoke }]]);
  const load = (id) => {
    if (cache.has(id)) return cache.get(id);
    const filename = path.join(__dirname, '../src/client', `${id}.ts`);
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const exports = {};
    cache.set(id, exports);
    const run = vm.runInThisContext(`(function (exports, require) { ${outputText}\n})`, {
      filename,
    });
    run(exports, load);
    return exports;
  };
  return {
    bridge: load('./rustBackend'),
    admin: load('./nativeRoomAdmin'),
    NativeBackendError: load('./nativeBackendError').NativeBackendError,
  };
};

const roomId = '!room:hs';
const userId = '@bob:hs';

test('Cinny forwards account, notification and room commands under their sidecar names', async () => {
  const calls = [];
  const options = { is_direct: true, invite: [userId], encrypted: true };
  const eventType = 'app.diddy.settings';
  const content = { theme: 'dark' };
  const rules = { global: { room: [] } };
  const { bridge } = setup(async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'backend_get_account_data') return args.roomId ? content : null;
    if (cmd === 'backend_push_rules') return rules;
    if (cmd === 'backend_create_room') return roomId;
    return null;
  });
  assert.equal(await bridge.backendGetAccountData(eventType), null);
  assert.equal(await bridge.backendGetAccountData(eventType, roomId), content);
  await bridge.backendSetAccountData(eventType, content, roomId);
  assert.equal(await bridge.backendPushRules(), rules);
  await bridge.backendSetRoomNotificationMode(roomId, 'mentions');
  assert.equal(await bridge.backendCreateRoom(options), roomId);
  await bridge.backendInvite(roomId, userId);
  assert.deepEqual(calls, [
    ['backend_get_account_data', { eventType, roomId: undefined }],
    ['backend_get_account_data', { eventType, roomId }],
    ['backend_set_account_data', { eventType, content, roomId }],
    ['backend_push_rules', undefined],
    ['backend_set_room_notification_mode', { roomId, mode: 'mentions' }],
    ['backend_create_room', { options }],
    ['backend_invite', { roomId, userId }],
  ]);
});

test('power levels retain other users and room policy, and name and topic use separate state events', async () => {
  const original = {
    users: { '@alice:hs': 100, [userId]: 0 },
    events: { 'm.room.topic': 50 },
    'com.example.extension': { setting: 3 },
  };
  const calls = [];
  const { admin } = setup(async (cmd, args) => {
    calls.push([cmd, args]);
    return cmd === 'backend_room_state' ? [{ content: original }] : '$event';
  });
  assert.equal(await admin.backendSetPowerLevel(roomId, userId, 50), '$event');
  await admin.backendSetRoomNameTopic(roomId, undefined, '');
  await admin.backendSetRoomNameTopic(roomId, 'new name', 'new topic');
  assert.deepEqual(calls, [
    ['backend_room_state', { roomId, eventType: 'm.room.power_levels', stateKey: '' }],
    [
      'backend_send_state',
      {
        roomId,
        eventType: 'm.room.power_levels',
        stateKey: '',
        content: { ...original, users: { '@alice:hs': 100, [userId]: 50 } },
      },
    ],
    [
      'backend_send_state',
      { roomId, eventType: 'm.room.topic', stateKey: '', content: { topic: '' } },
    ],
    [
      'backend_send_state',
      { roomId, eventType: 'm.room.name', stateKey: '', content: { name: 'new name' } },
    ],
    [
      'backend_send_state',
      { roomId, eventType: 'm.room.topic', stateKey: '', content: { topic: 'new topic' } },
    ],
  ]);
  assert.equal(original.users[userId], 0);
});

test('forbidden writes reject with a typed error and stop subsequent writes', async () => {
  const sent = [];
  const { bridge, admin, NativeBackendError } = setup(async (cmd, args) => {
    sent.push([cmd, args]);
    if (cmd === 'backend_room_state') return [{ content: { users: { [userId]: 0 } } }];
    // eslint-disable-next-line no-throw-literal -- Electron preload rejects with the error text.
    throw 'send state: [403 / M_FORBIDDEN] Insufficient permission';
  });
  const forbidden = (error) =>
    error instanceof NativeBackendError && error.code === 'forbidden' && error.retryable === false;
  await assert.rejects(bridge.backendInvite(roomId, userId), forbidden);
  await assert.rejects(admin.backendSetPowerLevel(roomId, userId, 50), forbidden);
  await assert.rejects(admin.backendSetRoomNameTopic(roomId, 'new name', 'new topic'), forbidden);
  assert.equal(sent.length, 4);
  assert.equal(sent[3][1].eventType, 'm.room.name');
});

test('a missing power-level snapshot never sends a replacement event', async () => {
  const calls = [];
  const { admin } = setup(async (cmd) => {
    calls.push(cmd);
    return [];
  });
  await assert.rejects(
    admin.backendSetPowerLevel(roomId, userId, 50),
    /Current room power levels are unavailable/
  );
  assert.deepEqual(calls, ['backend_room_state']);
});
