/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// What the chat shows on the native session (src/client/nativeTimelineView.ts): edits, reactions,
// redactions, replies, media and grouping folded from the flat event list of the sidecar.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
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
  vm.runInNewContext(
    compiled,
    { exports, require: (id) => load(path.basename(id), cache), URL, Math, Date, Map, Set },
    { filename }
  );
  return exports;
};
const { buildTimelineItems, stripReplyFallback, stripReplyFallbackHtml, receiptTarget } =
  load('nativeTimelineView');

// Objects from the vm realm have other prototypes; compare their JSON shape.
const plain = (value) => JSON.parse(JSON.stringify(value));
const ME = '@me:hs';
const msg = (id, ts, extra = {}) => ({
  eventId: id,
  sender: '@a:hs',
  eventType: 'm.room.message',
  msgtype: 'm.text',
  body: id,
  timestampMs: ts,
  utd: false,
  ...extra,
});
const build = (messages, extra = {}) => buildTimelineItems(messages, { userId: ME, ...extra });
const ids = (items) => plain(items.map((i) => i.eventId));

test('plain messages keep their kind, text and sender', () => {
  const [text, notice, emote] = build([
    msg('$1', 1, { body: 'hi', formattedBody: '<b>hi</b>' }),
    msg('$2', 2, { msgtype: 'm.notice' }),
    msg('$3', 3, { msgtype: 'm.emote' }),
  ]);
  assert.equal(text.kind, 'text');
  assert.equal(text.body, 'hi');
  assert.equal(text.formattedBody, '<b>hi</b>');
  assert.equal(notice.kind, 'notice');
  assert.equal(emote.kind, 'emote');
  assert.equal(text.mine, false);
});

test('the latest edit of the same sender replaces the text and marks the message edited', () => {
  const items = build([
    msg('$1', 1, { body: 'first' }),
    msg('$e1', 2, { body: '* second', newContent: { body: 'second' }, relation: { relType: 'm.replace', eventId: '$1' } }),
    msg('$e2', 3, {
      body: '* fallback text',
      formattedBody: '* <i>fallback HTML</i>',
      newContent: { body: '* third', format: 'org.matrix.custom.html', formatted_body: '<i>third</i>' },
      relation: { relType: 'm.replace', eventId: '$1' },
    }),
  ]);
  assert.deepEqual(ids(items), ['$1'], 'edit events are not items');
  assert.equal(items[0].body, '* third');
  assert.equal(items[0].formattedBody, '<i>third</i>');
  assert.equal(items[0].edited, true);
});

test('an edit by someone else, a redacted edit or an edit of nothing changes nothing', () => {
  const items = build([
    msg('$1', 1, { body: 'mine' }),
    msg('$bad', 2, {
      sender: '@evil:hs',
      body: '* hijacked',
      newContent: { body: 'hijacked' },
      relation: { relType: 'm.replace', eventId: '$1' },
    }),
    msg('$gone', 3, {
      body: '* removed',
      newContent: { body: 'removed' },
      redacted: true,
      relation: { relType: 'm.replace', eventId: '$1' },
    }),
    msg('$invalid', 4, { body: '* no content', relation: { relType: 'm.replace', eventId: '$1' } }),
    msg('$orphan', 5, { body: '* nothing', relation: { relType: 'm.replace', eventId: '$zzz' } }),
  ]);
  assert.deepEqual(ids(items), ['$1']);
  assert.equal(items[0].body, 'mine');
  assert.equal(items[0].edited, false);
});

