/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Files sent from the native composer (src/client/nativeAttachments.ts): the message content has
// the shape the JS composer sends, and the queue uploads one file at a time with progress, can
// cancel, keeps a failed file for a retry, drops a failed preview and sends the reply with the
// first file only.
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
    {
      exports,
      require: (id) => load(path.basename(id), cache),
      URL,
      Blob,
      Uint8Array,
      AbortController,
      atob,
      btoa,
      String,
      Number,
      Math,
      Error,
      Object,
      Promise,
    },
    { filename }
  );
  return exports;
};
const {
  attachmentMsgtype,
  buildAttachmentContent,
  NativeAttachmentSender,
  ATTACHMENT_BLUR_HASH_KEY,
  roomNeedsEncryption,
} = load('nativeAttachments');

const plain = (value) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const file = (name, type, size = 10) => {
  const blob = new Blob([new Uint8Array(size)], { type });
  blob.name = name;
  return blob;
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test('the message type follows the MIME type and unknown types are files', () => {
  assert.equal(attachmentMsgtype('image/png'), 'm.image');
  assert.equal(attachmentMsgtype('IMAGE/JPEG'), 'm.image');
  assert.equal(attachmentMsgtype('video/mp4'), 'm.video');
  assert.equal(attachmentMsgtype('audio/ogg'), 'm.audio');
  assert.equal(attachmentMsgtype('application/pdf'), 'm.file');
  assert.equal(attachmentMsgtype(''), 'm.file');
});

test('a plain room: a file has url, name, size and type like the JS composer sends', () => {
  const content = buildAttachmentContent(
    { name: 'a.pdf', size: 12, type: 'application/pdf' },
    { url: 'mxc://hs/abc' },
    {}
  );
  assert.deepEqual(plain(content), {
    msgtype: 'm.file',
    body: 'a.pdf',
    filename: 'a.pdf',
    info: { mimetype: 'application/pdf', size: 12 },
    url: 'mxc://hs/abc',
  });
});

test('an encrypted room: the content carries the encrypted file object and no url', () => {
  const encrypted = { url: 'mxc://hs/enc', key: { k: 'x' }, iv: 'i', hashes: { sha256: 'h' }, v: 'v2' };
  const content = buildAttachmentContent(
    { name: 'v.ogg', size: 3, type: 'audio/ogg' },
    { file: encrypted },
    {}
  );
  assert.equal(content.msgtype, 'm.audio');
  assert.deepEqual(plain(content.file), encrypted);
  assert.equal(content.url, undefined);
});

test('a picture carries size, blurhash and an uploaded preview with its own info', () => {
  const content = buildAttachmentContent(
    { name: 'p.png', size: 5000, type: 'image/png' },
    { url: 'mxc://hs/full' },
    { info: { w: 2000, h: 1000, [ATTACHMENT_BLUR_HASH_KEY]: 'LKO2' } },
    { source: { url: 'mxc://hs/thumb' }, type: 'image/jpeg', size: 300, width: 800, height: 400 }
  );
  assert.equal(content.msgtype, 'm.image');
  assert.equal(content['page.codeberg.everypizza.msc4193.spoiler'], false);
  assert.deepEqual(plain(content.info), {
    w: 2000,
    h: 1000,
    'xyz.amorgan.blurhash': 'LKO2',
    mimetype: 'image/png',
    size: 5000,
    thumbnail_url: 'mxc://hs/thumb',
    thumbnail_info: { mimetype: 'image/jpeg', size: 300, w: 800, h: 400 },
  });
});

test('an encrypted preview is a thumbnail_file', () => {
  const content = buildAttachmentContent(
    { name: 'p.png', size: 5, type: 'image/png' },
    { file: { url: 'mxc://hs/a' } },
    {},
    { source: { file: { url: 'mxc://hs/t' } }, type: 'image/jpeg', size: 1, width: 1, height: 1 }
  );
  assert.deepEqual(plain(content.info.thumbnail_file), { url: 'mxc://hs/t' });
  assert.equal(content.info.thumbnail_url, undefined);
});

test('a file without a type goes as octet-stream', () => {
  const content = buildAttachmentContent({ name: 'x', size: 1, type: '' }, { url: 'mxc://hs/x' }, {});
  assert.equal(content.info.mimetype, 'application/octet-stream');
});

/** A sender with a controllable upload. */
const harness = (overrides = {}) => {
  const uploads = [];
  const sent = [];
  const sender = new NativeAttachmentSender({
    upload: (blob, options) => {
      const entry = { blob, options, ...deferred() };
      uploads.push(entry);
      return entry.promise;
    },
    send: async (roomId, content, reply) => {
      sent.push({ roomId, content, reply });
      return '$sent';
    },
    ...overrides,
  });
  return { sender, uploads, sent };
};

test('files upload one after the other, with progress, and go out in order', async () => {
  const { sender, uploads, sent } = harness();
  sender.add('!r', [file('a.txt', 'text/plain', 100), file('b.txt', 'text/plain', 50)], {
    encrypt: true,
    reply: { eventId: '$q' },
  });
  await tick();
  assert.equal(uploads.length, 1, 'the second waits');
  assert.equal(uploads[0].options.encrypt, true);
  assert.deepEqual(plain(sender.getJobs().map((j) => j.status)), ['uploading', 'waiting']);

  uploads[0].options.onProgress(40, 100);
  assert.equal(sender.getJobs()[0].progress, 0.4);
  uploads[0].resolve({ file: { url: 'mxc://hs/a' } });
  await tick();
  assert.equal(uploads.length, 2);
  assert.deepEqual(plain(sender.getJobs().map((j) => j.name)), ['b.txt']);
  uploads[1].resolve({ file: { url: 'mxc://hs/b' } });
  await tick();

  assert.equal(sender.getJobs().length, 0);
  assert.deepEqual(plain(sent.map((s) => s.content.body)), ['a.txt', 'b.txt']);
  assert.deepEqual(plain(sent[0].reply), { eventId: '$q' }, 'the reply goes with the first file');
  assert.equal(sent[1].reply, undefined);
  assert.equal(sent[0].roomId, '!r');
});

test('cancelling stops a running upload and the queue moves on', async () => {
  const { sender, uploads, sent } = harness();
  const [first] = sender.add('!r', [file('a.txt', 'text/plain'), file('b.txt', 'text/plain')], {
    encrypt: false,
  });
  await tick();
  const aborted = uploads[0].options.signal;
  sender.cancel(first);
  assert.equal(aborted.aborted, true);
  uploads[0].reject(Object.assign(new Error('aborted'), { info: { code: 'aborted' } }));
  await tick();
  assert.deepEqual(plain(sender.getJobs().map((j) => j.name)), ['b.txt']);
  assert.equal(uploads.length, 2);
  uploads[1].resolve({ url: 'mxc://hs/b' });
  await tick();
  assert.deepEqual(plain(sent.map((s) => s.content.body)), ['b.txt'], 'the cancelled file never goes out');
});

test('a failed upload stays with its error until retried or dropped', async () => {
  const { sender, uploads, sent } = harness();
  const [id] = sender.add('!r', [file('a.txt', 'text/plain')], { encrypt: false });
  await tick();
  uploads[0].reject(new Error('the server returned an error: [413 / M_TOO_LARGE]'));
  await tick();
  const [job] = sender.getJobs();
  assert.equal(job.status, 'failed');
  assert.match(job.error, /M_TOO_LARGE/);
  assert.equal(sent.length, 0);

  sender.retry(id);
  await tick();
  assert.equal(uploads.length, 2);
  assert.equal(sender.getJobs()[0].status, 'uploading');
  uploads[1].resolve({ url: 'mxc://hs/a' });
  await tick();
  assert.equal(sent.length, 1);

  const [again] = sender.add('!r', [file('c.txt', 'text/plain')], { encrypt: false });
  await tick();
  uploads[2].reject(new Error('nope'));
  await tick();
  sender.cancel(again);
  assert.equal(sender.getJobs().length, 0);
});

test('a preview that fails to upload does not stop the picture', async () => {
  const { sender, uploads, sent } = harness({
    describe: async () => ({
      info: { w: 4000, h: 2000 },
      thumbnail: { blob: new Blob([new Uint8Array(5)], { type: 'image/jpeg' }), width: 800, height: 400 },
    }),
  });
  sender.add('!r', [file('p.png', 'image/png', 20)], { encrypt: false });
  await tick();
  uploads[0].reject(new Error('preview failed'));
  await tick();
  assert.equal(uploads.length, 2, 'the picture itself is uploaded next');
  uploads[1].resolve({ url: 'mxc://hs/full' });
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content.info.thumbnail_url, undefined);
  assert.equal(sent[0].content.info.w, 4000);
});

