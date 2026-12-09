/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Calls on the native session (issue #299): the membership model and widget URL, the call status
// store (room state + live rtc events), the to-device feeder rules, and the wiring of the native
// call window, call bar and room list badge. Live calls need two devices and a homeserver and are
// not tested here (docs/rust-backend.md, "Element Call und MatrixRTC auf der nativen Sitzung").
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const srcDir = path.join(__dirname, '../src');
const read = (rel) => fs.readFileSync(path.join(srcDir, rel), 'utf8');

/** Loads a .ts module of src/ with its relative imports (type-only imports vanish). */
const load = (rel, cache = new Map()) => {
  const filename = path.join(srcDir, `${rel}.ts`);
  if (cache.has(filename)) return cache.get(filename);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(filename, exports);
  const dir = path.dirname(rel);
  vm.runInNewContext(
    compiled,
    {
      exports,
      require: (id) => load(path.posix.normalize(path.posix.join(dir, id)), cache),
      URL,
      URLSearchParams,
      Math,
      Date,
      JSON,
      Set,
      Map,
      WeakMap,
      Promise,
      Infinity,
      Number,
      Object,
      Array,
      String,
      Error,
      setTimeout,
      clearTimeout,
    },
    { filename }
  );
  return exports;
};

const model = load('app/plugins/call/nativeCallModel');
const { NativeCallStatus } = load('client/nativeCallStatus');
const { createToDeviceFeeder } = load('app/plugins/call/toDeviceFeeder');
const { NativeRtcTransport } = load('client/nativeRtcTransport');

const NOW = 1_700_000_000_000;
const ROOM = '!call:hs';
const member = (over = {}) => ({
  type: 'org.matrix.msc3401.call.member',
  state_key: '_@a:hs_DEVA_m.call',
  sender: '@a:hs',
  origin_server_ts: NOW - 1000,
  content: { application: 'm.call', call_id: '', device_id: 'DEVA', expires: 14400000 },
  ...over,
});
const plain = (v) => JSON.parse(JSON.stringify(v));

test('a membership is a device that has not left or run out', () => {
  assert.deepEqual(plain(model.parseCallMember(member(), NOW)), {
    stateKey: '_@a:hs_DEVA_m.call',
    userId: '@a:hs',
    deviceId: 'DEVA',
    memberId: '@a:hs:DEVA',
    startedAt: NOW - 1000,
    expiresAt: NOW - 1000 + 14400000,
  });
  // the shape with the claimed device and member id
  const next = model.parseCallMember(
    member({
      content: {
        application: { type: 'm.call' },
        member: { id: 'M1', claimed_device_id: 'DEVB', claimed_user_id: '@b:hs' },
        created_ts: NOW - 5,
      },
    }),
    NOW
  );
  assert.equal(next.userId, '@b:hs');
  assert.equal(next.deviceId, 'DEVB');
  assert.equal(next.memberId, 'M1');
  assert.equal(next.startedAt, NOW - 5);
  // left (empty content), expired, another application, no device, no state key
  assert.equal(model.parseCallMember(member({ content: {} }), NOW), undefined);
  assert.equal(
    model.parseCallMember(member({ content: { ...member().content, expires: 500 } }), NOW),
    undefined
  );
  assert.equal(
    model.parseCallMember(member({ content: { application: 'other', device_id: 'D' } }), NOW),
    undefined
  );
  assert.equal(
    model.parseCallMember(member({ content: { application: 'm.call', call_id: '' } }), NOW),
    undefined
  );
  assert.equal(model.parseCallMember(member({ state_key: undefined }), NOW), undefined);
});

test('people are counted once, however many devices they joined with', () => {
  const members = model.parseCallMembers(
    [
      member(),
      member({
        state_key: '_@a:hs_DEVA2_m.call',
        content: { ...member().content, device_id: 'DEVA2' },
      }),
      member({
        state_key: '_@b:hs_DEVB_m.call',
        sender: '@b:hs',
        content: { ...member().content, device_id: 'DEVB' },
      }),
    ],
    NOW
  );
  assert.equal(members.length, 3);
  assert.deepEqual(plain(model.callParticipants(members)), ['@a:hs', '@b:hs']);
});

test('the native path does not grant delayed events or file transfer', () => {
  const requested = new Set([
    'org.matrix.msc4157.send.delayed_event',
    'org.matrix.msc4157.update_delayed_event',
    'org.matrix.msc4039.upload_file',
    'org.matrix.msc4039.download_file',
    'org.matrix.msc2762.timeline:!r:hs',
    'org.matrix.msc3846.turn_servers',
  ]);
  assert.deepEqual(plain([...model.nativeCallCapabilities(requested)]), [
    'org.matrix.msc2762.timeline:!r:hs',
    'org.matrix.msc3846.turn_servers',
  ]);
});

test('the intent and the widget URL match the JS path', () => {
  assert.equal(model.nativeCallIntent(false, false, true), 'start_call');
  assert.equal(model.nativeCallIntent(false, false, false), 'start_call_voice');
  assert.equal(model.nativeCallIntent(false, true, true), 'join_existing');
  assert.equal(model.nativeCallIntent(false, true, false), 'join_existing_voice');
  assert.equal(model.nativeCallIntent(true, false, true), 'start_call_dm');
  assert.equal(model.nativeCallIntent(true, true, false), 'join_existing_dm_voice');
  const url = new URL(
    model.nativeCallWidgetUrl({
      parentOrigin: 'https://app.local',
      pageUrl: 'https://app.local/public/element-call/index.html',
      baseUrl: 'https://hs.example',
      roomId: ROOM,
      userId: '@a:hs',
      deviceId: 'DEVA',
      intent: 'start_call_dm',
      encrypted: true,
      theme: 'dark',
    })
  );
  const p = url.searchParams;
  assert.equal(p.get('roomId'), ROOM);
  assert.equal(p.get('baseUrl'), 'https://hs.example');
  assert.equal(p.get('perParticipantE2EE'), 'true');
  assert.equal(p.get('confineToRoom'), 'true');
  assert.equal(p.get('skipLobby'), 'true');
  assert.equal(p.get('sendNotificationType'), 'ring');
  const join = new URL(
    model.nativeCallWidgetUrl({
      parentOrigin: 'https://app.local',
      pageUrl: 'https://app.local/public/element-call/index.html',
      baseUrl: 'https://hs.example',
      roomId: ROOM,
      userId: '@a:hs',
      deviceId: 'DEVA',
      intent: 'join_existing',
      encrypted: false,
      theme: 'light',
    })
  );
  assert.equal(join.searchParams.get('perParticipantE2EE'), 'false');
  assert.equal(join.searchParams.has('sendNotificationType'), false);
});

const fakeSession = (stateAnswers = {}) => {
  const listeners = new Set();
  const calls = [];
  return {
    calls,
    emit: (event) => listeners.forEach((l) => l(event)),
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    call: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'backend_room_state') return stateAnswers[args.roomId] ?? [];
      return undefined;
    },
    listenerCount: () => listeners.size,
  };
};

