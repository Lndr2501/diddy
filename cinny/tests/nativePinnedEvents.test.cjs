/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads CommonJS. */
// Unit tests for native pinned events (src/client/nativePinnedEvents.ts).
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
      throw new Error(`Unexpected external import: ${specifier}`);
    };
    const fn = vm.runInThisContext(`(function (exports, require) { ${outputText}\n})`, {
      filename: resolved,
    });
    fn(exports, localRequire);
    return exports;
  };
  return load(path.join(srcRoot, 'client/nativePinnedEvents.ts'));
};

const pinned = createLoader();

const msg = (eventId, timestampMs, body = eventId) => ({
  eventId,
  sender: '@alice:hs',
  eventType: 'm.room.message',
  msgtype: 'm.text',
  body,
  timestampMs,
  utd: false,
});

const createFakeSession = (handler) => {
  const calls = [];
  return {
    calls,
    call: async (cmd, args = {}) => {
      calls.push({ cmd, args });
      return handler(cmd, args);
    },
  };
};

test('parsePinnedEventIds deduplicates and ignores malformed entries', () => {
  assert.deepEqual(pinned.parsePinnedEventIds([]), []);
  assert.deepEqual(pinned.parsePinnedEventIds(null), []);
  assert.deepEqual(
    pinned.parsePinnedEventIds([
      {
        type: 'm.room.pinned_events',
        state_key: '',
        content: { pinned: ['$a', '', 42, '$b', '$a', '   ', null, '$c'] },
      },
    ]),
    ['$a', '$b', '$c']
  );
});

test('fetchNativePinnedEventIds reads m.room.pinned_events and returns empty on unsupported', async () => {
  const session = createFakeSession(async (cmd, args) => {
    assert.equal(cmd, 'backend_room_state');
    assert.equal(args.eventType, 'm.room.pinned_events');
    return [{ type: 'm.room.pinned_events', state_key: '', content: { pinned: ['$1', '$2'] } }];
  });
  const ids = await pinned.fetchNativePinnedEventIds(session, '!r:hs');
  assert.deepEqual(ids, ['$1', '$2']);

  const unsupported = createFakeSession(() =>
    Promise.reject(Object.assign(new Error('missing'), { code: 'unknown' }))
  );
  assert.deepEqual(await pinned.fetchNativePinnedEventIds(unsupported, '!r:hs'), []);
});

test('resolveNativePinnedMessages skips history calls when all pinned events are already loaded', async () => {
  const session = createFakeSession(async () => {
    throw new Error('should not be called');
  });
  const existing = [msg('$1', 100), msg('$2', 200)];
  const result = await pinned.resolveNativePinnedMessages(session, '!r:hs', ['$1', '$2'], existing);
  assert.equal(session.calls.length, 0);
  assert.equal(result.missingIds.size, 0);
  assert.equal(result.messages.length, 2);
});

test('resolveNativePinnedMessages pages backward until found or bounded cap reached', async () => {
  const pages = new Map([
    [null, { messages: [msg('$3', 300)], prevBatch: 't2' }],
    ['t2', { messages: [msg('$2', 200)], prevBatch: 't1' }],
    ['t1', { messages: [msg('$1', 100)], prevBatch: null }],
  ]);
  const session = createFakeSession(async (cmd, args) => {
    assert.equal(cmd, 'backend_room_history');
    return pages.get(args.from ?? null);
  });

  const found = await pinned.resolveNativePinnedMessages(session, '!r:hs', ['$2', '$missing'], [
    msg('$4', 400),
  ]);
  assert.equal(session.calls.length, 3);
  assert.deepEqual(Array.from(found.missingIds), ['$missing']);
  assert.equal(found.messages.some((m) => m.eventId === '$2'), true);

  // Bounded maxPages stops early when pinned event is deeper than the cap.
  const cappedSession = createFakeSession(async (_cmd, args) => pages.get(args.from ?? null));
  const capped = await pinned.resolveNativePinnedMessages(
    cappedSession,
    '!r:hs',
    ['$1'],
    [],
    { maxPages: 1 }
  );
  assert.equal(cappedSession.calls.length, 1);
  assert.deepEqual(Array.from(capped.missingIds), ['$1']);
});

test('unpinNativeEvent removes the target event and sends m.room.pinned_events state', async () => {
  const session = createFakeSession(async (cmd) => {
    if (cmd === 'backend_room_state') {
      return [{ type: 'm.room.pinned_events', state_key: '', content: { pinned: ['$1', '$2', '$3'] } }];
    }
    if (cmd === 'backend_send_state') return '$state1';
    throw new Error(`unexpected ${cmd}`);
  });
  const next = await pinned.unpinNativeEvent(session, '!r:hs', '$2');
  assert.deepEqual(next, ['$1', '$3']);
  assert.equal(session.calls[1].cmd, 'backend_send_state');
  assert.deepEqual(session.calls[1].args, {
    roomId: '!r:hs',
    eventType: 'm.room.pinned_events',
    stateKey: '',
    content: { pinned: ['$1', '$3'] },
  });
});
