/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
  const fn = vm.runInThisContext(`(function(exports, require) {\n${compiled}\n})`, { filename });
  fn(exports, (id) => load(path.basename(id), cache));
  return exports;
};

const mod = load('nativeNotifications');

const makeRoom = (roomId, extra = {}) => ({
  roomId,
  name: roomId,
  topic: null,
  encrypted: false,
  displayName: roomId,
  avatarUrl: null,
  canonicalAlias: null,
  isDirect: false,
  isSpace: false,
  joinedMembers: 2,
  notifications: 0,
  highlights: 0,
  ...extra,
});

test('diffNativeUnread detects increases, highlights, muted rooms, spaces, and clears', () => {
  const initialRooms = {
    '!a:hs': makeRoom('!a:hs', { notifications: 1, highlights: 0 }),
    '!b:hs': makeRoom('!b:hs', { notifications: 2, highlights: 0 }),
    '!muted:hs': makeRoom('!muted:hs', { notifications: 0, highlights: 0 }),
    '!space:hs': makeRoom('!space:hs', { isSpace: true, notifications: 0 }),
  };
  const prev = mod.snapshotNativeUnread(initialRooms);
  assert.equal(prev.has('!space:hs'), false);

  const nextRooms = {
    '!a:hs': makeRoom('!a:hs', { notifications: 2, highlights: 1 }),
    '!b:hs': makeRoom('!b:hs', { notifications: 0, highlights: 0 }),
    '!muted:hs': makeRoom('!muted:hs', { notifications: 3, highlights: 1 }),
    '!space:hs': makeRoom('!space:hs', { isSpace: true, notifications: 5 }),
    '!new:hs': makeRoom('!new:hs', { notifications: 1, highlights: 0 }),
  };

  const diff = mod.diffNativeUnread(prev, nextRooms, new Set(['!muted:hs']));
  assert.deepEqual(diff.increased, [
    {
      roomId: '!a:hs',
      prevTotal: 1,
      prevHighlight: 0,
      nextTotal: 2,
      nextHighlight: 1,
      isHighlight: true,
    },
    {
      roomId: '!new:hs',
      prevTotal: 0,
      prevHighlight: 0,
      nextTotal: 1,
      nextHighlight: 0,
      isHighlight: false,
    },
  ]);
  assert.deepEqual(diff.cleared, ['!b:hs']);
});

test('isNativeNotificationMessage filters own messages, edits, redactions, and reactions', () => {
  const base = {
    eventId: '$e1',
    sender: '@anton:hs',
    eventType: 'm.room.message',
    msgtype: 'm.text',
    body: 'Hi',
    timestampMs: 1,
    utd: false,
  };
  assert.equal(mod.isNativeNotificationMessage(base, '@luis:hs'), true);
  assert.equal(mod.isNativeNotificationMessage(base, '@anton:hs'), false);
  assert.equal(mod.isNativeNotificationMessage({ ...base, redacted: true }, '@luis:hs'), false);
  assert.equal(
    mod.isNativeNotificationMessage(
      { ...base, relation: { relType: 'm.replace', eventId: '$0', key: null, inReplyTo: null } },
      '@luis:hs'
    ),
    false
  );
  assert.equal(
    mod.isNativeNotificationMessage({ ...base, eventType: 'm.reaction' }, '@luis:hs'),
    false
  );
  assert.equal(
    mod.isNativeNotificationMessage({ ...base, eventType: 'm.sticker' }, '@luis:hs'),
    true
  );
  assert.equal(
    mod.isNativeNotificationMessage({ ...base, eventType: 'm.poll.start' }, '@luis:hs'),
    true
  );
});

test('nativeMessagePreview handles text, reply fallback, spoilers, media, stickers, and UTD', () => {
  const mk = (extra) => ({
    eventId: '$e1',
    sender: '@a:hs',
    eventType: 'm.room.message',
    msgtype: 'm.text',
    body: 'Hello',
    timestampMs: 1,
    utd: false,
    ...extra,
  });

  assert.equal(mod.nativeMessagePreview(mk({ utd: true })), '');
  assert.equal(mod.nativeMessagePreview(mk({ eventType: 'm.sticker' })), 'Sticker');
  assert.equal(mod.nativeMessagePreview(mk({ msgtype: 'm.image' })), 'Image');
  assert.equal(mod.nativeMessagePreview(mk({ msgtype: 'm.file' })), 'File');
  assert.equal(
    mod.nativeMessagePreview(mk({ formattedBody: '<span data-mx-spoiler>secret</span>' })),
    'Spoiler'
  );
  assert.equal(
    mod.nativeMessagePreview(mk({ body: '> <@b:hs> quoted\n\nActual reply' })),
    'Actual reply'
  );
  assert.equal(mod.nativeMessagePreview(mk({ body: 'a'.repeat(150) })).length, 120);
});

test('roomsWithOwnReceipt returns rooms containing receipts from myUserId', () => {
  const ephemeral = [
    {
      roomId: '!r1:hs',
      receipts: [{ eventId: '$e1', userId: '@other:hs', receiptType: 'm.read' }],
    },
    {
      roomId: '!r2:hs',
      receipts: [{ eventId: '$e2', userId: '@luis:hs', receiptType: 'm.read.private' }],
    },
  ];
  assert.deepEqual(mod.roomsWithOwnReceipt(ephemeral, '@luis:hs'), ['!r2:hs']);
  assert.deepEqual(mod.roomsWithOwnReceipt(ephemeral, undefined), []);
});

test('formatNativeWindowTitle joins room, space, and app name', () => {
  assert.equal(mod.formatNativeWindowTitle('Dev', 'Team', 'Diddy'), 'Dev – Team – Diddy');
  assert.equal(mod.formatNativeWindowTitle('Anton', undefined, 'Diddy'), 'Anton – Diddy');
  assert.equal(mod.formatNativeWindowTitle(undefined, undefined, 'Diddy'), 'Diddy');
});

test('shouldTriggerEscapeMarkRead requires Escape, no defaultPrevented, no open portal, and active room', () => {
  assert.equal(
    mod.shouldTriggerEscapeMarkRead({
      key: 'Escape',
      defaultPrevented: false,
      hasOpenPortal: false,
      activeRoomId: '!r1:hs',
    }),
    true
  );
  assert.equal(
    mod.shouldTriggerEscapeMarkRead({
      key: 'Escape',
      defaultPrevented: true,
      hasOpenPortal: false,
      activeRoomId: '!r1:hs',
    }),
    false
  );
  assert.equal(
    mod.shouldTriggerEscapeMarkRead({
      key: 'Escape',
      defaultPrevented: false,
      hasOpenPortal: true,
      activeRoomId: '!r1:hs',
    }),
    false
  );
  assert.equal(
    mod.shouldTriggerEscapeMarkRead({
      key: 'Escape',
      defaultPrevented: false,
      hasOpenPortal: false,
      activeRoomId: undefined,
    }),
    false
  );
});