test('reactions are counted per key, deduplicated, and a redacted one is gone', () => {
  const reaction = (id, sender, key, extra = {}) =>
    msg(id, 5, {
      sender,
      eventType: 'm.reaction',
      msgtype: null,
      body: null,
      relation: { relType: 'm.annotation', eventId: '$1', key },
      ...extra,
    });
  const [item] = build([
    msg('$1', 1),
    reaction('$r1', '@a:hs', '👍'),
    reaction('$r2', '@b:hs', '👍'),
    reaction('$r3', '@a:hs', '👍'),
    reaction('$r4', ME, '🎉'),
    reaction('$r5', '@b:hs', '😂', { redacted: true }),
  ]);
  assert.deepEqual(
    plain(item.reactions.map((r) => [r.key, r.count, r.mine])),
    [
      ['👍', 2, false],
      ['🎉', 1, true],
    ]
  );
  assert.equal(item.reactions[1].mineEventId, '$r4');
  assert.equal(item.reactions[0].mineEventId, undefined);
});

test('a redacted message shows as deleted without its text', () => {
  const [item] = build([msg('$1', 1, { body: 'secret', formattedBody: '<b>x</b>', redacted: true })]);
  assert.equal(item.kind, 'redacted');
  assert.equal(item.body, '');
  assert.equal(item.formattedBody, undefined);
});

test('redactions hide older originals and reply previews and remove their reactions', () => {
  const reaction = msg('$react', 2, {
    eventType: 'm.reaction',
    relation: { relType: 'm.annotation', eventId: '$1', key: '👍' },
  });
  const reply = msg('$reply', 3, { relation: { inReplyTo: '$1' } });
  const redact = (eventId, redacts) => msg(eventId, 20, { eventType: 'm.room.redaction', redacts });
  assert.equal(build([msg('$1', 1), reaction, redact('$r1', '$react')])[0].reactions.length, 0);
  const [original, answer] = build([msg('$1', 1, { body: 'old plaintext' }), reply, redact('$r2', '$1')]);
  assert.equal(original.kind, 'redacted');
  assert.equal(original.body, '');
  assert.equal(answer.replyTo.kind, 'redacted');
  assert.equal(answer.replyTo.body, undefined);
});

test('an undecryptable message becomes the placeholder kind', () => {
  const [item] = build([msg('$1', 1, { utd: true, body: null, msgtype: null })]);
  assert.equal(item.kind, 'undecryptable');
});

test('state events, redaction events and unknown event types are left out', () => {
  const items = build([
    msg('$s', 1, { eventType: 'm.room.member', stateKey: '@a:hs', msgtype: null }),
    msg('$d', 2, { eventType: 'm.room.redaction', msgtype: null }),
    msg('$c', 3, { eventType: 'm.call.invite', msgtype: null }),
    msg('$u', 4, { msgtype: 'm.location' }),
    msg('$t', 5),
  ]);
  assert.deepEqual(ids(items), ['$u', '$t']);
  assert.equal(items[0].kind, 'unsupported');
});

test('a reply carries its target and loses the fallback quote', () => {
  const items = build([
    msg('$1', 1, { sender: '@b:hs', body: 'original' }),
    msg('$2', 2, {
      body: '> <@b:hs> original\n\nanswer',
      formattedBody: '<mx-reply><blockquote>original</blockquote></mx-reply>answer',
      relation: { relType: null, eventId: null, key: null, inReplyTo: '$1' },
    }),
    msg('$3', 3, { relation: { relType: null, eventId: null, key: null, inReplyTo: '$gone' } }),
  ]);
  assert.equal(items[1].body, 'answer');
  assert.equal(items[1].formattedBody, 'answer');
  assert.deepEqual(plain(items[1].replyTo), { eventId: '$1', sender: '@b:hs', kind: 'text', body: 'original' });
  assert.deepEqual(plain(items[2].replyTo), { eventId: '$gone' }, 'a target that is not loaded stays an id');
});

test('a reply preview follows the edit of the answered message', () => {
  const items = build([
    msg('$1', 1, { sender: '@b:hs', body: 'old' }),
    msg('$e', 2, { sender: '@b:hs', body: '* fallback', newContent: { body: 'new' }, relation: { relType: 'm.replace', eventId: '$1' } }),
    msg('$2', 3, { relation: { relType: null, eventId: null, key: null, inReplyTo: '$1' } }),
  ]);
  assert.equal(items[1].replyTo.body, 'new');
});