test('a preview goes up first and its numbers are in the content; progress covers both', async () => {
  const { sender, uploads, sent } = harness({
    describe: async () => ({
      info: { w: 4000, h: 2000 },
      thumbnail: { blob: new Blob([new Uint8Array(10)], { type: 'image/jpeg' }), width: 800, height: 400 },
    }),
  });
  sender.add('!r', [file('p.png', 'image/png', 90)], { encrypt: false });
  await tick();
  uploads[0].options.onProgress(10, 10);
  assert.equal(sender.getJobs()[0].progress, 0.1, '10 of 100 bytes in all');
  uploads[0].resolve({ url: 'mxc://hs/thumb' });
  await tick();
  uploads[1].options.onProgress(45, 90);
  assert.equal(sender.getJobs()[0].progress, 0.55);
  uploads[1].resolve({ url: 'mxc://hs/full' });
  await tick();
  assert.equal(sent[0].content.info.thumbnail_url, 'mxc://hs/thumb');
  assert.deepEqual(plain(sent[0].content.info.thumbnail_info), {
    mimetype: 'image/jpeg',
    size: 10,
    w: 800,
    h: 400,
  });
});

test('a file whose info cannot be read is still sent', async () => {
  const { sender, uploads, sent } = harness({
    describe: async () => {
      throw new Error('not an image');
    },
  });
  sender.add('!r', [file('p.png', 'image/png')], { encrypt: false });
  await tick();
  uploads[0].resolve({ url: 'mxc://hs/p' });
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content.msgtype, 'm.image');
});

