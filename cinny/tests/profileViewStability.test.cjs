// One user changing their Diddy profile must not hand every other name on screen a new profile
// object: readProfileForView keeps a user's object while their data stays the same, so views
// reading it through useSyncExternalStore (DiddyName, member rows, presence) do not draw again.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const appDir = path.join(__dirname, '../src/app');
const compile = (file) =>
  ts.transpileModule(fs.readFileSync(path.join(appDir, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;

const sameJson = {};
vm.runInNewContext(compile('utils/sameJson.ts'), { exports: sameJson });

/** Anything not needed here: callable, constructible, every property is another stub. */
const stub = new Proxy(function stubFn() {}, {
  get: (target, key) => (key === Symbol.toPrimitive ? () => '' : stub),
  apply: () => undefined,
  construct: () => stub,
});
const anyModule = new Proxy({}, { get: () => stub });

const PROFILE_EVENT = 'app.diddy.profile';

/** The given methods; any other method is a no-op returning undefined. */
const fake = (obj) =>
  new Proxy(obj, { get: (target, key) => (key in target ? target[key] : () => undefined) });

/** A fresh profiles module with one options room whose profile state events the test controls. */
const build = () => {
  const stateProfiles = new Map(); // userId -> content
  const room = fake({
    roomId: '!options:x',
    currentState: {
      getStateEvents: (type, key) => {
        if (key === undefined) return [];
        const content = type === PROFILE_EVENT ? stateProfiles.get(key) : undefined;
        return content
          ? { getContent: () => content, getTs: () => 1000, getSender: () => key }
          : null;
      },
    },
    getMember: () => ({ membership: 'join' }),
    getMyMembership: () => 'join',
  });
  const handlers = new Map();
  let attached = false;
  const makeClient = () =>
    fake({
      getUserId: () => '@me:x',
      getSafeUserId: () => '@me:x',
      getAccountData: () => undefined,
      isInitialSyncComplete: () => true,
      getRoom: () => room,
      getRooms: () => [room],
      on: (event, handler) => handlers.set(event, handler),
      off: () => undefined,
    });
  const react = {
    useMemo: (fn) => fn(),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  };
  const modules = {
    react,
    'matrix-js-sdk': {
      ClientEvent: { Room: 'Room', AccountData: 'accountData' },
      RoomEvent: { Timeline: 'Room.timeline', MyMembership: 'Room.myMembership' },
      RoomStateEvent: { Events: 'RoomState.events' },
      MatrixEventEvent: { Decrypted: 'Event.decrypted' },
      EventType: { RoomMember: 'm.room.member' },
      Direction: { Backward: 'b' },
      Filter: stub,
    },
    './types': {
      PROFILE_EVENT,
      BADGE_DEF_EVENT: 'app.diddy.badge',
      BADGE_AWARD_EVENT: 'app.diddy.award',
      OPTIONS_MARKER_EVENT: 'app.diddy.options',
      GLOBAL_BADGES: [],
      MAX_SHOWN_BADGES: 4,
    },
    './optionsRoom': {
      // empty while attaching: the room scans and backfills (network) are not part of this test
      getOptionsRooms: () => (attached ? [room] : []),
      attachRoomListSync: () => undefined,
      isOptionsRoom: () => true,
      isLightOptionsRoom: () => false,
      getPrimaryOptionsRoom: () => room,
      LIGHT_ROOMS_EVENT: 'light',
    },
    // a new object on every read, like the real sanitizer
    './sanitize': { sanitizeProfile: (c) => JSON.parse(JSON.stringify(c)), sanitizeBadgeDef: stub },
    './profilePick': {
      pickNewestProfile: (candidates, sanitize) => {
        const c = candidates.find(Boolean);
        return c ? sanitize(c.content) : undefined;
      },
      staleProfileRooms: () => [],
    },
    './previewOverride': { usePreviewOverride: () => undefined },
    '../../utils/sameJson': sameJson,
  };
  const exportsObj = {};
  const window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
  vm.runInNewContext(compile('plugins/diddy/profiles.ts'), {
    exports: exportsObj,
    require: (id) => modules[id] ?? anyModule,
    window,
    queueMicrotask,
    console,
    Date,
    JSON,
  });
  const mx = makeClient();
  // a hook attaches the store to the client (listens for new Diddy events)
  exportsObj.useOwnProfileKnown(mx);
  attached = true;
  /** A new profile event arrived: the store moves to the next data version. */
  const profileEvent = async (userId) => {
    handlers.get('RoomState.events')({
      getType: () => PROFILE_EVENT,
      getStateKey: () => userId,
      getRoomId: () => room.roomId,
    });
    await new Promise((resolve) => {
      queueMicrotask(resolve);
    });
  };
  return { mod: exportsObj, mx, makeClient, stateProfiles, profileEvent };
};

test('an unchanged profile keeps its object across data versions', async () => {
  const { mod, mx, stateProfiles, profileEvent } = build();
  stateProfiles.set('@a:x', { v: 1, bio: 'hi', shownBadges: ['x'] });
  stateProfiles.set('@b:x', { v: 1, bio: 'b' });
  const a1 = mod.readProfileForView(mx, '@a:x');
  const b1 = mod.readProfileForView(mx, '@b:x');
  assert.equal(a1.bio, 'hi');
  assert.equal(mod.readProfileForView(mx, '@a:x'), a1, 'same version: cached');

  // only @b changes their profile
  stateProfiles.set('@b:x', { v: 1, bio: 'changed' });
  await profileEvent('@b:x');
  assert.equal(mod.readProfileForView(mx, '@a:x'), a1, 'the other user keeps the same object');
  const b2 = mod.readProfileForView(mx, '@b:x');
  assert.notEqual(b2, b1);
  assert.equal(b2.bio, 'changed');

  // same data written again (e.g. a re-announce): still the same object
  stateProfiles.set('@b:x', { bio: 'changed', v: 1 });
  await profileEvent('@b:x');
  assert.equal(mod.readProfileForView(mx, '@b:x'), b2);
});

test('a user without a profile stays undefined, a removed profile goes away', async () => {
  const { mod, mx, stateProfiles, profileEvent } = build();
  assert.equal(mod.readProfileForView(mx, '@none:x'), undefined);
  stateProfiles.set('@a:x', { v: 1, bio: 'hi' });
  assert.equal(mod.readProfileForView(mx, '@a:x')?.bio, 'hi');
  stateProfiles.delete('@a:x');
  await profileEvent('@a:x');
  assert.equal(mod.readProfileForView(mx, '@a:x'), undefined);
});

test('another client (account switch) starts with fresh objects', () => {
  const { mod, mx, makeClient, stateProfiles } = build();
  stateProfiles.set('@a:x', { v: 1, bio: 'hi' });
  const a1 = mod.readProfileForView(mx, '@a:x');
  const other = makeClient();
  const a2 = mod.readProfileForView(other, '@a:x');
  assert.deepEqual(a2, a1);
  assert.notEqual(a2, a1, 'nothing is carried over from the previous account');
});

test('useDiddyProfile reads the stable per-user snapshot', async () => {
  const { mod, mx, stateProfiles, profileEvent } = build();
  stateProfiles.set('@a:x', { v: 1, bio: 'hi' });
  const first = mod.useDiddyProfile(mx, '@a:x');
  stateProfiles.set('@b:x', { v: 1, bio: 'b' });
  await profileEvent('@b:x');
  assert.equal(mod.useDiddyProfile(mx, '@a:x'), first);
  assert.equal(mod.useDiddyProfile(mx, undefined), undefined);
});
