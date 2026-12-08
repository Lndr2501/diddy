/* eslint-disable @typescript-eslint/no-var-requires, no-restricted-syntax -- Node's test runner loads CommonJS. */
// Unit tests for native members, room settings, account data, push rules and
// sidecar error formatting (src/client/nativeErrorText.ts, nativeRoomSettings.ts,
// nativeAccountData.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const srcRoot = path.join(__dirname, '../src');

const createLoader = () => {
  const cache = new Map();
  const load = (absFile) => {
    const resolved = absFile.endsWith('.ts') ? absFile : `${absFile}.ts`;
    if (cache.has(resolved)) return cache.get(resolved);
    const { outputText } = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const exports = {};
    cache.set(resolved, exports);
    const localRequire = (specifier) => {
      if (specifier.startsWith('.')) {
        return load(path.resolve(path.dirname(resolved), specifier));
      }
      throw new Error(`Unexpected external import in pure client module: ${specifier}`);
    };
    const fn = vm.runInThisContext(
      `(function (exports, require, URL, Blob, atob, btoa) { ${outputText}\n})`,
      { filename: resolved }
    );
    fn(exports, localRequire, URL, Blob, atob, btoa);
    return exports;
  };
  return {
    errorText: load(path.join(srcRoot, 'client/nativeErrorText.ts')),
    roomSettings: load(path.join(srcRoot, 'client/nativeRoomSettings.ts')),
    accountData: load(path.join(srcRoot, 'client/nativeAccountData.ts')),
    backendError: load(path.join(srcRoot, 'client/nativeBackendError.ts')),
    savedMessages: load(path.join(srcRoot, 'app/utils/savedMessages.ts')),
    soundboardSync: load(path.join(srcRoot, 'app/utils/soundboardSync.ts')),
  };
};

const { errorText, roomSettings, accountData, backendError, savedMessages, soundboardSync } =
  createLoader();
const { NativeBackendError, asNativeError } = backendError;

const createFakeSession = (handler, { media = true } = {}) => {
  const calls = [];
  const listeners = new Set();
  return {
    calls,
    capabilities: { media, rooms: true },
    identity: () => ({
      userId: '@alice:hs',
      deviceId: 'DEV1',
      homeserver: 'https://hs.example',
    }),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    call: async (cmd, args = {}) => {
      calls.push([cmd, args]);
      try {
        return await handler(cmd, args);
      } catch (err) {
        throw asNativeError(err);
      }
    },
  };
};

test('formatNativeError renders M_FORBIDDEN and other sidecar errors clearly', () => {
  const forbiddenNested =
    'send state: the server returned an error: [403 / M_FORBIDDEN] You cannot change room name';
  assert.equal(errorText.isForbiddenNativeError(forbiddenNested), true);
  assert.equal(
    errorText.formatNativeError(forbiddenNested),
    'Permission denied (M_FORBIDDEN): You cannot change room name'
  );

  assert.equal(
    errorText.formatNativeError('invite: M_FORBIDDEN'),
    'Permission denied (M_FORBIDDEN): You do not have permission to perform this action.'
  );
  assert.equal(errorText.isForbiddenNativeError('login: M_FORBIDDEN: bad password'), false);
  assert.match(errorText.formatNativeError('login: M_FORBIDDEN: bad password'), /Authentication/);
  assert.match(errorText.formatNativeError('unknown command: backend_kick'), /not yet supported/i);
  assert.match(
    errorText.formatNativeError('Rust backend did not answer backend_rooms in time'),
    /timed out/i
  );
  assert.match(
    errorText.formatNativeError('stale session: request for session 1, running session 2'),
    /session changed/i
  );
  assert.equal(
    errorText.formatNativeError('invite: [429 / M_LIMIT_EXCEEDED] Too many requests'),
    'Too many requests (M_LIMIT_EXCEEDED)'
  );
  assert.equal(errorText.formatNativeError('', 'Fallback text'), 'Fallback text');
});

