/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Native moderation (src/client/nativeModeration.ts): kick, ban and unban calls, typed M_FORBIDDEN
// errors, which actions the profile offers, and who may delete a message.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// The code under test runs in its own realm, so compare structure through JSON.
const same = (actual, expected) =>
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)));

const srcDir = path.join(__dirname, '../src/client');
const sharedCache = new Map();
const load = (name, cache = sharedCache) => {
  if (cache.has(name)) return cache.get(name);
  const filename = path.join(srcDir, `${name}.ts`);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(name, exports);
  vm.runInNewContext(
    compiled,
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Error, Array, Object, Map, Set, WeakMap, Promise, JSON },
    { filename }
  );
  return exports;
};

const {
  banNativeMember,
  canDeleteNativeMessage,
  kickNativeMember,
  moderationOptions,
  runNativeModeration,
  unbanNativeMember,
} = load('nativeModeration');
const { NativeBackendError } = load('nativeBackendError');

const recorder = (result) => {
  const calls = [];
  return {
    calls,
    call: async (cmd, args) => {
      calls.push([cmd, args]);
      if (result instanceof Error) throw result;
      return result;
    },
  };
};

test('kick, ban and unban call their commands with a trimmed reason', async () => {
  const session = recorder(undefined);
  await kickNativeMember(session, '!r:hs', '@bob:hs', '  spam ');
  await banNativeMember(session, '!r:hs', '@bob:hs', 'abuse');
  await unbanNativeMember(session, '!r:hs', '@bob:hs');
  same(session.calls, [
    ['backend_kick', { roomId: '!r:hs', userId: '@bob:hs', reason: 'spam' }],
    ['backend_ban', { roomId: '!r:hs', userId: '@bob:hs', reason: 'abuse' }],
    ['backend_unban', { roomId: '!r:hs', userId: '@bob:hs' }],
  ]);
});

test('a blank reason is not sent', async () => {
  const session = recorder(undefined);
  await runNativeModeration('kick', session, '!r:hs', '@bob:hs', '   ');
  await runNativeModeration('ban', session, '!r:hs', '@bob:hs', '');
  await runNativeModeration('unban', session, '!r:hs', '@bob:hs', undefined);
  same(
    session.calls.map(([cmd, args]) => [cmd, 'reason' in args]),
    [
      ['backend_kick', false],
      ['backend_ban', false],
      ['backend_unban', false],
    ]
  );
});

test('a server refusal rejects as a typed forbidden error', async () => {
  for (const action of ['kick', 'ban', 'unban']) {
    const session = recorder(new Error(`${action}: [403 / M_FORBIDDEN] You do not have permission`));
    await assert.rejects(
      runNativeModeration(action, session, '!r:hs', '@bob:hs'),
      (err) => err instanceof NativeBackendError && err.code === 'forbidden'
    );
  }
});

const facts = (over = {}) => ({
  isSelf: false,
  membership: 'join',
  targetIsCreator: false,
  hasMorePower: true,
  canKick: true,
  canBan: true,
  ...over,
});

test('moderation options follow power levels and membership', () => {
  same(moderationOptions(facts()), { kick: true, ban: true, unban: false });
  same(moderationOptions(facts({ canKick: false })), { kick: false, ban: true, unban: false });
  same(moderationOptions(facts({ canBan: false })), { kick: true, ban: false, unban: false });
  same(moderationOptions(facts({ membership: 'invite' })), { kick: true, ban: true, unban: false });
  // Someone who left can be banned but not kicked.
  same(moderationOptions(facts({ membership: 'leave' })), { kick: false, ban: true, unban: false });
  // A banned member can only be unbanned.
  same(moderationOptions(facts({ membership: 'ban' })), { kick: false, ban: false, unban: true });
  same(moderationOptions(facts({ membership: 'ban', canBan: false })), {
    kick: false,
    ban: false,
    unban: false,
  });
  // Matrix treats an unban as a removal: it needs the kick level as well.
  same(moderationOptions(facts({ membership: 'ban', canKick: false })), {
    kick: false,
    ban: false,
    unban: false,
  });
});

test('nobody moderates themselves, a creator or someone of equal rank', () => {
  const none = { kick: false, ban: false, unban: false };
  same(moderationOptions(facts({ isSelf: true })), none);
  same(moderationOptions(facts({ targetIsCreator: true })), none);
  same(moderationOptions(facts({ hasMorePower: false })), none);
  same(moderationOptions(facts({ hasMorePower: false, membership: 'ban' })), none);
});

test('own messages can always be deleted, others need the redact power level', () => {
  assert.equal(canDeleteNativeMessage(true, false), true);
  assert.equal(canDeleteNativeMessage(false, false), false);
  assert.equal(canDeleteNativeMessage(false, true), true);
});
