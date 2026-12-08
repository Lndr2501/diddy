/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Reply, edit and reaction payloads for the native session (issue #309,
// src/client/nativeRelations.ts): the shapes match what the composer, the message editor and
// getReactionContent send through matrix-js-sdk, and bad input is rejected before any command.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/client/nativeRelations.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod, require, Promise }, { filename });
const {
  RelationInputError,
  buildReplyContent,
  replyRelation,
  buildEditContent,
  buildReactionContent,
  sendReply,
  sendEdit,
  sendReaction,
} = mod;

// Objects from the vm realm have other prototypes; compare their JSON shape.
const plain = (value) => JSON.parse(JSON.stringify(value));
const fakeSession = () => {
  const calls = [];
  return {
    calls,
    call: async (cmd, args) => {
      calls.push({ cmd, args: plain(args) });
      return '$sent:x';
    },
  };
};
const rejectsInput = (fn, field) =>
  assert.throws(fn, (err) => err.name === 'RelationInputError' && err.field === field);

test('reply carries m.in_reply_to and keeps the rich text', () => {
  const content = {
    msgtype: 'm.text',
    body: 'hi',
    format: 'org.matrix.custom.html',
    formatted_body: '<b>hi</b>',
    'm.mentions': { user_ids: ['@a:x'] },
  };
  assert.deepEqual(plain(buildReplyContent(content, { eventId: '$e:x' })), {
    ...content,
    'm.relates_to': { 'm.in_reply_to': { event_id: '$e:x' } },
  });
  assert.equal(content['m.relates_to'], undefined, 'input is not mutated');
});

test('reply in a thread relates to the root, not as a fallback', () => {
  const built = plain(
    buildReplyContent(
      { msgtype: 'm.text', body: 'hi' },
      { eventId: '$e:x', threadRootId: '$root:x' }
    )
  );
  assert.deepEqual(built['m.relates_to'], {
    'm.in_reply_to': { event_id: '$e:x' },
    event_id: '$root:x',
    rel_type: 'm.thread',
    is_falling_back: false,
  });
});

test('edit has m.replace, m.new_content and the "* " fallback body', () => {
  const newContent = {
    msgtype: 'm.text',
    body: 'fixed',
    format: 'org.matrix.custom.html',
    formatted_body: '<i>fixed</i>',
    'm.mentions': {},
  };
  const built = plain(buildEditContent('$orig:x', newContent));
  assert.equal(built.body, '* fixed');
  assert.deepEqual(built['m.new_content'], newContent);
  assert.equal(built['m.new_content'].body, 'fixed', 'new content keeps the plain body');
  assert.deepEqual(built['m.relates_to'], { event_id: '$orig:x', rel_type: 'm.replace' });
  assert.equal(built.msgtype, 'm.text');
});

test('reaction is an m.annotation with the key and optional shortcode', () => {
  assert.deepEqual(plain(buildReactionContent('$e:x', '👍')), {
    'm.relates_to': { event_id: '$e:x', key: '👍', rel_type: 'm.annotation' },
  });
  assert.deepEqual(plain(buildReactionContent('$e:x', ':party:', 'party')), {
    'm.relates_to': { event_id: '$e:x', key: ':party:', rel_type: 'm.annotation' },
    shortcode: 'party',
  });
});

test('empty ids, keys and bodies are rejected', () => {
  const ok = { msgtype: 'm.text', body: 'hi' };
  rejectsInput(() => buildReplyContent(ok, { eventId: '' }), 'replyToEventId');
  rejectsInput(() => buildReplyContent(ok, { eventId: '  ' }), 'replyToEventId');
  rejectsInput(() => buildReplyContent(ok, { eventId: '$e:x', threadRootId: '' }), 'threadRootId');
  rejectsInput(
    () => buildReplyContent({ msgtype: 'm.text', body: ' ' }, { eventId: '$e:x' }),
    'body'
  );
  rejectsInput(() => buildReplyContent({ body: 'hi' }, { eventId: '$e:x' }), 'msgtype');
  rejectsInput(() => buildReplyContent(null, { eventId: '$e:x' }), 'content');
  rejectsInput(() => buildEditContent('', ok), 'eventId');
  rejectsInput(() => buildEditContent('$e:x', { msgtype: 'm.text', body: '' }), 'body');
  rejectsInput(() => buildReactionContent('', '👍'), 'eventId');
  rejectsInput(() => buildReactionContent('$e:x', ''), 'key');
  rejectsInput(() => buildReactionContent('$e:x', '   '), 'key');
  rejectsInput(() => buildReactionContent('$e:x', undefined), 'key');
});

test('validation errors never contain the message body', () => {
  const secret = 'the-secret-body';
  assert.throws(
    () => buildReplyContent({ msgtype: 'm.text', body: secret }, { eventId: '' }),
    (err) => !err.message.includes(secret)
  );
});

test('senders go through backend_send_event with the right event type', async () => {
  const session = fakeSession();
  const id = await sendReply(
    session,
    '!r:x',
    { msgtype: 'm.text', body: 'hi' },
    { eventId: '$e:x' },
    'txn1'
  );
  assert.equal(id, '$sent:x');
  await sendEdit(session, '!r:x', '$e:x', { msgtype: 'm.text', body: 'hi2' });
  await sendReaction(session, '!r:x', '$e:x', '🎉');
  assert.deepEqual(
    session.calls.map((c) => [c.cmd, c.args.roomId, c.args.eventType]),
    [
      ['backend_send_event', '!r:x', 'm.room.message'],
      ['backend_send_event', '!r:x', 'm.room.message'],
      ['backend_send_event', '!r:x', 'm.reaction'],
    ]
  );
  assert.equal(session.calls[0].args.txnId, 'txn1');
  assert.equal(session.calls[1].args.content['m.relates_to'].rel_type, 'm.replace');
  assert.equal(session.calls[2].args.content['m.relates_to'].key, '🎉');
});

test('senders reject bad input without calling the sidecar', async () => {
  const session = fakeSession();
  const rejectsField = (promise, field) =>
    assert.rejects(promise, (err) => err.name === 'RelationInputError' && err.field === field);
  await rejectsField(sendReaction(session, '', '$e:x', '👍'), 'roomId');
  await rejectsField(sendReaction(session, '!r:x', '$e:x', ''), 'key');
  await rejectsField(sendEdit(session, '!r:x', '', { msgtype: 'm.text', body: 'x' }), 'eventId');
  await rejectsField(
    sendReply(session, '!r:x', { msgtype: 'm.text', body: 'x' }, { eventId: '' }),
    'replyToEventId'
  );
  assert.equal(session.calls.length, 0);
});

test('a plain thread message answers the newest message of the thread as a fallback', () => {
  const built = plain(
    buildReplyContent(
      { msgtype: 'm.text', body: 'hi' },
      { eventId: '$last:x', threadRootId: '$root:x', fallback: true }
    )
  );
  assert.deepEqual(built['m.relates_to'], {
    'm.in_reply_to': { event_id: '$last:x' },
    event_id: '$root:x',
    rel_type: 'm.thread',
    is_falling_back: true,
  });
});

test('the reply relation alone can be built for events without a msgtype (stickers)', () => {
  assert.deepEqual(plain(replyRelation({ eventId: '$e:x' })), {
    'm.in_reply_to': { event_id: '$e:x' },
  });
  assert.equal(plain(replyRelation({ eventId: '$e:x', threadRootId: '$r:x' })).is_falling_back, false);
});
