/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The Element Call bridge on the native session (issue #299, src/client/nativeRtcTransport.ts):
// widget operations map to sidecar commands, to-device messages wait for the widget, media keys
// count only Olm-encrypted from the claimed device of this room, a session change ends the bridge,
// and undelivered keys fail visibly.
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
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date },
    { filename }
  );
  return exports;
};
const { NativeRtcTransport, RtcDeliveryError, TO_DEVICE_BUFFER } = load('nativeRtcTransport');
const plain = (v) => JSON.parse(JSON.stringify(v));

const ROOM = '!call:hs';
const fakeSession = (answers = {}) => {
  const calls = [];
  const listeners = new Set();
  return {
    calls,
    emit: (event) => listeners.forEach((l) => l(event)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async call(cmd, args) {
      calls.push({ cmd, args });
      if (answers[cmd]) return answers[cmd](args);
      return cmd === 'backend_send_to_device' ? { failures: [] } : `$${cmd}`;
    },
    listenerCount: () => listeners.size,
  };
};
const key = (over = {}) => ({
  type: 'io.element.call.encryption_keys',
  sender: '@a:hs',
  senderDevice: 'DEVA',
  encrypted: true,
  content: { room_id: ROOM, keys: { index: 0, key: 'k' }, member: { claimed_device_id: 'DEVA' } },
  ...over,
});

test('widget operations map to the sidecar commands', async () => {
  const session = fakeSession();
  const rtc = new NativeRtcTransport(session, ROOM);
  await rtc.readRoomState('org.matrix.msc3401.call.member');
  await rtc.sendEvent(
    'org.matrix.msc3401.call.member',
    { application: 'm.call' },
    '_@a:hs_DEVA_m.call'
  );
  await rtc.sendEvent('m.room.redaction', { redacts: '$x', reason: 'left' });
  await rtc.sendEvent('org.matrix.msc4075.rtc.notification', { notification_type: 'ring' });
  await rtc.getOpenIdToken();
  assert.deepEqual(
    session.calls.map((c) => c.cmd),
    [
      'backend_room_state',
      'backend_send_state',
      'backend_redact',
      'backend_send_event',
      'backend_openid_token',
    ]
  );
  assert.deepEqual(plain(session.calls[0].args), {
    roomId: ROOM,
    eventType: 'org.matrix.msc3401.call.member',
  });
  assert.equal(session.calls[1].args.stateKey, '_@a:hs_DEVA_m.call');
  assert.deepEqual(plain(session.calls[2].args), { roomId: ROOM, eventId: '$x', reason: 'left' });
  assert.match(session.calls[3].args.txnId, /^diddy-/);
});

test('to-device messages wait for the widget and then flow directly', () => {
  const session = fakeSession();
  const rtc = new NativeRtcTransport(session, ROOM);
  session.emit({
    type: 'to_device',
    messages: [key(), key({ content: { ...key().content, keys: { index: 1, key: 'l' } } })],
  });
  const got = [];
  rtc.onToDevice((m) => got.push(m.content.keys.index));
  assert.deepEqual(got, [0, 1]);
  session.emit({
    type: 'to_device',
    messages: [key({ content: { ...key().content, keys: { index: 2, key: 'm' } } })],
  });
  assert.deepEqual(got, [0, 1, 2]);
});

test('media keys must be encrypted, for this room, from the claimed device', () => {
  const session = fakeSession();
  const rtc = new NativeRtcTransport(session, ROOM);
  const warnings = [];
  const got = [];
  rtc.onWarning((w) => warnings.push(w.kind));
  rtc.onToDevice((m) => got.push(m));
  session.emit({
    type: 'to_device',
    messages: [
      key({ encrypted: false }),
      key({ senderDevice: 'OTHER' }),
      key({ content: { ...key().content, room_id: '!elsewhere:hs' } }),
      key({ content: { keys: { index: 0, key: 'k' }, member: { claimed_device_id: 'DEVA' } } }),
      key({ senderDevice: null }),
      key({ content: { room_id: ROOM, keys: { index: 0, key: 'k' } } }),
      key(),
      { type: 'm.call.invite', sender: '@b:hs', senderDevice: null, encrypted: false, content: {} },
    ],
  });
  assert.deepEqual(warnings, [
    'unencrypted_key',
    'key_device_mismatch',
    'key_wrong_room',
    'key_wrong_room',
    'key_device_mismatch',
    'key_device_mismatch',
  ]);
  assert.deepEqual(
    got.map((m) => m.type),
    ['io.element.call.encryption_keys', 'm.call.invite']
  );
});

test('the buffer is bounded and reports what it dropped', () => {
  const session = fakeSession();
  const rtc = new NativeRtcTransport(session, ROOM);
  const warnings = [];
  rtc.onWarning((w) => warnings.push(w));
  session.emit({
    type: 'to_device',
    messages: Array.from({ length: TO_DEVICE_BUFFER + 3 }, () => key()),
  });
  assert.equal(warnings.filter((w) => w.kind === 'buffer_overflow').length, 3);
  let count = 0;
  rtc.onToDevice(() => {
    count += 1;
  });
  assert.equal(count, TO_DEVICE_BUFFER);
});

test('room events of other rooms are not passed on', () => {
  const session = fakeSession();
  const rtc = new NativeRtcTransport(session, ROOM);
  const got = [];
  rtc.onRoomEvent((e) => got.push(e.type));
  session.emit({
    type: 'rtc',
    events: [
      { roomId: ROOM, event: { type: 'org.matrix.msc3401.call.member' } },
      { roomId: '!other:hs', event: { type: 'org.matrix.msc3401.call.member' } },
    ],
  });
  assert.deepEqual(got, ['org.matrix.msc3401.call.member']);
});

test('a session change ends the bridge: buffer gone, no later keys, sends refused', async () => {
  const session = fakeSession();
  const rtc = new NativeRtcTransport(session, ROOM);
  session.emit({ type: 'to_device', messages: [key()] });
  session.emit({ type: 'state', state: 'starting' });
  assert.equal(rtc.isStopped, true);
  assert.equal(session.listenerCount(), 0);
  const got = [];
  rtc.onToDevice((m) => got.push(m));
  session.emit({ type: 'to_device', messages: [key()] });
  assert.deepEqual(got, []);
  await assert.rejects(rtc.sendToDevice('x', true, {}), /closed/);
});

test('undelivered keys fail visibly with the devices', async () => {
  const session = fakeSession({
    backend_send_to_device: () => ({ failures: [['@b:hs', 'DEVB']] }),
  });
  const rtc = new NativeRtcTransport(session, ROOM);
  await assert.rejects(
    rtc.sendToDevice('io.element.call.encryption_keys', true, { '@b:hs': { DEVB: { keys: {} } } }),
    (err) => err instanceof RtcDeliveryError && err.failures[0][1] === 'DEVB'
  );
});

test('media keys are never sent unencrypted', async () => {
  const session = fakeSession();
  const rtc = new NativeRtcTransport(session, ROOM);
  await assert.rejects(
    rtc.sendToDevice('io.element.call.encryption_keys', false, { '@b:hs': { DEVB: { keys: {} } } }),
    /encrypted/
  );
  assert.equal(session.calls.length, 0);
});
