/*
 * A fake desktop shell for the native (Rust backend) UI: defines the Electron-style
 * `__TAURI_INTERNALS__.invoke` bridge and answers the sidecar commands with fixed data, so the
 * real React app can be rendered and clicked through without a homeserver or the sidecar.
 * Load it BEFORE the app (native-mock.html). Unknown commands are recorded in
 * `window.__mock.unknown` and rejected, so a missing mock shows up instead of passing silently.
 */
(function mockBridge() {
  const ME = '@luis:test.local';
  const HS = 'https://test.local';
  const now = Date.now();
  const COMMANDS = [
    'backend_info', 'backend_login_flows', 'backend_login_token', 'backend_encryption_state',
    'backend_recover', 'backend_enable_recovery', 'backend_bootstrap_cross_signing',
    'backend_room_history', 'backend_invites', 'backend_media_download', 'backend_media_read',
    'backend_media_close', 'backend_media_upload_begin', 'backend_media_upload_append',
    'backend_media_upload_finish', 'backend_send_event', 'backend_room_state', 'backend_send_state',
    'backend_redact', 'backend_send_to_device', 'backend_openid_token', 'backend_login',
    'backend_restore', 'backend_whoami', 'backend_rooms', 'backend_room_messages',
    'backend_send_message', 'backend_join', 'backend_leave', 'backend_logout', 'backend_wait_sync',
    'backend_get_account_data', 'backend_set_account_data', 'backend_push_rules',
    'backend_set_room_notification_mode', 'backend_create_room', 'backend_invite',
    'backend_send_receipt', 'backend_set_typing', 'backend_room_members', 'backend_devices',
    'backend_rename_device', 'backend_delete_devices', 'backend_room_thread',
    'backend_reauthenticate', 'backend_search_messages', 'backend_public_rooms',
    'backend_search_users', 'backend_get_profile', 'backend_set_profile', 'backend_kick',
    'backend_ban', 'backend_unban', 'backend_room_event', 'backend_notifications',
    'backend_space_hierarchy', 'backend_rename_device', 'backend_delete_devices',
    'backend_set_push_rule_actions', 'backend_put_push_rule', 'backend_delete_push_rule',
    'backend_threepids', 'backend_pushers', 'backend_set_pusher', 'backend_clear_cache',
    'backend_set_presence', 'backend_export_room_keys', 'backend_import_room_keys',
    'backend_access_token', 'backend_account_data_types', 'backend_get_presence',
    'backend_verification_request', 'backend_verification_accept', 'backend_verification_start_sas',
    'backend_verification_confirm_sas', 'backend_verification_cancel',
    'backend_timestamp_to_event', 'backend_delayed_events_list', 'backend_send_delayed_event',
    'backend_update_delayed_event', 'backend_room_aliases', 'backend_set_room_alias',
    'backend_delete_room_alias', 'backend_get_room_visibility', 'backend_set_room_visibility',
    'backend_upgrade_room',
  ];

  const room = (roomId, name, extra) => ({
    roomId, name, topic: null, encrypted: false, displayName: name, avatarUrl: null,
    canonicalAlias: null, isDirect: false, isSpace: false, joinedMembers: 3, notifications: 0,
    highlights: 0, ...extra,
  });
  const rooms = [
    room('!anton:test.local', 'Anton', { isDirect: true, encrypted: true, joinedMembers: 2, notifications: 2 }),
    room('!dev:test.local', 'Diddy Dev', { topic: 'Build things', joinedMembers: 12, canonicalAlias: '#dev:test.local' }),
    room('!team:test.local', 'Team', { isSpace: true, topic: 'Team workspace', joinedMembers: 5 }),
    room('!child:test.local', 'Team Lounge', { topic: 'Chill chat', joinedMembers: 4 }),
  ];
  const invites = [
    { roomId: '!inv:test.local', displayName: 'New Project', avatarUrl: null, isDirect: false, inviter: '@kim:test.local' },
  ];
  let n = 0;
  const msg = (sender, body, minsAgo, extra) => ({
    eventId: `$e${(n += 1)}`, sender, eventType: 'm.room.message', msgtype: 'm.text', body,
    timestampMs: now - minsAgo * 60000, utd: false, ...extra,
  });
  const messages = {
    '!anton:test.local': [
      msg('@anton:test.local', 'Hey, hast du den Build gesehen?', 50),
      msg(ME, 'Ja, läuft grün.', 48),
      msg('@anton:test.local', 'Top! **Fett** und `code`', 40, {
        formattedBody: '<strong>Fett</strong> und <code>code</code>',
      }),
      msg('@anton:test.local', 'Verschlüsselt, nicht lesbar', 30, { utd: true, body: null, msgtype: null }),
      msg(ME, 'Bild', 20, {
        msgtype: 'm.image',
        media: { url: 'mxc://test.local/pic', info: { w: 40, h: 30, mimetype: 'image/png' }, filename: 'pic.png' },
      }),
    ],
    '!dev:test.local': [
      msg('@kim:test.local', 'Release 1.16.1 ist raus', 120),
      msg(ME, 'Sehr gut', 110, { relation: { relType: null, eventId: null, key: null, inReplyTo: '$e6' } }),
      msg('@kim:test.local', 'Thread-Start', 100, { thread: { count: 2, participated: true, latestSender: ME, latestTs: now - 90 * 60000 } }),
      msg('@kim:test.local', 'Bearbeitet (alt)', 80),
      msg('@kim:test.local', 'Datei', 60, {
        msgtype: 'm.file',
        media: { url: 'mxc://test.local/doc', info: { size: 2048, mimetype: 'application/pdf' }, filename: 'doc.pdf' },
      }),
    ],
    '!child:test.local': [msg(ME, 'Hallo Lounge', 10)],
  };
  const members = (id) => [
    { userId: ME, displayName: 'Luis', avatarUrl: null, membership: 'join', powerLevel: 100 },
    { userId: '@anton:test.local', displayName: 'Anton', avatarUrl: null, membership: 'join', powerLevel: 0 },
    { userId: '@kim:test.local', displayName: 'Kim', avatarUrl: null, membership: 'join', powerLevel: 50 },
  ];
  // addresses, directory listing and upgrades of the room settings
  const localAliases = { '!dev:test.local': ['#dev:test.local', '#diddy:test.local'] };
  const canonicalByRoom = { '!dev:test.local': { alias: '#dev:test.local', alt_aliases: [] } };
  const directory = new Set();
  const joinRuleByRoom = {};
  const tombstones = {};
  const pinnedByRoom = {
    '!dev:test.local': ['$e6'],
  };
  // contact details and pushers (the Matrix shapes of GET /account/3pid and GET /pushers)
  const ownProfile = { displayName: 'Luis', avatarUrl: 'mxc://test.local/pic' };
  let lastPresence;
  let deviceVerified = true;
  // calls of the verification commands, as `cmd args` strings, for the test
  const verificationCalls = [];
  let importedKeys;
  let threepids = [{ medium: 'email', address: 'luis@test.local', validatedAt: now, addedAt: now }];
  let pushers = [];
  let devices = [
    { deviceId: 'MOCKDEV', displayName: 'Diddy', verified: true, lastSeenTs: now, lastSeenIp: '127.0.0.1', isCurrent: true },
    { deviceId: 'OTHER', displayName: 'Phone', verified: false, lastSeenTs: now - 1e8, lastSeenIp: null, isCurrent: false },
    { deviceId: 'TABLET', displayName: 'Tablet', verified: true, lastSeenTs: now - 3e5, lastSeenIp: '10.0.0.7', isCurrent: false },
  ];
  const pushRules = {
    global: { override: [], content: [], room: [], sender: [], underride: [] },
  };
  const spaceChildren = {
    '!team:test.local': [
      { state_key: '!child:test.local', content: { via: ['test.local'] } },
      { state_key: '!unjoined:test.local', content: { via: ['test.local'], suggested: true } },
    ],
  };
  const stateEvents = (roomId, type, key) => {
    const ev = (t, k, content) => ({
      type: t, state_key: k, content, sender: ME, event_id: `$s_${t}_${k}`, origin_server_ts: now - 1e7, room_id: roomId,
    });
    const pinned = pinnedByRoom[roomId] || [];
    const all = [
      ev('m.room.create', '', { creator: ME, room_version: '10', ...(roomId === '!team:test.local' ? { type: 'm.space' } : {}) }),
      ev('m.room.power_levels', '', {
        users: { [ME]: 100, '@kim:test.local': 50 }, users_default: 0, events_default: 0, state_default: 50,
        ban: 50, kick: 50, invite: 0, redact: 50, events: {},
      }),
      ev('m.room.name', '', { name: (rooms.find((r) => r.roomId === roomId) || {}).name }),
      ev('m.room.join_rules', '', { join_rule: joinRuleByRoom[roomId] || 'invite' }),
      ev('m.room.history_visibility', '', { history_visibility: 'shared' }),
      ev('m.room.guest_access', '', { guest_access: 'forbidden' }),
      ...(canonicalByRoom[roomId] ? [ev('m.room.canonical_alias', '', canonicalByRoom[roomId])] : []),
      ...(tombstones[roomId] ? [ev('m.room.tombstone', '', { body: 'This room has been replaced', replacement_room: tombstones[roomId] })] : []),
      ...(pinned.length > 0 ? [ev('m.room.pinned_events', '', { pinned: [...pinned] })] : []),
      ...(roomId === '!child:test.local' ? [ev('m.room.retention', '', { max_lifetime: 86400000 })] : []),
      ...(spaceChildren[roomId] || []).map((child) => ev('m.space.child', child.state_key, child.content)),
      ...(roomId === '!child:test.local' ? [ev('m.space.parent', '!team:test.local', { via: ['test.local'], canonical: true })] : []),
    ];
    return all.filter((e) => e.type === type && (key === undefined || key === null || e.state_key === key));
  };

  // 1x1 PNG
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const transfers = new Map();
  let handle = 0;
  const pending = [];
  const store = {
    'm.direct': { '@anton:test.local': ['!anton:test.local'] },
  };
  const calls = [];
  const unknown = [];

  const handlers = {
    backend_info: () => ({ kind: 'rust', protocol: 2, commands: COMMANDS, session: 1, active: true }),
    backend_login_flows: (a) => ({ homeserver: a.homeserver, flows: ['m.login.password'], identityProviders: [] }),
    backend_login: (a) => ({ userId: ME, deviceId: 'MOCKDEV', homeserver: HS, session: 1 }),
    backend_restore: () => ({ userId: ME, deviceId: 'MOCKDEV', homeserver: HS, session: 1 }),
    backend_whoami: () => ({ userId: ME, deviceId: 'MOCKDEV', homeserver: HS, session: 1 }),
    backend_logout: () => null,
    backend_rooms: () => rooms,
    backend_invites: () => invites,
    backend_room_messages: (a) => messages[a.roomId] || [],
    backend_room_event: (a) => (messages[a.roomId] || []).find((m) => m.eventId === a.eventId) || null,
    backend_room_history: (a) => ({ messages: messages[a.roomId] || [], prevBatch: null }),
    backend_room_thread: (a) => ({
      root: (messages[a.roomId] || []).find((m) => m.eventId === a.rootId),
      messages: [
        msg(ME, 'Antwort im Thread', 95, { relation: { relType: 'm.thread', eventId: a.rootId, key: null, inReplyTo: a.rootId, isFallingBack: true } }),
        msg('@kim:test.local', 'Zweite Antwort', 92, { relation: { relType: 'm.thread', eventId: a.rootId, key: null, inReplyTo: a.rootId, isFallingBack: true } }),
      ],
      prevBatch: null,
    }),
    backend_room_members: (a) => members(a.roomId),
    backend_room_state: (a) => stateEvents(a.roomId, a.eventType, a.stateKey),
    backend_get_account_data: (a) => (a.roomId ? null : store[a.eventType] ?? null),
    backend_set_account_data: (a) => { store[a.eventType] = a.content; return null; },
    backend_push_rules: () => JSON.parse(JSON.stringify(pushRules)),
    backend_encryption_state: () => ({
      crossSigning: true, crossSigningComplete: true, backup: 'enabled', backupOnServer: true,
      recovery: 'enabled', deviceVerified,
    }),
    backend_devices: () => JSON.parse(JSON.stringify(devices)),
    // the sidecar answers the server's password challenge first; `wrong` is refused again
    backend_rename_device: (a) => {
      const target = devices.find((d) => d.deviceId === a.deviceId);
      if (!target) throw { code: 'not_found', message: 'mock: no such device' };
      target.displayName = a.displayName || null;
      return null;
    },
    backend_delete_devices: (a) => {
      const uia = (session, errcode) => ({
        flows: [{ stages: ['m.login.password'] }], completed: [], params: {}, session,
        ...(errcode ? { errcode: 'M_FORBIDDEN', status: 401, error: 'Invalid password' } : {}),
      });
      if (!a.auth) return { deleted: false, uia: uia('uia-1') };
      if (a.auth.password !== 'secret') return { deleted: false, uia: uia(a.auth.session || 'uia-2', true) };
      devices = devices.filter((d) => !a.deviceIds.includes(d.deviceId));
      return { deleted: true };
    },
    backend_get_profile: (a) => (a.userId === ME
      ? { userId: a.userId, ...ownProfile }
      : { userId: a.userId, displayName: 'Someone', avatarUrl: null }),
    backend_set_profile: (a) => {
      if ('displayName' in a) ownProfile.displayName = a.displayName;
      if ('avatarUrl' in a) ownProfile.avatarUrl = a.avatarUrl;
      return null;
    },
    backend_send_message: () => `$sent${(n += 1)}`,
    backend_send_event: () => `$sent${(n += 1)}`,
    backend_redact: () => `$red${(n += 1)}`,
    backend_send_receipt: () => null,
    backend_set_typing: () => null,
    // global push rules (Settings > Notifications): stored like the server does, by kind and rule id
    backend_set_push_rule_actions: (a) => {
      const list = pushRules.global[a.kind] || (pushRules.global[a.kind] = []);
      const found = list.find((r) => r.rule_id === a.ruleId);
      if (found) found.actions = a.actions;
      else list.push({ rule_id: a.ruleId, default: false, enabled: true, actions: a.actions });
      return null;
    },
    backend_put_push_rule: (a) => {
      const list = pushRules.global[a.kind] || (pushRules.global[a.kind] = []);
      const index = list.findIndex((r) => r.rule_id === a.rule.rule_id);
      if (index >= 0) list[index] = a.rule;
      else list.push(a.rule);
      return null;
    },
    backend_delete_push_rule: (a) => {
      pushRules.global[a.kind] = (pushRules.global[a.kind] || []).filter((r) => r.rule_id !== a.ruleId);
      return null;
    },
    backend_clear_cache: () => null,
    backend_access_token: () => ({ accessToken: 'mock-access-token' }),
    backend_account_data_types: () => ({ types: [...Object.keys(store), 'app.diddy.extra'] }),
    // Matrix presence of the chosen status (the last request is kept for the test)
    backend_get_presence: () => ({
      presence: lastPresence ? lastPresence.presence : 'online',
      statusMsg: lastPresence && lastPresence.statusMsg ? lastPresence.statusMsg : null,
      lastActiveAgo: 0, currentlyActive: true,
    }),
    // interactive verification: the commands only record, the test pushes the flow updates
    backend_verification_request: (a) => { verificationCalls.push(`request ${a.deviceId || ''}`.trim()); return { flowId: 'flow-own' }; },
    backend_verification_accept: (a) => { verificationCalls.push(`accept ${a.flowId}`); return null; },
    backend_verification_start_sas: (a) => { verificationCalls.push(`start_sas ${a.flowId}`); return null; },
    backend_verification_confirm_sas: (a) => { verificationCalls.push(`confirm_sas ${a.flowId}`); return null; },
    backend_verification_cancel: (a) => { verificationCalls.push(`cancel ${a.flowId}${a.mismatch ? ' mismatch' : ''}`); return null; },
    backend_set_presence: (a) => {
      lastPresence = { presence: a.presence, statusMsg: a.statusMsg };
      return null;
    },
    backend_export_room_keys: () => ({ keys: JSON.stringify([{ algorithm: 'm.megolm.v1.aes-sha2', room_id: '!dev:test.local', session_id: 'S1', session_key: 'K' }]) }),
    backend_import_room_keys: (a) => {
      importedKeys = a.keys;
      return null;
    },
    backend_threepids: () => ({ threepids: JSON.parse(JSON.stringify(threepids)) }),
    backend_pushers: () => ({ pushers: JSON.parse(JSON.stringify(pushers)) }),
    // kind null removes the pusher of that address (POST /pushers/set)
    backend_set_pusher: (a) => {
      const p = a.pusher;
      const others = pushers.filter((x) => !(x.pushkey === p.pushkey && x.app_id === p.app_id));
      pushers = p.kind === null ? others : [...others, p];
      return null;
    },
    backend_set_room_notification_mode: (a) => {
      pushRules.global.override = pushRules.global.override.filter((r) => r.rule_id !== a.roomId);
      pushRules.global.room = pushRules.global.room.filter((r) => r.rule_id !== a.roomId);
      if (a.mode === 'mute') {
        pushRules.global.override.push({
          rule_id: a.roomId, default: false, enabled: true,
          conditions: [{ kind: 'event_match', key: 'room_id', pattern: a.roomId }],
          actions: ['dont_notify'],
        });
      } else if (a.mode === 'all') {
        pushRules.global.room.push({
          rule_id: a.roomId, default: false, enabled: true,
          actions: ['notify', { set_tweak: 'sound', value: 'default' }],
        });
      } else if (a.mode === 'mentions') {
        pushRules.global.room.push({
          rule_id: a.roomId, default: false, enabled: true,
          actions: ['dont_notify'],
        });
      }
      return null;
    },
    backend_send_state: (a) => {
      if (a.eventType === 'm.room.pinned_events') {
        pinnedByRoom[a.roomId] = Array.isArray(a.content && a.content.pinned) ? [...a.content.pinned] : [];
      }
      if (a.eventType === 'm.room.join_rules' && a.content && a.content.join_rule) {
        joinRuleByRoom[a.roomId] = a.content.join_rule;
      }
      if (a.eventType === 'm.room.canonical_alias') {
        canonicalByRoom[a.roomId] = a.content;
      }
      if (a.eventType === 'm.space.child') {
        const list = (spaceChildren[a.roomId] || []).filter((c) => c.state_key !== a.stateKey);
        if (a.content && Array.isArray(a.content.via)) {
          list.push({ state_key: a.stateKey, content: a.content });
        }
        spaceChildren[a.roomId] = list;
      }
      return `$st${(n += 1)}`;
    },
    backend_join: (a) => {
      if (a.room === '!unjoined:test.local' && !rooms.some((r) => r.roomId === a.room)) {
        rooms.push(room('!unjoined:test.local', 'Design Reviews', { topic: 'Weekly design critiques', joinedMembers: 7 }));
        messages['!unjoined:test.local'] = [msg(ME, 'Welcome to Design Reviews', 5)];
      }
      return a.room;
    },
    backend_notifications: (a) => {
      const all = [
        {
          roomId: '!dev:test.local',
          read: false,
          ts: messages['!dev:test.local'][0].timestampMs,
          actions: ['notify', { set_tweak: 'highlight' }],
          event: messages['!dev:test.local'][0],
        },
        {
          roomId: '!anton:test.local',
          read: false,
          ts: messages['!anton:test.local'][0].timestampMs,
          actions: ['notify'],
          event: messages['!anton:test.local'][0],
        },
        {
          // a reply: its quote is the earlier message of the same room
          roomId: '!dev:test.local',
          read: false,
          ts: messages['!dev:test.local'][1].timestampMs,
          actions: ['notify'],
          event: messages['!dev:test.local'][1],
        },
      ];
      const filtered = a.only === 'highlight'
        ? all.filter((item) => item.actions.some((act) => act && act.set_tweak === 'highlight'))
        : all;
      return { notifications: filtered, nextToken: null };
    },
    backend_space_hierarchy: (a) => {
      if (a.roomId !== '!team:test.local') return { rooms: [], nextBatch: null };
      return {
        rooms: [
          {
            roomId: '!team:test.local', name: 'Team', topic: 'Team workspace', canonicalAlias: null,
            avatarUrl: null, numJoinedMembers: 5, worldReadable: false, guestCanJoin: false,
            joinRule: 'invite', roomType: 'm.space', childrenState: [],
          },
          {
            roomId: '!child:test.local', name: 'Team Lounge', topic: 'Chill chat', canonicalAlias: null,
            avatarUrl: null, numJoinedMembers: 4, worldReadable: false, guestCanJoin: false,
            joinRule: 'restricted', roomType: null, childrenState: [],
          },
          {
            roomId: '!unjoined:test.local', name: 'Design Reviews', topic: 'Weekly design critiques',
            canonicalAlias: '#design:test.local', avatarUrl: null, numJoinedMembers: 7,
            worldReadable: false, guestCanJoin: false, joinRule: 'restricted', roomType: null,
            childrenState: [],
          },
        ],
        nextBatch: null,
      };
    },
    backend_timestamp_to_event: (a) => {
      const list = messages[a.roomId] || [];
      const pick = a.dir === 'b'
        ? [...list].reverse().find((m) => m.timestampMs <= a.ts)
        : list.find((m) => m.timestampMs >= a.ts);
      if (!pick) throw 'timestamp to event: [404 / M_NOT_FOUND] Unable to find event from the given timestamp';
      return { eventId: pick.eventId, ts: pick.timestampMs };
    },
    // MSC4140 is off on the fake homeserver: the typed failure of a server without delayed events
    backend_delayed_events_list: () => { throw { code: 'unsupported', message: 'The homeserver does not support delayed events', retryable: false }; },
    backend_send_delayed_event: () => { throw { code: 'unsupported', message: 'The homeserver does not support delayed events', retryable: false }; },
    backend_update_delayed_event: () => { throw { code: 'unsupported', message: 'The homeserver does not support delayed events', retryable: false }; },
    backend_room_aliases: (a) => ({ aliases: [...(localAliases[a.roomId] || [])] }),
    backend_set_room_alias: (a) => {
      const taken = Object.values(localAliases).some((list) => list.includes(a.alias));
      if (taken) throw 'set room alias: [409 / M_ROOM_IN_USE] Room alias already taken';
      localAliases[a.roomId] = [...(localAliases[a.roomId] || []), a.alias];
      return null;
    },
    backend_delete_room_alias: (a) => {
      Object.keys(localAliases).forEach((id) => {
        localAliases[id] = localAliases[id].filter((alias) => alias !== a.alias);
      });
      return null;
    },
    backend_get_room_visibility: (a) => ({ visibility: directory.has(a.roomId) ? 'public' : 'private' }),
    backend_set_room_visibility: (a) => {
      if (a.visibility === 'public') directory.add(a.roomId); else directory.delete(a.roomId);
      return null;
    },
    backend_upgrade_room: (a) => {
      const old = rooms.find((r) => r.roomId === a.roomId);
      const roomId = `!upgraded${(n += 1)}:test.local`;
      rooms.push(room(roomId, old ? old.name : 'Upgraded', { isSpace: Boolean(old && old.isSpace), joinedMembers: 1 }));
      messages[roomId] = [];
      tombstones[a.roomId] = roomId;
      return { replacementRoom: roomId };
    },
    backend_leave: () => null,
    backend_invite: () => null,
    backend_kick: () => null,
    backend_ban: () => null,
    backend_unban: () => null,
    backend_create_room: (a) => {
      const opts = a.options || {};
      const roomId = `!new${(n += 1)}:test.local`;
      const isSpace = Boolean(opts.creation_content && opts.creation_content.type === 'm.space');
      rooms.push(room(roomId, opts.name || (isSpace ? 'New Space' : 'New Room'), {
        topic: opts.topic || null,
        isSpace,
        isDirect: Boolean(opts.is_direct),
        encrypted: Boolean(opts.encrypted),
        joinedMembers: 1,
      }));
      return roomId;
    },
    backend_public_rooms: () => ({
      chunk: [{
        roomId: '!pub:test.local', name: 'Public Room', topic: 'Open', canonicalAlias: '#pub:test.local',
        avatarUrl: null, numJoinedMembers: 42, worldReadable: true, guestCanJoin: false, joinRule: 'public', roomType: null,
      }],
      nextBatch: null, prevBatch: null, totalRoomCountEstimate: 1,
    }),
    backend_search_users: () => ({ results: [{ userId: '@kim:test.local', displayName: 'Kim', avatarUrl: null }], limited: false }),
    backend_search_messages: (a) => {
      const allowed = Array.isArray(a.roomIds) && a.roomIds.length > 0 ? new Set(a.roomIds) : null;
      const all = Object.entries(messages)
        .filter(([roomId]) => !allowed || allowed.has(roomId))
        .flatMap(([roomId, list]) => list.map((m) => ({ roomId, m })));
      const hits = all.filter(({ m }) => m.body && m.body.toLowerCase().includes(String(a.term || '').toLowerCase()));
      return {
        results: hits.map(({ roomId, m }, i) => ({
          rank: i, roomId, eventId: m.eventId, originalEventId: m.eventId, edited: false, sender: m.sender,
          eventType: m.eventType, timestampMs: m.timestampMs, msgtype: m.msgtype, body: m.body,
          formattedBody: m.formattedBody || null,
          event: { type: m.eventType, sender: m.sender, event_id: m.eventId, room_id: roomId, origin_server_ts: m.timestampMs, content: { msgtype: m.msgtype, body: m.body } },
        })),
        nextBatch: null, count: hits.length, highlights: [a.term],
      };
    },
    backend_media_download: () => { handle += 1; transfers.set(handle, PNG); return { handle, size: 70 }; },
    backend_media_read: () => ({ data: PNG, eof: true }),
    backend_media_close: () => null,
    backend_openid_token: () => ({ access_token: 'x', token_type: 'Bearer', matrix_server_name: 'test.local', expires_in: 3600 }),
    backend_wait_sync: () => new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ idle: true }), 20000);
      pending.push((delta) => { clearTimeout(timer); resolve(delta); });
    }),
    // shell-level (not sidecar) commands the UI also invokes
    diag_log: () => null,
    log_path: () => '/tmp/diddy.log',
    connection_profiles: () => [],
    account_labels: () => ({}),
    updater_set_config: () => null,
    set_ui_language: () => null,
    set_app_icon: () => null,
    set_in_call: () => null,
    set_account_label: () => null,
    microphone_access: () => 'granted',
    agent_voice_state: () => ({ enabled: false }),
    agent_voice_bind: () => null,
    agent_voice_wait: () => new Promise(() => undefined),
    hotkey_wait: () => new Promise(() => undefined),
    hotkey_bind: () => null,
    soundboard_hotkeys_wait: () => new Promise(() => undefined),
    soundboard_hotkeys_bind: () => null,
    soundboard_hotkeys_editing: () => null,
    native_session_deactivate: () => null,
    link_preview_fetch: () => null,
  };

  window.__DIDDY_SHELL__ = 'electron';
  window.__TAURI_INTERNALS__ = {
    invoke(cmd, args) {
      calls.push(cmd);
      const fn = handlers[cmd];
      if (!fn) {
        unknown.push(cmd);
        return Promise.reject({ code: 'unsupported', message: `mock: no handler for ${cmd}` });
      }
      return Promise.resolve().then(() => fn(args || {}));
    },
  };
  window.__mock = {
    calls, unknown,
    lastPresence: () => lastPresence,
    importedKeys: () => importedKeys,
    verificationCalls: () => [...verificationCalls],
    setDeviceVerified: (value) => { deviceVerified = value; },
    // a changed verification flow, as the sidecar announces it
    verification: (flow) => pending.splice(0).forEach((resolve) => resolve({
      verification: [{ userId: ME, isSelf: true, ...flow }],
    })),
    push: (delta) => pending.splice(0).forEach((resolve) => resolve(delta)),
    addIncomingMessage: (roomId, sender, body, highlight = false) => {
      const m = msg(sender, body, 0);
      if (!messages[roomId]) messages[roomId] = [];
      messages[roomId].push(m);
      const target = rooms.find((r) => r.roomId === roomId);
      if (target) {
        target.notifications = (target.notifications || 0) + 1;
        if (highlight) target.highlights = (target.highlights || 0) + 1;
      }
      pending.splice(0).forEach((resolve) => resolve({
        nextBatch: `b${(n += 1)}`,
        rooms: [{ roomId, newEvents: 1, limited: false }],
      }));
      return m.eventId;
    },
    markReadElsewhere: (roomId, eventId) => {
      const target = rooms.find((r) => r.roomId === roomId);
      if (target) {
        target.notifications = 0;
        target.highlights = 0;
      }
      pending.splice(0).forEach((resolve) => resolve({
        nextBatch: `b${(n += 1)}`,
        rooms: [{ roomId, newEvents: 0, limited: false }],
        ephemeral: [{ roomId, receipts: [{ eventId: eventId || '$read', userId: ME, receiptType: 'm.read' }] }],
      }));
    },
    addInvite: (roomId, displayName, inviter) => {
      invites.push({ roomId, displayName, avatarUrl: null, isDirect: false, inviter });
      pending.splice(0).forEach((resolve) => resolve({
        nextBatch: `b${(n += 1)}`,
        invitedRoomIds: [roomId],
      }));
    },
    errors: [],
  };
  window.addEventListener('error', (e) => window.__mock.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__mock.errors.push(`rejection: ${e.reason && e.reason.message ? e.reason.message : e.reason}`));

  // the page is served as /native-mock.html; the app routes by path, so present it as the root
  if (location.pathname.endsWith('native-mock.html')) history.replaceState(null, '', '/');

  // opted in and already signed in, as after the first run
  localStorage.setItem('diddy_rust_backend', '1');
  localStorage.setItem('diddy_rust_backend_identity', JSON.stringify({ homeserver: HS, userId: ME }));
  localStorage.setItem(`diddy-intro-seen:${ME}`, '1');
})();