test('extractRoomIdFromPath finds the active room id across home, direct and space routes', () => {
  assert.equal(roomSettings.extractRoomIdFromPath('/home/!room:hs.example'), '!room:hs.example');
  assert.equal(roomSettings.extractRoomIdFromPath('/direct/!dm:hs.example'), '!dm:hs.example');
  assert.equal(
    roomSettings.extractRoomIdFromPath('/!space:hs.example/!child:hs.example'),
    '!child:hs.example'
  );
  assert.equal(
    roomSettings.extractRoomIdFromPath('/home/%21encoded%3Ahs.example'),
    '!encoded:hs.example'
  );
  assert.equal(roomSettings.extractRoomIdFromPath('/home'), undefined);
  assert.equal(roomSettings.extractRoomIdFromPath('/explore'), undefined);
});

test('fetchNativeRoomSnapshot aggregates room summary, state events, power levels and v12 creators', async () => {
  const roomId = '!room:hs';
  const session = createFakeSession(async (cmd, args) => {
    if (cmd === 'backend_rooms') {
      return [
        {
          roomId,
          name: 'Fallback Name',
          topic: null,
          encrypted: false,
          joinedMembers: 12,
          isSpace: false,
          isDirect: false,
        },
      ];
    }
    if (cmd === 'backend_room_state') {
      switch (args.eventType) {
        case 'm.room.name':
          return [{ content: { name: 'Engineering' } }];
        case 'm.room.topic':
          return [{ content: { topic: 'Ship it' } }];
        case 'm.room.avatar':
          return [{ content: { url: 'mxc://hs/avatar1' } }];
        case 'm.room.join_rules':
          return [{ content: { join_rule: 'public' } }];
        case 'm.room.history_visibility':
          return [{ content: { history_visibility: 'joined' } }];
        case 'm.room.encryption':
          return [{ content: { algorithm: 'm.megolm.v1.aes-sha2' } }];
        case 'm.room.create':
          return [
            {
              sender: '@founder:hs',
              content: { room_version: '12', additional_creators: ['@co:hs'] },
            },
          ];
        case 'm.room.power_levels':
          return [{ content: { users: { '@alice:hs': 100 }, state_default: 50 } }];
        case 'in.cinny.room.power_level_tags':
          return [{ content: { '75': { name: 'Lead', color: '#ff0000' } } }];
        default:
          return [];
      }
    }
    return null;
  });

  const snapshot = await roomSettings.fetchNativeRoomSnapshot(session, roomId);
  assert.equal(snapshot.name, 'Engineering');
  assert.equal(snapshot.topic, 'Ship it');
  assert.equal(snapshot.avatarUrl, 'mxc://hs/avatar1');
  assert.equal(snapshot.joinRule, 'public');
  assert.equal(snapshot.historyVisibility, 'joined');
  assert.equal(snapshot.encrypted, true);
  assert.equal(snapshot.roomVersion, '12');
  assert.equal(snapshot.joinedMembers, 12);
  assert.deepEqual(Array.from(snapshot.creators).sort(), ['@co:hs', '@founder:hs']);
  assert.equal(snapshot.powerLevels.users['@alice:hs'], 100);
  assert.equal(snapshot.powerLevels.users_default, 0);
  assert.equal(snapshot.powerLevelTags['75'].name, 'Lead');

  const fromMembers = roomSettings.creatorsFromMembers([
    { userId: '@founder:hs', displayName: 'Founder', avatarUrl: null, membership: 'join', powerLevel: 'infinite' },
    { userId: '@bob:hs', displayName: 'Bob', avatarUrl: null, membership: 'join', powerLevel: 50 },
  ]);
  assert.deepEqual(Array.from(fromMembers), ['@founder:hs']);
});

