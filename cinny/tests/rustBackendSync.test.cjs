// The Rust backend sync wait loop (src-tauri/src/backend.rs `backend_wait_sync`
// contract, bridged by src/client/rustBackend.ts): real deltas reach the
// handler, `idle` answers (the backend's 60 s ceiling) are ignored and the
// loop waits again, `stopped` ends the loop, a rejected wait ends it, and
// deactivating the loop ends it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const loadModule = (name, dependencies = {}) => {
  const filename = path.join(__dirname, '../src/client', name);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = {};
  vm.runInNewContext(compiled, { exports: mod, require: (id) => dependencies[id] }, { filename });
  return mod;
};
const syncLoop = loadModule('backendSyncLoop.ts');
const { runBackendSyncLoop } = syncLoop;

// A wait that answers from a scripted list; the last answer repeats.
const scripted = (answers) => {
  const state = { calls: 0 };
  const wait = async () => {
    const answer = answers[Math.min(state.calls, answers.length - 1)];
    state.calls += 1;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { wait, state };
};

test('deltas reach the handler, idle answers are ignored and the loop keeps waiting', async () => {
  const deltas = [];
  const { wait, state } = scripted([
    { idle: true },
    { nextBatch: 'b1', invites: 0, rooms: [] },
    { idle: true },
    { stopped: true },
  ]);
  await runBackendSyncLoop({
    wait,
    onDelta: (delta) => deltas.push(delta),
    isActive: () => true,
  });
  assert.equal(deltas.length, 1, 'only the real delta reaches the handler');
  assert.equal(deltas[0].nextBatch, 'b1');
  assert.equal(state.calls, 4, 'idle answers do not end the loop');
});

test('a failed-sync error delta is handed to the handler (the loop recovers)', async () => {
  const deltas = [];
  const { wait, state } = scripted([{ error: 'connection reset' }, { stopped: true }]);
  await runBackendSyncLoop({
    wait,
    onDelta: (delta) => deltas.push(delta),
    isActive: () => true,
  });
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].error, 'connection reset');
  assert.equal(state.calls, 2);
});

test('sync forwards typing clears and receipts alongside call updates', async () => {
  const roomId = '!room:example.org';
  const userId = '@a:example.org';
  const live = {
    nextBatch: 'b1',
    rooms: [{ roomId, newEvents: 1, limited: false }],
    toDevice: [{ type: 'm.call.test', sender: userId, senderDevice: null, encrypted: false, content: {} }],
    rtcEvents: [{ roomId, event: { type: 'org.matrix.msc3401.call.member' } }],
    ephemeral: [{ roomId, typingUserIds: [] }, {
      roomId: '!other:example.org',
      receipts: [{ eventId: '$read', userId, receiptType: 'm.read.private', threadId: 'main' }],
    }],
  };
  const deltas = [];
  const { wait } = scripted([live, { stopped: true }]);
  await runBackendSyncLoop({ wait, onDelta: (delta) => deltas.push(delta), isActive: () => true });
  assert.deepEqual(deltas, [live]);
});

test('the bridge uses the sidecar room commands and their camelCase arguments', async () => {
  const roomId = '!room:example.org';
  const members = [{ userId: '@a:example.org', displayName: null, avatarUrl: null, membership: 'join', powerLevel: 50 }];
  const calls = [];
  const bridge = loadModule('rustBackend.ts', {
    './backendSyncLoop': syncLoop,
    '../app/plugins/tauri': {
      invoke: async (cmd, args) => {
        calls.push([cmd, JSON.parse(JSON.stringify(args))]);
        return cmd === 'backend_room_members' ? members : null;
      },
    },
  });
  await bridge.backendSendReceipt(roomId, '$read', 'm.read.private');
  await bridge.backendSetTyping(roomId, true, 2500);
  await bridge.backendSetTyping(roomId, false);
  assert.deepEqual(await bridge.backendRoomMembers(roomId), members);
  assert.deepEqual(calls, [
    ['backend_send_receipt', { roomId, eventId: '$read', receiptType: 'm.read.private' }],
    ['backend_set_typing', { roomId, typing: true, timeoutMs: 2500 }],
    ['backend_set_typing', { roomId, typing: false }],
    ['backend_room_members', { roomId }],
  ]);
});

test('stopped ends the loop without calling the handler', async () => {
  const deltas = [];
  const { wait, state } = scripted([{ stopped: true, error: 'M_UNKNOWN_TOKEN' }]);
  await runBackendSyncLoop({
    wait,
    onDelta: (delta) => deltas.push(delta),
    isActive: () => true,
  });
  assert.deepEqual(deltas, [], 'the terminal stopped delta is not a UI delta');
  assert.equal(state.calls, 1, 'the loop ends at the first stopped answer');
});

test('a rejected wait ends the loop', async () => {
  const { wait, state } = scripted([new Error('backend not started')]);
  await runBackendSyncLoop({
    wait,
    onDelta: () => assert.fail('no delta should arrive'),
    isActive: () => true,
  });
  assert.equal(state.calls, 1);
});

test('deactivating the loop ends it after the current delta', async () => {
  const { wait, state } = scripted([
    { nextBatch: 'b1', rooms: [] },
    { nextBatch: 'b2', rooms: [] },
  ]);
  let active = true;
  await runBackendSyncLoop({
    wait,
    onDelta: () => {
      active = false; // the unsubscribe function ran inside the handler
    },
    isActive: () => active,
  });
  assert.equal(state.calls, 1, 'no further wait after deactivation');
});