test('attachments carry their source for the media download', () => {
  const [image, file, encrypted, broken] = build([
    msg('$i', 1, {
      msgtype: 'm.image',
      body: 'cat.png',
      media: { url: 'mxc://hs/abc', info: { mimetype: 'image/png', size: 10, w: 40, h: 20 } },
    }),
    msg('$f', 2, {
      msgtype: 'm.file',
      body: 'doc.pdf',
      media: { url: 'mxc://hs/def', filename: 'real.pdf', info: { mimetype: 'application/pdf' } },
    }),
    msg('$e', 3, {
      eventType: 'm.sticker',
      msgtype: null,
      body: 'wave',
      media: { file: { url: 'mxc://hs/ghi', key: {} }, info: { mimetype: 'image/webp' } },
    }),
    msg('$b', 4, { msgtype: 'm.image', media: { url: 'https://example.org/x.png' } }),
  ]);
  assert.equal(image.kind, 'image');
  assert.deepEqual(plain(image.media), {
    source: { url: 'mxc://hs/abc' },
    mimetype: 'image/png',
    filename: 'cat.png',
    size: 10,
    width: 40,
    height: 20,
  });
  assert.equal(file.media.filename, 'real.pdf');
  assert.equal(encrypted.kind, 'image');
  assert.deepEqual(plain(encrypted.media.source), { file: { url: 'mxc://hs/ghi', key: {} } });
  assert.equal(broken.media, undefined, 'only mxc urls are downloaded');
});

test('messages of one sender within five minutes collapse; a reply or a new sender does not', () => {
  const items = build([
    msg('$1', 1000),
    msg('$2', 2000),
    msg('$3', 2000 + 6 * 60 * 1000),
    msg('$4', 2000 + 6 * 60 * 1000 + 1, { sender: '@b:hs' }),
    msg('$5', 2000 + 6 * 60 * 1000 + 2, {
      sender: '@b:hs',
      relation: { relType: null, eventId: null, key: null, inReplyTo: '$1' },
    }),
  ]);
  assert.deepEqual(
    plain(items.map((i) => i.collapse)),
    [false, true, false, false, false]
  );
});

test('unconfirmed sends are ours and carry their status and error', () => {
  const items = build(
    [msg('$1', 1), { ...msg('local:t1', null), sender: '', txnId: 't1' }],
    { pending: { t1: { txnId: 't1', roomId: '!r', body: 'x', status: 'failed', error: 'offline' } } }
  );
  assert.equal(items[1].mine, true);
  assert.equal(items[1].sender, ME);
  assert.equal(items[1].status, 'failed');
  assert.equal(items[1].error, 'offline');
});

test('fallback stripping cuts only the leading quote', () => {
  assert.equal(stripReplyFallback('> <@a:hs> hi\n> more\n\nreply'), 'reply');
  assert.equal(stripReplyFallback('plain > text'), 'plain > text');
  assert.equal(stripReplyFallbackHtml('<mx-reply>q</mx-reply>text'), 'text');
});

test('the receipt goes to the newest confirmed event', () => {
  assert.equal(receiptTarget([msg('$1', 1), msg('$2', 2), msg('local:x', null)]), '$2');
  assert.equal(receiptTarget([msg('local:x', null)]), undefined);
  assert.equal(receiptTarget([]), undefined);
});

// --- threads --------------------------------------------------------------------------------------

const reply = (id, ts, root, extra = {}) =>
  msg(id, ts, {
    sender: '@b:hs',
    relation: {
      relType: 'm.thread',
      eventId: root,
      key: null,
      inReplyTo: '$prev',
      isFallingBack: true,
    },
    ...extra,
  });

