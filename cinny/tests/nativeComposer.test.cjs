/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The composer's side effects on the native session (src/client/nativeComposer.ts): message
// content, typing notifications with a fake clock, and read receipts without repeats.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/client/nativeComposer.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod, require, Promise }, { filename });
const {
  NativeReceiptSender,
  NativeTypingNotifier,
  TYPING_TIMEOUT_MS,
  buildEditText,
  buildTextContent,
} = mod;

const plain = (value) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('plain text becomes an m.text message without HTML', () => {
  assert.deepEqual(plain(buildTextContent({ body: '  hello  ' })), { msgtype: 'm.text', body: 'hello' });
});

test('HTML that says more than the text is sent as custom HTML', () => {
  assert.deepEqual(plain(buildTextContent({ body: '**hi**', formattedBody: '<strong>hi</strong>' })), {
    msgtype: 'm.text',
    body: '**hi**',
    format: 'org.matrix.custom.html',
    formatted_body: '<strong>hi</strong>',
  });
  assert.equal(buildTextContent({ body: 'same', formattedBody: 'same' }).formatted_body, undefined);
});

test('an empty message is not sent', () => {
  assert.equal(buildTextContent({ body: '   ' }), undefined);
  assert.equal(buildTextContent({ body: '/me ' }), undefined);
});

test('/me, /notice and the faces pick the type or add the face', () => {
  assert.deepEqual(plain(buildTextContent({ body: '/me waves' })), { msgtype: 'm.emote', body: 'waves' });
  assert.deepEqual(plain(buildTextContent({ body: '/notice heads up' })), {
    msgtype: 'm.notice',
    body: 'heads up',
  });
  assert.equal(buildTextContent({ body: '/shrug whatever' }).body, '¯\\_(ツ)_/¯ whatever');
  assert.equal(buildTextContent({ body: '/shrug' }).body, '¯\\_(ツ)_/¯');
  assert.equal(buildTextContent({ body: '/unknown thing' }).body, '/unknown thing');
  const html = buildTextContent({ body: '/me *waves*', formattedBody: '/me <em>waves</em>' });
  assert.equal(html.msgtype, 'm.emote');
  assert.equal(html.formatted_body, '<em>waves</em>');
});

test('an edit keeps the message type and drops commands', () => {
  assert.deepEqual(plain(buildEditText({ msgtype: 'm.emote' }, { body: 'new' })), {
    msgtype: 'm.emote',
    body: 'new',
  });
  assert.equal(buildEditText({ msgtype: 'm.image' }, { body: 'x' }).msgtype, 'm.text');
  assert.equal(buildEditText({ msgtype: 'm.text' }, { body: ' ' }), undefined);
  assert.equal(buildEditText({ msgtype: 'm.text' }, { body: '/me hi' }).body, '/me hi');
});

const fakeClock = () => {
  let now = 1000;
  const timers = new Map();
  let next = 1;
  return {
    advance(ms) {
      now += ms;
      [...timers.entries()]
        .filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at)
        .forEach(([id, t]) => {
          timers.delete(id);
          t.run();
        });
    },
    timers: {
      now: () => now,
      setTimeout: (run, ms) => {
        const id = next;
        next += 1;
        timers.set(id, { at: now + ms, run });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    },
  };
};

test('typing goes out once, again after the timeout, and stops when the text is gone', async () => {
  const clock = fakeClock();
  const calls = [];
  const notifier = new NativeTypingNotifier(
    async (roomId, typing, timeoutMs) => calls.push([roomId, typing, timeoutMs]),
    () => assert.fail('no error expected'),
    clock.timers
  );
  notifier.input('!r', true);
  notifier.input('!r', true);
  notifier.input('!r', true);
  assert.deepEqual(plain(calls), [['!r', true, TYPING_TIMEOUT_MS]]);
  clock.advance(TYPING_TIMEOUT_MS - 1000);
  notifier.input('!r', true);
  assert.equal(calls.length, 1, 'still inside the timeout');
  clock.advance(1001);
  notifier.input('!r', true);
  assert.equal(calls.length, 2, 'refreshed after the timeout');
  notifier.input('!r', false);
  assert.deepEqual(plain(calls.at(-1)), ['!r', false, TYPING_TIMEOUT_MS]);
  notifier.input('!r', false);
  assert.equal(calls.length, 3, 'nothing to stop twice');
});

