/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Media over the native session (issue #298, src/client/nativeMedia.ts) against a fake sidecar:
// downloads and uploads in chunks with progress, transfers freed on abort and failure, a repeated
// chunk after a transient error, and HTTP failures mapped to the UI's codes.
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
      atob,
      btoa,
      String,
      Number,
      Math,
      Error,
    },
    { filename }
  );
  return exports;
};
const { downloadNativeMedia, uploadNativeMedia, mediaErrorOf } = load('nativeMedia');

const bytes = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7) % 256);

/** A sidecar with one stored file and an upload area; records every call. */
const fakeSidecar = (file, hooks = {}) => {
  const calls = [];
  const open = new Map();
  let next = 0;
  const uploads = new Map();
  return {
    calls,
    open,
    uploads,
    async call(cmd, args = {}) {
      calls.push({ cmd, args });
      if (hooks[cmd]) {
        const answer = await hooks[cmd](args);
        if (answer !== undefined) return answer;
      }
      switch (cmd) {
        case 'backend_media_download':
          next += 1;
          open.set(next, file);
          return { handle: next, size: file.length };
        case 'backend_media_read': {
          const data = open.get(args.handle);
          const end = Math.min(data.length, args.offset + args.length);
          return {
            data: Buffer.from(data.subarray(args.offset, end)).toString('base64'),
            eof: end === data.length,
          };
        }
        case 'backend_media_close':
          open.delete(args.handle);
          uploads.delete(args.handle);
          return null;
        case 'backend_media_upload_begin':
          next += 1;
          uploads.set(next, { size: args.size, parts: [] });
          return { handle: next, size: args.size };
        case 'backend_media_upload_append': {
          const upload = uploads.get(args.handle);
          const have = upload.parts.reduce((n, p) => n + p.length, 0);
          if (args.offset !== have) throw new Error(`chunk at ${args.offset}, expected ${have}`);
          upload.parts.push(Buffer.from(args.data, 'base64'));
          return have;
        }
        case 'backend_media_upload_finish': {
          const upload = uploads.get(args.handle);
          uploads.delete(args.handle);
          upload.done = Buffer.concat(upload.parts);
          this.lastUpload = upload.done;
          return args.encrypt ? { file: { url: 'mxc://hs/enc' } } : { url: 'mxc://hs/plain' };
        }
        default:
          throw new Error(`unexpected ${cmd}`);
      }
    },
  };
};

test('a download is read chunk by chunk with progress and the transfer is freed', async () => {
  const file = bytes(2500);
  const sidecar = fakeSidecar(file);
  const progress = [];
  const blob = await downloadNativeMedia(sidecar, { url: 'mxc://hs/a' }, 'image/png', {
    chunkBytes: 1000,
    onProgress: (done, total) => progress.push([done, total]),
  });
  assert.equal(blob.type, 'image/png');
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), file);
  assert.deepEqual(progress, [
    [1000, 2500],
    [2000, 2500],
    [2500, 2500],
  ]);
  await new Promise((r) => setImmediate(r));
  assert.equal(sidecar.open.size, 0);
});

test('an aborted download stops reading and frees the transfer', async () => {
  const sidecar = fakeSidecar(bytes(5000));
  const controller = new AbortController();
  await assert.rejects(
    downloadNativeMedia(sidecar, { url: 'mxc://hs/a' }, 'x/y', {
      chunkBytes: 1000,
      signal: controller.signal,
      onProgress: (done) => done >= 2000 && controller.abort(),
    }),
    (err) => err.info.code === 'aborted'
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(sidecar.calls.filter((c) => c.cmd === 'backend_media_read').length, 2);
  assert.equal(sidecar.open.size, 0);
});

test('a download failure is mapped to the UI code', async () => {
  const sidecar = fakeSidecar(bytes(1), {
    backend_media_download: () => {
      throw new Error(
        'media download: the server returned an error: [404 / M_NOT_FOUND] Not found'
      );
    },
  });
  await assert.rejects(
    downloadNativeMedia(sidecar, { url: 'mxc://hs/gone' }, 'x/y'),
    (err) => err.info.code === 'not_found' && err.info.retryable === false
  );
  assert.deepEqual(JSON.parse(JSON.stringify(mediaErrorOf('[413 / M_TOO_LARGE] big').info)), {
    code: 'too_large',
    retryable: false,
  });
  assert.equal(mediaErrorOf('[502 / M_UNKNOWN] bad gateway').info.retryable, true);
  assert.equal(
    mediaErrorOf('Rust backend did not answer backend_media_read in time').info.retryable,
    true
  );
  assert.equal(mediaErrorOf('media too large: 1 bytes would exceed').info.code, 'too_large');
});

test('an upload goes in chunks at their offsets and finishes encrypted', async () => {
  const sidecar = fakeSidecar(bytes(1));
  const file = new Blob([bytes(2300)], { type: 'image/jpeg' });
  const progress = [];
  const source = await uploadNativeMedia(sidecar, file, {
    encrypt: true,
    chunkBytes: 1000,
    onProgress: (done) => progress.push(done),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(source)), { file: { url: 'mxc://hs/enc' } });
  assert.deepEqual(new Uint8Array(sidecar.lastUpload), bytes(2300));
  assert.deepEqual(
    sidecar.calls.filter((c) => c.cmd === 'backend_media_upload_append').map((c) => c.args.offset),
    [0, 1000, 2000]
  );
  assert.deepEqual(progress, [1000, 2000, 2300]);
  assert.equal(
    sidecar.calls.find((c) => c.cmd === 'backend_media_upload_begin').args.mimetype,
    'image/jpeg'
  );
  assert.equal(
    sidecar.calls.some((c) => c.cmd === 'backend_media_close'),
    false
  );
});

test('a chunk that timed out is sent again once at the same offset', async () => {
  let failures = 0;
  const sidecar = fakeSidecar(bytes(1), {
    backend_media_upload_append: (args) => {
      if (args.offset === 1000 && failures === 0) {
        failures += 1;
        throw new Error('Rust backend did not answer backend_media_upload_append in time');
      }
      return undefined;
    },
  });
  await uploadNativeMedia(sidecar, new Blob([bytes(1500)]), { encrypt: false, chunkBytes: 1000 });
  const offsets = sidecar.calls
    .filter((c) => c.cmd === 'backend_media_upload_append')
    .map((c) => c.args.offset);
  assert.deepEqual(offsets, [0, 1000, 1000]);
  assert.deepEqual(new Uint8Array(sidecar.lastUpload), bytes(1500));
});

test('an aborted or failed upload frees its transfer and never finishes', async () => {
  const controller = new AbortController();
  const sidecar = fakeSidecar(bytes(1));
  await assert.rejects(
    uploadNativeMedia(sidecar, new Blob([bytes(3000)]), {
      encrypt: false,
      chunkBytes: 1000,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
    (err) => err.info.code === 'aborted'
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(sidecar.uploads.size, 0);
  assert.equal(
    sidecar.calls.some((c) => c.cmd === 'backend_media_upload_finish'),
    false
  );

  const failing = fakeSidecar(bytes(1), {
    backend_media_upload_finish: () => {
      throw new Error('media upload: the server returned an error: [413 / M_TOO_LARGE] too big');
    },
  });
  await assert.rejects(
    uploadNativeMedia(failing, new Blob([bytes(10)]), { encrypt: false }),
    (err) => err.info.code === 'too_large'
  );
  assert.ok(failing.calls.some((c) => c.cmd === 'backend_media_close'));
});