test('the main timeline leaves thread replies out and the root carries the reply count', () => {
  const messages = [
    msg('$root', 1, { thread: { count: 5, participated: false, latestSender: '@c:hs', latestTs: 90 } }),
    msg('$other', 2),
    reply('$r1', 10, '$root'),
    reply('$r2', 20, '$root'),
  ];
  const main = build(messages, { scope: 'main' });
  assert.deepEqual(ids(main), ['$root', '$other']);
  assert.deepEqual(plain(main[0].threadSummary), {
    count: 5,
    participated: false,
    latestSender: '@c:hs',
    latestTs: 90,
  });
  assert.equal(main[1].threadSummary, undefined);
  // The default keeps every message, as before.
  assert.deepEqual(ids(build(messages)), ['$root', '$other', '$r1', '$r2']);
});

test('without the server count the loaded replies make the summary, and ours mark participation', () => {
  const items = build(
    [
      msg('$root', 1),
      reply('$r1', 10, '$root'),
      reply('$r2', 20, '$root', { sender: ME }),
    ],
    { scope: 'main' }
  );
  assert.deepEqual(plain(items[0].threadSummary), {
    count: 2,
    participated: true,
    latestSender: ME,
    latestTs: 20,
  });
});

test('a loaded reply newer than the bundled summary updates it; a deleted one does not count', () => {
  const [root] = build(
    [
      msg('$root', 1, { thread: { count: 1, participated: false, latestSender: '@b:hs', latestTs: 10 } }),
      reply('$r1', 10, '$root'),
      reply('$r2', 30, '$root', { sender: '@d:hs' }),
      reply('$r3', 40, '$root', { redacted: true, relation: undefined }),
    ],
    { scope: 'main' }
  );
  assert.equal(root.threadSummary.count, 2);
  assert.equal(root.threadSummary.latestSender, '@d:hs');
  assert.equal(root.threadSummary.latestTs, 30);
});

test('a thread scope holds the root and its replies, with their edits and reactions folded in', () => {
  const items = build(
    [
      msg('$root', 1, { body: 'start' }),
      msg('$other', 2),
      reply('$r1', 10, '$root', { body: 'one' }),
      reply('$r9', 11, '$elsewhere'),
      msg('$e', 12, {
        sender: '@b:hs',
        body: '* one!',
        newContent: { body: 'one!' },
        relation: { relType: 'm.replace', eventId: '$r1' },
      }),
      msg('$rx', 13, {
        eventType: 'm.reaction',
        msgtype: null,
        body: null,
        relation: { relType: 'm.annotation', eventId: '$r1', key: '👍' },
      }),
    ],
    { scope: { threadRootId: '$root' } }
  );
  assert.deepEqual(ids(items), ['$root', '$r1']);
  assert.equal(items[1].body, 'one!');
  assert.equal(items[1].edited, true);
  assert.equal(items[1].reactions[0].key, '👍');
  assert.equal(items[1].threadRootId, '$root');
});

test('in a thread the fallback reply relation is no reply; a chosen message is', () => {
  const items = build(
    [
      msg('$root', 1),
      reply('$r1', 10, '$root'),
      reply('$r2', 20, '$root', {
        relation: { relType: 'm.thread', eventId: '$root', key: null, inReplyTo: '$r1', isFallingBack: false },
      }),
    ],
    { scope: { threadRootId: '$root' } }
  );
  assert.equal(items[1].replyTo, undefined);
  assert.equal(items[2].replyTo.eventId, '$r1');
  assert.equal(items[2].replyTo.body, '$r1');
});

test('an unconfirmed thread reply belongs to its thread and not to the main timeline', () => {
  const echo = reply('local:t1', null, '$root', { sender: '', txnId: 't1' });
  const pending = { t1: { txnId: 't1', roomId: '!r', body: 'x', status: 'sending' } };
  const main = build([msg('$root', 1), echo], { scope: 'main', pending });
  assert.deepEqual(ids(main), ['$root']);
  const inThread = build([msg('$root', 1), echo], { scope: { threadRootId: '$root' }, pending });
  assert.deepEqual(ids(inThread), ['$root', 'local:t1']);
  assert.equal(inThread[1].status, 'sending');
});