test('room profile, avatar upload, join rules, power levels and invite invoke expected commands and classify M_FORBIDDEN', async () => {
  const roomId = '!room:hs';
  const session = createFakeSession(async (cmd, args) => {
    if (cmd === 'backend_media_upload_begin') return { handle: 7, size: args.size };
    if (cmd === 'backend_media_upload_append') return args.offset + 4;
    if (cmd === 'backend_media_upload_finish') return { url: 'mxc://hs/uploaded-avatar' };
    if (cmd === 'backend_room_state' && args.eventType === 'm.room.power_levels') {
      return [{ content: { users: { '@alice:hs': 100, '@bob:hs': 0 }, events: { 'm.room.name': 50 } } }];
    }
    if (cmd === 'backend_room_members') {
      return [
        { userId: '@alice:hs', displayName: 'Alice', avatarUrl: null, membership: 'join', powerLevel: 100 },
      ];
    }
    return '$evt1';
  });

  const mxc = await roomSettings.uploadNativeRoomAvatar(
    session,
    new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })
  );
  assert.equal(mxc, 'mxc://hs/uploaded-avatar');

  await roomSettings.updateNativeRoomProfile(session, roomId, {
    avatarUrl: mxc,
    name: 'New Name',
    topic: 'New Topic',
  });
  await roomSettings.updateNativeRoomProfile(session, roomId, { avatarUrl: null });
  await roomSettings.updateNativeRoomJoinRule(session, roomId, 'public');
  await roomSettings.updateNativeRoomHistoryVisibility(session, roomId, 'invited');
  await roomSettings.enableNativeRoomEncryption(session, roomId);
  await roomSettings.setNativeMemberPowerLevel(session, roomId, '@bob:hs', 50);
  await roomSettings.inviteNativeMember(session, roomId, '@carol:hs');
  const members = await roomSettings.fetchNativeRoomMembers(session, roomId);
  assert.equal(members.length, 1);

  const sentStates = session.calls
    .filter(([cmd]) => cmd === 'backend_send_state')
    .map(([, args]) => [args.eventType, args.content]);
  assert.deepEqual(sentStates, [
    ['m.room.avatar', { url: 'mxc://hs/uploaded-avatar' }],
    ['m.room.name', { name: 'New Name' }],
    ['m.room.topic', { topic: 'New Topic' }],
    ['m.room.avatar', {}],
    ['m.room.join_rules', { join_rule: 'public' }],
    ['m.room.history_visibility', { history_visibility: 'invited' }],
    ['m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }],
    [
      'm.room.power_levels',
      { users: { '@alice:hs': 100, '@bob:hs': 50 }, events: { 'm.room.name': 50 } },
    ],
  ]);

  const noMediaSession = createFakeSession(async () => null, { media: false });
  await assert.rejects(
    roomSettings.uploadNativeRoomAvatar(noMediaSession, new Blob(['x'], { type: 'image/png' })),
    /not yet supported/i
  );

  const forbiddenSession = createFakeSession(async (cmd) => {
    if (cmd === 'backend_room_state') return [{ content: { users: { '@bob:hs': 0 } } }];
    throw new Error('send state: the server returned an error: [403 / M_FORBIDDEN] Insufficient power');
  });
  await assert.rejects(
    roomSettings.setNativeMemberPowerLevel(forbiddenSession, roomId, '@bob:hs', 50),
    (err) => err instanceof NativeBackendError && err.code === 'forbidden'
  );
  await assert.rejects(
    roomSettings.inviteNativeMember(forbiddenSession, roomId, '@carol:hs'),
    (err) => err instanceof NativeBackendError && err.code === 'forbidden'
  );
});