test('call status: read once, kept current by live events, empty content ends a member', async () => {
  const session = fakeSession({ [ROOM]: [member()] });
  const status = new NativeCallStatus(session, () => NOW);
  let changes = 0;
  status.subscribe(() => {
    changes += 1;
  });
  await status.ensure(ROOM);
  await status.ensure(ROOM); // a second ask does not read again
  assert.equal(session.calls.filter((c) => c.cmd === 'backend_room_state').length, 1);
  assert.deepEqual(plain(session.calls[0].args), {
    roomId: ROOM,
    eventType: 'org.matrix.msc3401.call.member',
  });
  assert.equal(status.getMembers(ROOM).length, 1);
  const first = status.getMembers(ROOM);

  session.emit({
    type: 'rtc',
    events: [
      {
        roomId: ROOM,
        event: member({
          state_key: '_@b:hs_DEVB_m.call',
          sender: '@b:hs',
          content: { ...member().content, device_id: 'DEVB' },
        }),
      },
      { roomId: '!other:hs', event: { type: 'm.call.invite', content: {} } },
    ],
  });
  assert.equal(status.getMembers(ROOM).length, 2);
  assert.notEqual(status.getMembers(ROOM), first);
  const two = status.getMembers(ROOM);

  // an event that changes nothing about who is in does not give a new array
  session.emit({
    type: 'rtc',
    events: [{ roomId: ROOM, event: member({ origin_server_ts: NOW }) }],
  });
  assert.equal(status.getMembers(ROOM), two);

  // A leaves: the same state key with empty content
  session.emit({
    type: 'rtc',
    events: [{ roomId: ROOM, event: member({ origin_server_ts: NOW + 5, content: {} }) }],
  });
  assert.deepEqual(plain(status.getMembers(ROOM).map((m) => m.userId)), ['@b:hs']);
  assert.ok(changes >= 3);
  status.dispose();
  assert.equal(session.listenerCount(), 0);
});

