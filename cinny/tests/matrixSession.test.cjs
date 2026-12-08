/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The JS adapter of the session contract (issue #295, src/client/matrixSession.ts): matrix-js-sdk
// sync states map to the contract's states and events, listeners attach only while subscribed,
// and stop ends the client.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/client/matrixSession.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod, require: () => ({}) }, { filename });
const { createJsSession, jsSyncStateToSession, JS_CAPABILITIES } = mod;

const fakeClient = (syncState = null) => {
  const listeners = new Set();
  return {
    listeners,
    stopped: false,
    getUserId: () => '@a:hs',
    getDeviceId: () => 'DEV',
    getHomeserverUrl: () => 'https://hs',
    getSyncState: () => syncState,
    onSync(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stopClient() {
      this.stopped = true;
    },
    emit(state) {
      listeners.forEach((l) => l(state));
    },
  };
};

test('sync states map to session states', () => {
  assert.equal(jsSyncStateToSession(null), 'starting');
  assert.equal(jsSyncStateToSession('PREPARED'), 'syncing');
  assert.equal(jsSyncStateToSession('CATCHUP'), 'syncing');
  assert.equal(jsSyncStateToSession('RECONNECTING'), 'error');
  assert.equal(jsSyncStateToSession('STOPPED'), 'stopped');
});

test('the JS session reports state, sync, error and stop events', () => {
  const mx = fakeClient();
  const session = createJsSession(mx);
  assert.equal(session.kind, 'js');
  assert.equal(session.capabilities, JS_CAPABILITIES);
  assert.deepEqual(JSON.parse(JSON.stringify(session.identity())), {
    userId: '@a:hs',
    deviceId: 'DEV',
    homeserver: 'https://hs',
  });
  const events = [];
  const off = session.subscribe((event) => events.push(event));
  mx.emit('PREPARED');
  mx.emit('SYNCING');
  mx.emit('RECONNECTING');
  mx.emit('STOPPED');
  assert.deepEqual(
    events.map((e) => (e.type === 'state' ? `state:${e.state}` : e.type)),
    ['state:syncing', 'sync', 'sync', 'state:error', 'error', 'state:stopped', 'stopped']
  );
  off();
  assert.equal(mx.listeners.size, 0);
});

test('listeners attach once and stop ends the client', async () => {
  const mx = fakeClient('SYNCING');
  const session = createJsSession(mx);
  assert.equal(session.getState(), 'syncing');
  session.subscribe(() => undefined);
  session.subscribe(() => undefined);
  assert.equal(mx.listeners.size, 1);
  await session.stop();
  assert.equal(mx.stopped, true);
  assert.equal(mx.listeners.size, 0);
  assert.equal(session.getState(), 'stopped');
});