test('account data, ignored users, push rules and room notification modes work and emit local updates', async () => {
  const store = new Map();
  const keyOf = (type, roomId) => (roomId ? `${roomId}\0${type}` : type);
  const rules = { global: { room: [], override: [] } };
  const session = createFakeSession(async (cmd, args) => {
    if (cmd === 'backend_get_account_data') {
      return store.get(keyOf(args.eventType, args.roomId)) ?? null;
    }
    if (cmd === 'backend_set_account_data') {
      store.set(keyOf(args.eventType, args.roomId), args.content);
      return null;
    }
    if (cmd === 'backend_push_rules') return rules;
    if (cmd === 'backend_set_room_notification_mode') return null;
    return null;
  });

  const notifier = accountData.getNativeAccountNotifier(session);
  let accountHits = 0;
  let pushHits = 0;
  const unsubAccount = notifier.subscribeAccountData('m.ignored_user_list', undefined, () => {
    accountHits += 1;
  });
  const unsubPush = notifier.subscribePushRules(() => {
    pushHits += 1;
  });

  assert.deepEqual(await accountData.fetchNativeIgnoredUsers(session), []);
  await accountData.setNativeIgnoredUsers(session, ['@spam:hs', ' @troll:hs ']);
  assert.deepEqual(await accountData.fetchNativeIgnoredUsers(session), ['@spam:hs', '@troll:hs']);
  assert.equal(accountHits, 1);

  await accountData.setNativeAccountData(session, 'm.fully_read', { event_id: '$e1' }, '!r:hs');
  assert.deepEqual(await accountData.getNativeAccountData(session, 'm.fully_read', '!r:hs'), {
    event_id: '$e1',
  });

  assert.deepEqual(await accountData.fetchNativePushRules(session), rules);
  assert.equal(accountData.toBackendRoomNotificationMode('Unset'), 'default');
  assert.equal(accountData.toBackendRoomNotificationMode('AllMessages'), 'all');
  assert.equal(accountData.toBackendRoomNotificationMode('SpecialMessages'), 'mentions');
  assert.equal(accountData.toBackendRoomNotificationMode('Mute'), 'mute');

  await accountData.setNativeRoomNotificationMode(session, '!r:hs', 'mentions');
  assert.equal(pushHits, 1);

  unsubAccount();
  unsubPush();
});

test('app.diddy.* account-data settings (saved messages, settings sync, soundboard) merge and reconcile over native backend', async () => {
  const store = new Map();
  let savedReadCount = 0;
  const session = createFakeSession(async (cmd, args) => {
    if (cmd === 'backend_get_account_data') {
      if (args.eventType === savedMessages.SAVED_MESSAGES_TYPE) {
        savedReadCount += 1;
        // Simulate a concurrent write from another device on the second read!
        if (savedReadCount === 2) {
          return {
            version: 1,
            saved: [{ room_id: '!r:hs', event_id: '$other', saved_ts: 2000 }],
            removed: [],
          };
        }
      }
      return store.get(args.eventType) ?? null;
    }
    if (cmd === 'backend_set_account_data') {
      store.set(args.eventType, args.content);
      return null;
    }
    return null;
  });

  const now = () => 3000;
  const res = await accountData.updateNativeSavedMessages(
    session,
    (base, timestamp) => savedMessages.saveMessage(base, '!r:hs', '$mine', timestamp),
    now
  );
  assert.equal(res, 'saved');
  const savedFinal = store.get(savedMessages.SAVED_MESSAGES_TYPE);
  assert.deepEqual(
    savedFinal.saved.map((item) => item.event_id),
    ['$mine', '$other']
  );

  // Settings sync: remote has newer themeId, local has newer hour24Clock.
  store.set('app.diddy.settings', {
    v: 1,
    values: { themeId: 'dark-theme', hour24Clock: false },
    at: { themeId: 5000, hour24Clock: 1000 },
  });
  const synced = await accountData.syncNativeDiddySettings(
    session,
    { themeId: 'light-theme', hour24Clock: true },
    { themeId: 2000, hour24Clock: 6000 }
  );
  assert.deepEqual(synced.apply, { themeId: 'dark-theme' });
  assert.equal(store.get('app.diddy.settings').values.hour24Clock, true);
  assert.equal(store.get('app.diddy.settings').values.themeId, 'dark-theme');

  // Soundboard sync: adds a MyInstants clip to app.diddy.soundboard.
  await accountData.updateNativeSoundboardSync(
    session,
    (base, timestamp) =>
      soundboardSync.addSyncedSounds(
        base,
        [{ path: '/media/sounds/horn.mp3', name: 'Horn' }],
        timestamp
      ),
    now
  );
  const sb = store.get(soundboardSync.SOUNDBOARD_SYNC_TYPE);
  assert.equal(sb.sounds.length, 1);
  assert.equal(sb.sounds[0].path, '/media/sounds/horn.mp3');
});