test('call status: a read never brings back a member a newer event removed', async () => {
  let release;
  const session = fakeSession();
  session.call = async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return [member({ origin_server_ts: NOW })];
  };
  const status = new NativeCallStatus(session, () => NOW);
  const pending = status.ensure(ROOM);
  // the live "left" event is newer than what the slow read answers
  session.emit({
    type: 'rtc',
    events: [{ roomId: ROOM, event: member({ origin_server_ts: NOW + 10, content: {} }) }],
  });
  release();
  await pending;
  assert.equal(status.getMembers(ROOM).length, 0);
  status.dispose();
});

test('call status: a stopped session empties it and drops late answers', async () => {
  let release;
  const session = fakeSession();
  session.call = async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return [member()];
  };
  const status = new NativeCallStatus(session, () => NOW);
  const pending = status.ensure(ROOM);
  session.emit({ type: 'stopped' });
  release();
  await pending;
  assert.equal(status.getMembers(ROOM).length, 0);
  status.dispose();

  const live = fakeSession({ [ROOM]: [member()] });
  const second = new NativeCallStatus(live, () => NOW);
  await second.ensure(ROOM);
  assert.equal(second.getMembers(ROOM).length, 1);
  live.emit({ type: 'state', state: 'signed_out' });
  assert.equal(second.getMembers(ROOM).length, 0);
  second.dispose();
});