test('typing stops by itself after a pause and when the room changes', async () => {
  const clock = fakeClock();
  const calls = [];
  const notifier = new NativeTypingNotifier(
    async (roomId, typing) => calls.push([roomId, typing]),
    () => undefined,
    clock.timers
  );
  notifier.input('!a', true);
  clock.advance(TYPING_TIMEOUT_MS + 1);
  assert.deepEqual(plain(calls), [['!a', true], ['!a', false]]);
  notifier.input('!a', true);
  notifier.input('!b', true);
  assert.deepEqual(plain(calls.slice(2)), [['!a', true], ['!a', false], ['!b', true]]);
});

test('a typing failure is reported once per streak', async () => {
  const clock = fakeClock();
  const errors = [];
  let fail = true;
  const notifier = new NativeTypingNotifier(
    async () => {
      if (fail) throw new Error('forbidden');
    },
    (err) => errors.push(err.message),
    clock.timers
  );
  notifier.input('!r', true);
  await tick();
  clock.advance(TYPING_TIMEOUT_MS + 1);
  notifier.input('!r', true);
  await tick();
  assert.deepEqual(plain(errors), ['forbidden']);
  fail = false;
  clock.advance(TYPING_TIMEOUT_MS + 1);
  notifier.input('!r', true);
  await tick();
  fail = true;
  clock.advance(TYPING_TIMEOUT_MS + 1);
  notifier.input('!r', true);
  await tick();
  assert.equal(errors.length, 2, 'a new streak reports again');
});

test('a read receipt goes out once per event and room, never for an unconfirmed one', async () => {
  const sent = [];
  const sender = new NativeReceiptSender(
    async (roomId, eventId, type) => sent.push([roomId, eventId, type]),
    () => assert.fail('no error expected')
  );
  sender.markRead('!r', '$1', false);
  sender.markRead('!r', '$1', false);
  await tick();
  sender.markRead('!r', '$1', false);
  sender.markRead('!r', 'local:abc', false);
  sender.markRead('!r', undefined, false);
  sender.markRead('!r', '$2', true);
  sender.markRead('!other', '$1', false);
  await tick();
  assert.deepEqual(plain(sent), [
    ['!r', '$1', 'm.read'],
    ['!r', '$2', 'm.read.private'],
    ['!other', '$1', 'm.read'],
  ]);
});

test('a failed receipt is reported and tried again for the next call', async () => {
  const errors = [];
  let fail = true;
  let sends = 0;
  const sender = new NativeReceiptSender(
    async () => {
      sends += 1;
      if (fail) throw new Error('network error');
    },
    (err) => errors.push(err.message)
  );
  sender.markRead('!r', '$1', false);
  await tick();
  assert.deepEqual(plain(errors), ['network error']);
  fail = false;
  sender.markRead('!r', '$1', false);
  await tick();
  sender.markRead('!r', '$1', false);
  await tick();
  assert.equal(sends, 2);
});

test('mentions go into m.mentions, and nothing is added for nobody', () => {
  const mentioned = plain(
    buildTextContent({ body: 'hi @b', mentions: { user_ids: ['@b:hs'] } })
  );
  assert.deepEqual(mentioned['m.mentions'], { user_ids: ['@b:hs'] });
  assert.deepEqual(plain(buildTextContent({ body: 'all', mentions: { room: true } }))['m.mentions'], {
    room: true,
  });
  assert.equal(buildTextContent({ body: 'hi', mentions: {} })['m.mentions'], undefined);
  assert.equal(buildTextContent({ body: 'hi', mentions: { user_ids: [] } })['m.mentions'], undefined);
  assert.equal(buildTextContent({ body: 'hi' })['m.mentions'], undefined);
});
