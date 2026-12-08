// One user changing their Diddy profile or badges must not hand every other subscribed view a
// new snapshot object; unsubscribed reads must not accumulate across versions; separate clients
// must keep independent snapshot caches when interleaved.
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
const trust = {};
vm.runInNewContext(compile('plugins/diddy/trust.ts'), { exports: trust });

/** Anything not needed here: callable, constructible, every property is another stub. */
const stub = new Proxy(function stubFn() {}, {
  get: (target, key) => (key === Symbol.toPrimitive ? () => '' : stub),
  apply: () => undefined,
  construct: () => stub,
});
const anyModule = new Proxy({}, { get: () => stub });

const PROFILE_EVENT = 'app.diddy.profile';
const BADGE_DEF_EVENT = 'app.diddy.badge';
const BADGE_AWARD_EVENT = 'app.diddy.award';

/** The given methods; any other method is a no-op returning undefined. */
const fake = (obj) =>
  new Proxy(obj, { get: (target, key) => (key in target ? target[key] : () => undefined) });

/** A fresh profiles module with one options room whose state events the test controls. */
const build = () => {
  const stateProfiles = new Map(); // userId -> content
  const badgeDefs = new Map(); // badgeId -> { content, sender, ts }
  const badgeAwards = new Map(); // stateKey -> { content, sender, ts }
  const makeRoom = () =>
    fake({
      roomId: '!options:x',
      currentState: {
        maySendStateEvent: () => true,
        getStateEvents: (type, key) => {
          if (type === 'app.diddy.options' && key === '') {
            return { getContent: () => ({ v: 1 }), getTs: () => 1, getSender: () => '@me:x' };
          }
          if (key === undefined) {
            if (type === BADGE_DEF_EVENT) {
              return Array.from(badgeDefs.entries()).map(([id, rec]) => ({
                getStateKey: () => id,
                getContent: () => rec.content,
                getTs: () => rec.ts,
                getSender: () => rec.sender,
              }));
            }
            if (type === BADGE_AWARD_EVENT) {
              return Array.from(badgeAwards.entries()).map(([id, rec]) => ({
                getStateKey: () => id,
                getContent: () => rec.content,
                getTs: () => rec.ts,
                getSender: () => rec.sender,
              }));
            }
            return [];
          }
          if (type === BADGE_DEF_EVENT) {
            const rec = badgeDefs.get(key);
            return rec
              ? { getContent: () => rec.content, getTs: () => rec.ts, getSender: () => rec.sender }
              : null;
          }
          if (type === BADGE_AWARD_EVENT) {
            const rec = badgeAwards.get(key);
            return rec
              ? { getContent: () => rec.content, getTs: () => rec.ts, getSender: () => rec.sender }
              : null;
          }
          const content = type === PROFILE_EVENT ? stateProfiles.get(key) : undefined;
          return content
            ? { getContent: () => content, getTs: () => 1000, getSender: () => key }
            : null;
        },
      },
      getMember: () => ({ membership: 'join' }),
      getMyMembership: () => 'join',
      loadMembersIfNeeded: () => Promise.resolve(true),
      getLiveTimeline: () => ({ getEvents: () => [] }),
    });
  const room = makeRoom();
  const handlers = new Map();
  let attached = false;
  const makeClient = () => {
    const client = fake({
      getUserId: () => '@me:x',
      getSafeUserId: () => '@me:x',
      getAccountData: () => undefined,
      isInitialSyncComplete: () => true,
      isRoomEncrypted: () => false,
      scrollback: () => Promise.resolve(room),
      createMessagesRequest: () => Promise.resolve({ chunk: [] }),
      getRoom: () => room,
      getRooms: () => [room],
      on: (event, handler) => handlers.set(event, handler),
      off: () => undefined,
    });
    const wasAttached = attached;
    attached = false;
    exportsObj.useOwnProfileKnown(client);
    attached = wasAttached;
    return client;
  };

  let capturedStore = null;
  const react = {
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useSyncExternalStore: (subscribe, getSnapshot) => {
      const value = getSnapshot();
      capturedStore = { subscribe, getSnapshot };
      return value;
    },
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
      BADGE_DEF_EVENT,
      BADGE_AWARD_EVENT,
      OPTIONS_MARKER_EVENT: 'app.diddy.options',
      GLOBAL_BADGES: [{ id: 'global.star', label: 'Star', global: true }],
      MAX_SHOWN_BADGES: 4,
      parseAwardStateKey: (key) => {
        const i = key.indexOf('|');
        return i > 0 ? { badgeId: key.slice(0, i), userId: key.slice(i + 1) } : undefined;
      },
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
    './sanitize': {
      sanitizeProfile: (c) => JSON.parse(JSON.stringify(c)),
      sanitizeBadgeDef: (c, id) => (c && c.label ? { id, label: c.label, global: false } : undefined),
    },
    './profilePick': {
      pickNewestProfile: (candidates, sanitize) => {
        const c = candidates.find(Boolean);
        return c ? sanitize(c.content) : undefined;
      },
      staleProfileRooms: () => [],
    },
    './previewOverride': { usePreviewOverride: () => undefined },
    './badgePower': { badgeStateOpenToMembers: () => true, hardenBadgePower: () => undefined },
    './trust': trust,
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
  attached = true;

  /** Mounts one hook using React's render -> subscribe -> repeated getSnapshot lifecycle. */
  const mount = (callHook) => {
    capturedStore = null;
    const initial = callHook();
    assert.ok(capturedStore, 'hook must call useSyncExternalStore');
    const { subscribe, getSnapshot } = capturedStore;
    let notifications = 0;
    const unsubscribe = subscribe(() => {
      notifications += 1;
    });
    return {
      initial,
      read: () => getSnapshot(),
      notifications: () => notifications,
      unmount: unsubscribe,
    };
  };

  /** A new Diddy state event arrived: the store moves to the next data version. */
  const stateEvent = async (type, stateKey) => {
    handlers.get('RoomState.events')({
      getType: () => type,
      getStateKey: () => stateKey,
      getRoomId: () => room.roomId,
    });
    await new Promise((resolve) => {
      queueMicrotask(resolve);
    });
  };
  return {
    mod: exportsObj,
    mx,
    makeClient,
    stateProfiles,
    badgeDefs,
    badgeAwards,
    mount,
    profileEvent: (userId) => stateEvent(PROFILE_EVENT, userId),
    badgeDefEvent: (id) => stateEvent(BADGE_DEF_EVENT, id),
    badgeAwardEvent: (key) => stateEvent(BADGE_AWARD_EVENT, key),
  };
};

test('useDiddyProfile keeps stable snapshots across repeated reads and unrelated updates, then drops them on unmount', async () => {
  const { mod, mx, stateProfiles, mount, profileEvent } = build();
  stateProfiles.set('@a:x', { v: 1, bio: 'hi', shownBadges: ['x'] });
  stateProfiles.set('@b:x', { v: 1, bio: 'b' });

  const subA = mount(() => mod.useDiddyProfile(mx, '@a:x'));
  const subB = mount(() => mod.useDiddyProfile(mx, '@b:x'));
  const a1 = subA.initial;
  const b1 = subB.initial;
  assert.equal(a1.bio, 'hi');
  // repeated getSnapshot calls at the same version return the exact same object
  assert.equal(subA.read(), a1);
  assert.equal(subA.read(), a1);

  // only @b changes their profile
  stateProfiles.set('@b:x', { v: 1, bio: 'changed' });
  await profileEvent('@b:x');
  assert.equal(subA.read(), a1, 'subscribed @a keeps the same object');
  assert.equal(subA.read(), a1, 'repeated read after bump stays identical');
  const b2 = subB.read();
  assert.notEqual(b2, b1);
  assert.equal(b2.bio, 'changed');
  assert.equal(subB.read(), b2);

  // same data written again (re-announce): still the same object
  stateProfiles.set('@b:x', { bio: 'changed', v: 1 });
  await profileEvent('@b:x');
  assert.equal(subB.read(), b2);

  // unmounting clears cross-version retention so scrolled-past users do not accumulate
  subA.unmount();
  await profileEvent('@b:x');
  const afterUnmount = mod.readProfileForView(mx, '@a:x');
  assert.deepEqual(afterUnmount, a1);
  assert.notEqual(afterUnmount, a1, 'unsubscribed snapshot is not kept across versions');
  subB.unmount();
});

test('a user without a profile stays undefined and a removed profile goes away', async () => {
  const { mod, mx, stateProfiles, mount, profileEvent } = build();
  const none = mount(() => mod.useDiddyProfile(mx, '@none:x'));
  assert.equal(none.initial, undefined);
  assert.equal(none.read(), undefined);
  assert.equal(mod.useDiddyProfile(mx, undefined), undefined);

  stateProfiles.set('@a:x', { v: 1, bio: 'hi' });
  const subA = mount(() => mod.useDiddyProfile(mx, '@a:x'));
  assert.equal(subA.initial?.bio, 'hi');
  stateProfiles.delete('@a:x');
  await profileEvent('@a:x');
  assert.equal(subA.read(), undefined);
  assert.equal(subA.read(), undefined);
  subA.unmount();
  none.unmount();
});

test('useBadgeDefs and useUserBadges stay stable across repeated reads and unrelated updates, and prune on unmount', async () => {
  const {
    mod,
    mx,
    stateProfiles,
    badgeDefs,
    badgeAwards,
    mount,
    profileEvent,
    badgeDefEvent,
    badgeAwardEvent,
  } = build();
  badgeDefs.set('custom.cat', { content: { label: 'Cat' }, sender: '@me:x', ts: 100 });
  badgeAwards.set('custom.cat|@a:x', {
    content: { by: '@me:x', at: 200 },
    sender: '@me:x',
    ts: 200,
  });

  const defsSub = mount(() => mod.useBadgeDefs(mx));
  const aBadges = mount(() => mod.useUserBadges(mx, '@a:x'));
  const noneBadges = mount(() => mod.useUserBadges(mx, '@none:x'));

  const d1 = defsSub.initial;
  const ab1 = aBadges.initial;
  const nb1 = noneBadges.initial;
  assert.equal(defsSub.read(), d1);
  assert.equal(aBadges.read(), ab1);
  assert.equal(ab1.length, 1);
  assert.equal(noneBadges.read(), nb1);
  assert.equal(nb1.length, 0);

  // unrelated profile change bumps version: defs and @a's badges keep identity
  stateProfiles.set('@other:x', { v: 1, bio: 'x' });
  await profileEvent('@other:x');
  assert.equal(defsSub.read(), d1);
  assert.equal(defsSub.read(), d1);
  assert.equal(aBadges.read(), ab1);
  assert.equal(aBadges.read(), ab1);
  assert.equal(noneBadges.read(), nb1);

  // changing a badge definition yields new defs and new awarded array for @a
  badgeDefs.set('custom.cat', { content: { label: 'Big Cat' }, sender: '@me:x', ts: 300 });
  await badgeDefEvent('custom.cat');
  const d2 = defsSub.read();
  assert.notEqual(d2, d1);
  assert.equal(defsSub.read(), d2);
  const ab2 = aBadges.read();
  assert.notEqual(ab2, ab1);
  assert.equal(ab2[0].label, 'Big Cat');
  assert.equal(aBadges.read(), ab2);

  // revoking @a's badge falls back to the shared empty array
  badgeAwards.delete('custom.cat|@a:x');
  await badgeAwardEvent('custom.cat|@a:x');
  assert.equal(aBadges.read(), nb1);

  // re-award, then unmount and verify unsubscribed badge snapshot is released on next version
  badgeAwards.set('custom.cat|@a:x', {
    content: { by: '@me:x', at: 400 },
    sender: '@me:x',
    ts: 400,
  });
  await badgeAwardEvent('custom.cat|@a:x');
  const ab3 = aBadges.read();
  aBadges.unmount();
  await profileEvent('@other:x');
  const aBadgesAgain = mount(() => mod.useUserBadges(mx, '@a:x'));
  assert.deepEqual(aBadgesAgain.initial, ab3);
  assert.notEqual(aBadgesAgain.initial, ab3);

  aBadgesAgain.unmount();
  noneBadges.unmount();
  defsSub.unmount();
});

test('interleaved snapshot reads across two clients keep independent stable references (A -> B -> A)', async () => {
  const { mod, mx: clientA, makeClient, stateProfiles, badgeDefs, badgeAwards, mount, profileEvent } =
    build();
  const clientB = makeClient();
  stateProfiles.set('@a:x', { v: 1, bio: 'hi' });
  badgeDefs.set('custom.cat', { content: { label: 'Cat' }, sender: '@me:x', ts: 100 });
  badgeAwards.set('custom.cat|@a:x', {
    content: { by: '@me:x', at: 200 },
    sender: '@me:x',
    ts: 200,
  });

  const profA = mount(() => mod.useDiddyProfile(clientA, '@a:x'));
  const profB = mount(() => mod.useDiddyProfile(clientB, '@a:x'));
  const defsA = mount(() => mod.useBadgeDefs(clientA));
  const defsB = mount(() => mod.useBadgeDefs(clientB));
  const badgesA = mount(() => mod.useUserBadges(clientA, '@a:x'));
  const badgesB = mount(() => mod.useUserBadges(clientB, '@a:x'));

  assert.deepEqual(profB.initial, profA.initial);
  assert.notEqual(profB.initial, profA.initial, 'clients do not share profile objects');
  assert.notEqual(defsB.initial, defsA.initial, 'clients do not share badge defs arrays');
  assert.notEqual(badgesB.initial, badgesA.initial, 'clients do not share badge arrays');

  // reading B between reads of A at the same version preserves A's identity
  assert.equal(profA.read(), profA.initial);
  assert.equal(profB.read(), profB.initial);
  assert.equal(defsA.read(), defsA.initial);
  assert.equal(defsB.read(), defsB.initial);
  assert.equal(badgesA.read(), badgesA.initial);
  assert.equal(badgesB.read(), badgesB.initial);

  // and across an unrelated version bump while interleaved
  stateProfiles.set('@z:x', { v: 1, bio: 'z' });
  await profileEvent('@z:x');
  assert.equal(profA.read(), profA.initial);
  assert.equal(profB.read(), profB.initial);
  assert.equal(defsA.read(), defsA.initial);
  assert.equal(defsB.read(), defsB.initial);
  assert.equal(badgesA.read(), badgesA.initial);
  assert.equal(badgesB.read(), badgesB.initial);

  profA.unmount();
  profB.unmount();
  defsA.unmount();
  defsB.unmount();
  badgesA.unmount();
  badgesB.unmount();
});