test('call status: a membership that runs out leaves the status by itself', async () => {
  const session = fakeSession({
    [ROOM]: [
      member({ origin_server_ts: Date.now(), content: { ...member().content, expires: 80 } }),
    ],
  });
  const status = new NativeCallStatus(session);
  await status.ensure(ROOM);
  assert.equal(status.getMembers(ROOM).length, 1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(status.getMembers(ROOM).length, 0);
  status.dispose();
});

const key = (over = {}) => ({
  type: 'io.element.call.encryption_keys',
  sender: '@a:hs',
  content: {
    room_id: ROOM,
    keys: { index: 0, key: 'k' },
    member: { claimed_device_id: 'DEVA', id: 'M1' },
    session: { application: 'm.call', call_id: '', scope: 'm.room' },
  },
  ...over,
});

test('feeder: holds keys until the page may receive them, then hands them over in order', async () => {
  const fed = [];
  let ready = false;
  const feeder = createToDeviceFeeder({
    roomId: ROOM,
    canReceive: () => ready,
    feed: async (raw, encrypted) => {
      fed.push({ raw, encrypted });
    },
    log: () => undefined,
  });
  feeder.receive(key(), true);
  feeder.receive(key({ content: { ...key().content, keys: { index: 1, key: 'k2' } } }), true);
  assert.equal(fed.length, 0);
  ready = true;
  feeder.capabilitiesApproved();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(plain(fed.map((f) => f.raw.content.keys.index)), [0, 1]);
  assert.ok(fed.every((f) => f.encrypted === true));
  feeder.dispose();
});

test('feeder: a key for another room or an old membership never reaches the page', async () => {
  const fed = [];
  const logs = [];
  const feeder = createToDeviceFeeder({
    roomId: ROOM,
    canReceive: () => true,
    feed: async (raw) => {
      fed.push(raw);
    },
    log: (m) => logs.push(m),
  });
  feeder.receive(key({ content: { ...key().content, room_id: '!old:hs' } }), true);
  // the device ran membership M1, ended it and runs M2 now: a late key of M1 is old
  feeder.updateMemberships([{ userId: '@a:hs', deviceId: 'DEVA', memberId: 'M1' }]);
  feeder.updateMemberships([{ userId: '@a:hs', deviceId: 'DEVA', memberId: 'M2' }]);
  feeder.receive(key(), true);
  // a key of the current membership goes on
  feeder.receive(
    key({ content: { ...key().content, member: { claimed_device_id: 'DEVA', id: 'M2' } } }),
    true
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fed.length, 1);
  assert.equal(fed[0].content.member.id, 'M2');
  assert.ok(logs.some((l) => l.includes('another room')));
  assert.ok(logs.some((l) => l.includes('old membership')));
  feeder.dispose();
});

test('feeder: an unacknowledged key is handed over again when the page is ready', async () => {
  let attempts = 0;
  const logs = [];
  const feeder = createToDeviceFeeder({
    roomId: ROOM,
    canReceive: () => true,
    feed: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('Request timed out');
    },
    log: (m) => logs.push(m),
  });
  feeder.receive(key(), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.ok(logs.some((l) => l.includes('retrying')));
  feeder.pageReady();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  feeder.dispose(); // clears the retry timer
});

test('the transport tells when it ends, so the call ends with the session', () => {
  const listeners = new Set();
  const session = {
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    call: async () => undefined,
  };
  const transport = new NativeRtcTransport(session, ROOM);
  let closed = 0;
  transport.onClose(() => {
    closed += 1;
  });
  listeners.forEach((l) => l({ type: 'stopped' }));
  assert.equal(closed, 1);
  assert.equal(transport.isStopped, true);
  // a listener added after the end is told at once
  transport.onClose(() => {
    closed += 1;
  });
  assert.equal(closed, 2);
});

test('warnings read as text', () => {
  assert.match(
    model.describeWarning({ kind: 'unencrypted_key', sender: '@a:hs' }),
    /not encrypted/
  );
  assert.match(model.describeWarning({ kind: 'key_wrong_room', sender: '@a:hs' }), /another room/);
  assert.match(
    model.describeWarning({ kind: 'key_device_mismatch', sender: '@a:hs' }),
    /another device/
  );
  assert.match(model.describeWarning({ kind: 'buffer_overflow', dropped: 3 }), /3 media key/);
});

// --- wiring: read as text, like the other native UI tests ---

test('wiring: the call embed and driver use the sidecar transport, not matrix-js-sdk', () => {
  const embed = read('app/plugins/call/NativeCallEmbed.ts');
  const driver = read('app/plugins/call/NativeCallWidgetDriver.ts');
  [
    embed,
    driver,
    read('app/plugins/call/nativeCallModel.ts'),
    read('client/nativeCallStatus.ts'),
  ].forEach((source) => assert.doesNotMatch(source, /from 'matrix-js-sdk/));
  assert.match(embed, /new NativeRtcTransport\(session, options\.roomId\)/);
  assert.match(embed, /new NativeCallWidgetDriver\(transport/);
  // the widget is locked to its room and live events carry the room id the widget API routes by
  assert.match(embed, /setViewedRoomId\(options\.roomId\)/);
  assert.match(embed, /room_id: this\.roomId/);
  // keys and events come from the transport, the bridge ending ends the call
  assert.match(embed, /transport\.onToDevice/);
  assert.match(embed, /transport\.onRoomEvent/);
  assert.match(embed, /transport\.onClose/);
  assert.match(embed, /this\.transport\.close\(\)/);
  // the Diddy helpers that do not need the client are installed
  [
    'installSoundboard',
    'installScreenShareAudio',
    'trackPeerConnections',
    'installVoiceBoost',
  ].forEach((name) => assert.match(embed, new RegExp(`${name}\\(`)));
  // the driver is the only door to the sidecar: sends, state and OpenID go through the transport
  assert.match(driver, /this\.transport\.sendEvent/);
  assert.match(driver, /this\.transport\.sendToDevice/);
  assert.match(driver, /this\.transport\.readRoomState/);
  assert.match(driver, /nativeCallCapabilities\(/);
});

test('wiring: layout, room header and room list use the native call', () => {
  const layout = read('app/pages/client/native/NativeClientLayout.tsx');
  assert.match(layout, /<NativeCallProvider session=\{session\}>/);
  const view = read('app/features/room/native/NativeRoomView.tsx');
  assert.match(view, /<NativeRoomHeader/);
  const header = read('app/features/room/native/NativeRoomHeader.tsx');
  assert.match(header, /<NativeCallBar session=\{session\} roomId=\{roomId\}/);
  const nav = read('app/features/room-nav/RoomNavItem.tsx');
  const nativeItem = nav.slice(nav.indexOf('function NativeRoomNavItemView'));
  assert.match(nativeItem, /useNativeCallMembers\(nativeSession, room\.roomId\)/);
  assert.match(nativeItem, /countLive/);
  const bar = read('app/features/room/native/NativeCallBar.tsx');
  assert.match(bar, /NATIVE_CALL_LIMITS_TEXT/);
  assert.match(bar, /nativeCallUnavailable\(/);
  assert.match(read('app/hooks/useNativeCall.tsx'), /Calls are not available with this backend/);
});

test('wiring: the JS path keeps its own call code', () => {
  // the JS call classes are not touched by the native path, and the native files are not imported by them
  [
    'app/plugins/call/CallEmbed.ts',
    'app/plugins/call/CallWidgetDriver.ts',
    'app/components/CallEmbedProvider.tsx',
  ].forEach((file) =>
    assert.doesNotMatch(read(file), /Native(CallEmbed|CallWidgetDriver|RtcTransport)/)
  );
});
