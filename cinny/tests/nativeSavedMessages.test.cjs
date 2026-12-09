/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Native saved-message event lookup and preview formatting (src/client/nativeSavedMessages.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.join(__dirname, '../src');
const load = (file, cache = new Map()) => {
  if (cache.has(file)) return cache.get(file);
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(file, exports);
  vm.runInNewContext(
    compiled,
    {
      exports,
      require: (id) => load(path.resolve(path.dirname(file), `${id}.ts`), cache),
      URL, Math, Date, Map, Set, Error, RegExp, Promise, console,
    },
    { filename: file }
  );
  return exports;
};

const loaded = load(path.join(root, 'client/nativeSavedMessages.ts'));
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const api = Object.fromEntries(
  Object.entries(loaded).map(([name, fn]) => [
    name,
    typeof fn === 'function'
      ? (...args) => {
          const out = fn(...args);
          return out && typeof out.then === 'function'
            ? (async () => plain(await out))()
            : plain(out);
        }
      : fn,
  ])
);

const msg = (eventId, body, extra = {}) => ({
  eventId,
  sender: '@kim:hs',
  eventType: 'm.room.message',
  msgtype: 'm.text',
  body,
  timestampMs: 1000,
  utd: false,
  ...extra,
});

const fake = (handlers) => {
  const calls = [];
  return {
    calls,
    async call(cmd, args = {}) {
      calls.push({ cmd, args: JSON.parse(JSON.stringify(args)) });
      if (!handlers[cmd]) {
        const err = new Error(`unknown command: ${cmd}`);
        err.code = 'not_installed';
        err.retryable = false;
        throw err;
      }
      return handlers[cmd](args);
    },
  };
};

test('cached messages are returned without IPC, folding edits and redactions', async () => {
  const session = fake({});
  const cached = [
    msg('$e1', 'original'),
    msg('$e2', '* updated', {
      timestampMs: 2000,
      relation: { relType: 'm.replace', eventId: '$e1', key: null, inReplyTo: null },
      newContent: { msgtype: 'm.text', body: 'updated' },
    }),
  ];
  const found = await api.loadNativeSavedMessage(session, '!r:hs', '$e1', cached);
  assert.equal(found.status, 'found');
  assert.equal(found.message.body, 'updated');
  assert.equal(session.calls.length, 0);

  const redacted = await api.loadNativeSavedMessage(session, '!r:hs', '$e1', [
    msg('$e1', 'gone'),
    msg('$red', null, { eventType: 'm.room.redaction', redacts: '$e1' }),
  ]);
  assert.deepEqual(redacted, { status: 'missing' });
});

test('uses backend_room_event when installed and maps null or redacted to missing', async () => {
  const session = fake({
    backend_room_event: ({ eventId }) => {
      if (eventId === '$ok') return msg('$ok', 'hello');
      if (eventId === '$red') return msg('$red', null, { redacted: true });
      return null;
    },
  });
  const ok = await api.loadNativeSavedMessage(session, '!r:hs', '$ok');
  assert.equal(ok.status, 'found');
  assert.equal(ok.message.body, 'hello');
  assert.deepEqual(session.calls[0], {
    cmd: 'backend_room_event',
    args: { roomId: '!r:hs', eventId: '$ok' },
  });

  assert.deepEqual(await api.loadNativeSavedMessage(session, '!r:hs', '$red'), { status: 'missing' });
  assert.deepEqual(await api.loadNativeSavedMessage(session, '!r:hs', '$gone'), { status: 'missing' });
});

test('falls back to backend_room_messages when backend_room_event is not installed', async () => {
  const session = fake({
    backend_room_messages: () => [msg('$recent', 'found in recent')],
  });
  const found = await api.loadNativeSavedMessage(session, '!r:hs', '$recent');
  assert.equal(found.status, 'found');
  assert.equal(found.message.body, 'found in recent');
  assert.deepEqual(session.calls.map((c) => c.cmd), ['backend_room_event', 'backend_room_messages']);

  const older = await api.loadNativeSavedMessage(session, '!r:hs', '$older');
  assert.deepEqual(older, { status: 'unavailable' });
});

test('nativeSavedMessagePreview formats text, media, stickers and undecryptable events', () => {
  assert.equal(api.nativeSavedMessagePreview(msg('$1', 'Hello world')), 'Hello world');
  assert.equal(
    api.nativeSavedMessagePreview(msg('$2', null, { utd: true, msgtype: null })),
    'Encrypted message'
  );
  assert.equal(
    api.nativeSavedMessagePreview(msg('$3', 'cat', { eventType: 'm.sticker', msgtype: null })),
    'Sticker'
  );
  assert.equal(
    api.nativeSavedMessagePreview(
      msg('$4', 'pic.png', { msgtype: 'm.image', media: { filename: 'sunset.png' } })
    ),
    'Photo: sunset.png'
  );
  assert.equal(
    api.nativeSavedMessagePreview(
      msg('$5', 'voice.ogg', {
        msgtype: 'm.audio',
        media: { 'org.matrix.msc3245.voice': {} },
      })
    ),
    'Voice message'
  );
});