test('jobs carry their room and scope, listeners hear every change and cancelAll empties the queue', async () => {
  const { sender, uploads } = harness();
  let heard = 0;
  const stop = sender.subscribe(() => {
    heard += 1;
  });
  sender.add('!r', [file('a.txt', 'text/plain')], { encrypt: false, scope: '$root' });
  await tick();
  assert.equal(sender.getJobs()[0].scope, '$root');
  assert.equal(sender.getJobs()[0].roomId, '!r');
  assert.ok(heard >= 2);
  const signal = uploads[0].options.signal;
  sender.cancelAll();
  assert.equal(signal.aborted, true);
  assert.equal(sender.getJobs().length, 0);
  stop();
  const before = heard;
  sender.add('!r', [file('b.txt', 'text/plain')], { encrypt: false });
  assert.equal(heard, before);
});

test('a send that fails after the upload is the timeline echo problem, not a lost file', async () => {
  const { sender, uploads } = harness({
    send: async () => {
      throw new Error('offline');
    },
  });
  sender.add('!r', [file('a.txt', 'text/plain')], { encrypt: false });
  await tick();
  uploads[0].resolve({ url: 'mxc://hs/a' });
  await tick();
  assert.equal(sender.getJobs().length, 0);
});

test('the encryption choice is asked when the file\'s turn comes, and a failure fails the file', async () => {
  let answer = Promise.resolve(true);
  const { sender, uploads } = harness();
  const [id] = sender.add('!r', [file('a.txt', 'text/plain')], { encrypt: () => answer });
  await tick();
  assert.equal(uploads[0].options.encrypt, true);
  uploads[0].resolve({ file: { url: 'mxc://hs/a' } });
  await tick();

  answer = Promise.reject(new Error('room state unavailable'));
  const [failing] = sender.add('!r', [file('b.txt', 'text/plain')], { encrypt: () => answer });
  await tick();
  assert.equal(uploads.length, 1, 'nothing is uploaded in the clear');
  assert.equal(sender.getJobs()[0].status, 'failed');
  assert.match(sender.getJobs()[0].error, /room state unavailable/);
  assert.ok(id < failing);
  answer = Promise.resolve(false);
  sender.retry(failing);
  await tick();
  assert.equal(uploads[1].options.encrypt, false);
});

test('a room is encrypted when the list says so or its encryption state exists', async () => {
  const calls = [];
  const session = {
    async call(cmd, args) {
      calls.push({ cmd, args });
      return args.roomId === '!enc:hs' ? [{ type: 'm.room.encryption' }] : [];
    },
  };
  assert.equal(await roomNeedsEncryption(session, '!any:hs', true), true);
  assert.equal(calls.length, 0, 'a known answer needs no request');
  assert.equal(await roomNeedsEncryption(session, '!enc:hs', false), true);
  assert.equal(await roomNeedsEncryption(session, '!enc:hs', undefined), true);
  assert.equal(await roomNeedsEncryption(session, '!plain:hs', false), false);
  assert.equal(calls[0].args.eventType, 'm.room.encryption');
  const failing = {
    call: async () => {
      throw new Error('offline');
    },
  };
  await assert.rejects(roomNeedsEncryption(failing, '!r:hs', undefined));
});
