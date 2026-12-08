// The native media contract (#298, src/client/nativeMediaContract.ts): which mxc://
// URIs the media path accepts, how a cache key binds media to one account and one
// thumbnail variant, how a response is planned as inline or streamed NDJSON, which
// URLs the renderer may be handed, and how HTTP statuses map onto retryable errors.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/client/nativeMediaContract.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

// URL and RangeError are handed in so the module runs against this realm's platform
// objects: the contract throws RangeError and parses URLs, and both are asserted on.
const load = (exports) =>
  vm.runInNewContext(
    compiled,
    { exports, URL, RangeError, require: (id) => assert.fail(`unexpected import ${id}`) },
    { filename }
  );
const mod = {};
load(mod);

const {
  MAX_NDJSON_LINE_BYTES,
  MAX_NDJSON_RAW_BYTES,
  DEFAULT_MAX_INLINE_BYTES,
  DEFAULT_STREAM_CHUNK_BYTES,
  parseMxcUri,
  accountMediaCacheKey,
  planMediaTransfer,
  isSafeRendererMediaUrl,
  mapMediaHttpError,
} = mod;

// Values built inside the vm carry another realm's prototypes, so they are copied
// before deepStrictEqual can compare them.
const plain = (value) => ({ ...value });
const MIB = 1024 * 1024;

test('the contract module exports the documented surface and imports nothing', () => {
  for (const name of [
    'MAX_NDJSON_LINE_BYTES',
    'MAX_NDJSON_RAW_BYTES',
    'DEFAULT_MAX_INLINE_BYTES',
    'DEFAULT_STREAM_CHUNK_BYTES',
    'parseMxcUri',
    'accountMediaCacheKey',
    'planMediaTransfer',
    'isSafeRendererMediaUrl',
    'mapMediaHttpError',
  ]) {
    assert.ok(name in mod, `${name} is exported`);
  }
  // Reloading it records every require(): a pure module makes none.
  const requested = [];
  vm.runInNewContext(
    compiled,
    {
      exports: {},
      URL,
      require: (id) => {
        requested.push(id);
        return {};
      },
    },
    { filename }
  );
  assert.deepEqual(requested, [], 'no matrix-js-sdk, no React, no DOM module');
});

test('the inline limit leaves room for base64 and JSON framing under 16 MiB', () => {
  assert.equal(MAX_NDJSON_LINE_BYTES, 16 * MIB);
  assert.equal(DEFAULT_MAX_INLINE_BYTES, 4 * MIB);
  assert.equal(DEFAULT_STREAM_CHUNK_BYTES, 512 * 1024);
  // base64 inflates by 4/3; even with framing the line stays well under 16 MiB.
  const base64Bytes = Math.ceil(DEFAULT_MAX_INLINE_BYTES / 3) * 4;
  assert.ok(base64Bytes < MAX_NDJSON_LINE_BYTES, `${base64Bytes} base64 bytes fit one NDJSON line`);
  const maxRawBase64 = Math.ceil(MAX_NDJSON_RAW_BYTES / 3) * 4;
  assert.ok(maxRawBase64 < MAX_NDJSON_LINE_BYTES, 'MAX_NDJSON_RAW_BYTES fits with JSON headroom');
});

test('parseMxcUri splits well formed URIs, including ports, IPv4 and bracketed IPv6 servers', () => {
  assert.deepEqual(plain(parseMxcUri('mxc://matrix.org/abc123')), {
    serverName: 'matrix.org',
    mediaId: 'abc123',
  });
  assert.deepEqual(plain(parseMxcUri('mxc://localhost:8008/media')), {
    serverName: 'localhost:8008',
    mediaId: 'media',
  });
  assert.deepEqual(plain(parseMxcUri('mxc://127.0.0.1:8448/Abc_12-x')), {
    serverName: '127.0.0.1:8448',
    mediaId: 'Abc_12-x',
  });
  assert.deepEqual(plain(parseMxcUri('mxc://[2001:db8::1]/media_42')), {
    serverName: '[2001:db8::1]',
    mediaId: 'media_42',
  });
  assert.deepEqual(plain(parseMxcUri('mxc://[2001:db8::1]:8448/media-42')), {
    serverName: '[2001:db8::1]:8448',
    mediaId: 'media-42',
  });
  assert.deepEqual(plain(parseMxcUri('mxc://[::1]/id')), {
    serverName: '[::1]',
    mediaId: 'id',
  });
  assert.deepEqual(plain(parseMxcUri('mxc://a.b-c.d.example.com/id')), {
    serverName: 'a.b-c.d.example.com',
    mediaId: 'id',
  });
  assert.deepEqual(plain(parseMxcUri('mxc://matrix.org:65535/id')), {
    serverName: 'matrix.org:65535',
    mediaId: 'id',
  });
});

test('parseMxcUri rejects URIs the media path could not turn into a download URL', () => {
  const invalid = [
    // wrong or uppercase scheme (the Matrix spec is case-sensitive)
    'MXC://matrix.org/abc',
    'Mxc://matrix.org/abc',
    'mxc:matrix.org/abc',
    'mxcmatrix.org/abc',
    'https://matrix.org/abc',
    'xmxc://matrix.org/abc',
    // missing or empty halves
    'mxc://',
    'mxc://matrix.org',
    'mxc:///abc',
    'mxc://matrix.org/',
    // extra path segments, dots and traversal
    'mxc://matrix.org/abc/def',
    'mxc://matrix.org/a/b/',
    'mxc://matrix.org/.',
    'mxc://matrix.org/a.b',
    'mxc://matrix.org/../etc/passwd',
    'mxc://matrix.org/a..b/c',
    'mxc://matrix.org/..',
    'mxc://matrix.org/a/..',
    'mxc://matrix.org/../..',
    // query, fragment, percent-encoding
    'mxc://matrix.org/abc?access_token=secret',
    'mxc://matrix.org/abc#fragment',
    'mxc://matrix.org/abc%2fdef',
    'mxc://matrix.org/abc%5Cdef',
    'mxc://matrix.org/abc%2Fdef',
    'mxc://matrix.org%2fmedia/abc',
    // whitespace and control characters
    'mxc://matrix.org/abc def',
    'mxc://matrix org/abc',
    'mxc://matrix.org/abc\tdef',
    'mxc://matrix.org/abc\ndef',
    ' mxc://matrix.org/abc',
    'mxc://matrix.org/abc ',
    'mxc://matrix.org/abc\r',
    // backslashes
    'mxc://matrix.org\\abc',
    'mxc://matrix.org/abc\\def',
    // hostnames that are not hostnames
    'mxc://-matrix.org/abc',
    'mxc://matrix-.org/abc',
    'mxc://matrix..org/abc',
    'mxc://.matrix.org/abc',
    'mxc://matrix.org./abc',
    'mxc://matrix.org:0/abc',
    'mxc://matrix.org:65536/abc',
    'mxc://matrix.org:/abc',
    'mxc://matrix.org:8008:9/abc',
    'mxc://matrix.org:abc/abc',
    'mxc://256.1.1.1/abc',
    'mxc://1.2.3.999/abc',
    'mxc://matrix.org:99999/abc',
    // malformed IPv6 literals
    'mxc://[]/abc',
    'mxc://[not-ipv6]/abc',
    'mxc://[2001:db8::gggg]/abc',
    'mxc://[2001:db8::1]:0/abc',
    'mxc://[2001:db8::1]:65536/abc',
    'mxc://[2001:db8::1]extra/abc',
    'mxc://2001:db8::1/abc',
    // not a string at all
    '',
    null,
    undefined,
    42,
    {},
    ['mxc://matrix.org/abc'],
  ];
  for (const uri of invalid) {
    assert.equal(parseMxcUri(uri), null, `${JSON.stringify(uri)} is rejected`);
  }
});

test('a cache key separates two accounts holding the same mxc:// (#298)', () => {
  const uri = 'mxc://matrix.org/protectedmedia';
  const accountA = accountMediaCacheKey('session-key-a', uri);
  const accountB = accountMediaCacheKey('session-key-b', uri);
  assert.notEqual(accountA, accountB, 'Account A never hits Account B cache entries');
  assert.equal(accountMediaCacheKey('session-key-a', uri), accountA, 'deterministic');
  assert.ok(accountA.includes('session-key-a'), 'the key names its account');
  assert.ok(accountA.includes('matrix.org') && accountA.includes('protectedmedia'));
});

test('a cache key separates the original from thumbnails and one thumbnail from another', () => {
  const uri = 'mxc://matrix.org/abc';
  const original = accountMediaCacheKey('session-key-a', uri);
  const crop = accountMediaCacheKey('session-key-a', uri, {
    width: 96,
    height: 96,
    method: 'crop',
  });
  const scale = accountMediaCacheKey('session-key-a', uri, {
    width: 96,
    height: 96,
    method: 'scale',
  });
  const otherSize = accountMediaCacheKey('session-key-a', uri, {
    width: 64,
    height: 64,
    method: 'crop',
  });
  assert.notEqual(original, crop);
  assert.notEqual(crop, scale, 'the resize method is part of the key');
  assert.notEqual(crop, otherSize, 'the size is part of the key');
  assert.ok(crop.includes('crop') && crop.includes('96x96'));
  assert.ok(scale.includes('scale'));
  assert.equal(
    accountMediaCacheKey('session-key-a', uri, { width: 96, height: 96, method: 'crop' }),
    crop,
    'deterministic'
  );
});

test('a cache key stays unambiguous when the session key contains separators', () => {
  const pairs = [
    ['a:b', 'mxc://s/c'],
    ['a', 'mxc://s/c'],
    ['a', 'mxc://s:80/c'],
    ['a/b', 'mxc://s/c'],
    ['a', 'mxc://s/b'],
    ['a b', 'mxc://s/c'],
    ['a|b', 'mxc://s/c'],
    ['a:b:c', 'mxc://s/d'],
  ];
  const keys = pairs.map(([sessionKey, uri]) => accountMediaCacheKey(sessionKey, uri));
  assert.ok(
    keys.every((key) => typeof key === 'string'),
    'every pair is valid enough to produce a key'
  );
  assert.equal(new Set(keys).size, pairs.length, 'every pair gets its own key');
});

test('a cache key preserves untrimmed session keys and Matrix serverName case', () => {
  const uri = 'mxc://matrix.org/abc';
  const plainKey = accountMediaCacheKey('session', uri);
  const paddedKey = accountMediaCacheKey(' session ', uri);
  assert.notEqual(plainKey, paddedKey, 'leading/trailing spaces distinguish distinct session keys');

  const lowerServer = accountMediaCacheKey('session', 'mxc://matrix.org/abc');
  const mixedServer = accountMediaCacheKey('session', 'mxc://Matrix.ORG/abc');
  assert.notEqual(lowerServer, mixedServer, 'Matrix serverName case is preserved verbatim');
});

test('a cache key rejects a blank account, a bad URI and a malformed variant', () => {
  const uri = 'mxc://matrix.org/abc';
  assert.equal(accountMediaCacheKey('', uri), null);
  assert.equal(accountMediaCacheKey('   ', uri), null);
  assert.equal(accountMediaCacheKey('\t\n', uri), null);
  assert.equal(accountMediaCacheKey(null, uri), null);
  assert.equal(accountMediaCacheKey(undefined, uri), null);
  assert.equal(accountMediaCacheKey('session-key-a', ''), null);
  assert.equal(accountMediaCacheKey('session-key-a', 'matrix.org/abc'), null);
  assert.equal(accountMediaCacheKey('session-key-a', 'mxc://matrix.org/abc/def'), null);

  const variant = (overrides) => ({ width: 96, height: 96, method: 'crop', ...overrides });
  for (const width of [
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '96',
    null,
    undefined,
  ]) {
    assert.equal(
      accountMediaCacheKey('session-key-a', uri, variant({ width })),
      null,
      `width ${String(width)} is rejected`
    );
  }
  for (const height of [0, -8, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '96']) {
    assert.equal(
      accountMediaCacheKey('session-key-a', uri, variant({ height })),
      null,
      `height ${String(height)} is rejected`
    );
  }
  for (const method of ['blur', 'CROP', 'Crop', '', 'crop ', null, undefined, 1]) {
    assert.equal(
      accountMediaCacheKey('session-key-a', uri, variant({ method })),
      null,
      `method ${String(method)} is rejected`
    );
  }
  // A missing variant means the original, not an error.
  assert.ok(accountMediaCacheKey('session-key-a', uri, undefined));
  assert.equal(
    accountMediaCacheKey('session-key-a', uri, undefined),
    accountMediaCacheKey('session-key-a', uri)
  );
});

test('planMediaTransfer keeps small media inline and streams everything larger', () => {
  assert.deepEqual(plain(planMediaTransfer(0)), {
    mode: 'inline',
    chunkBytes: 0,
    chunkCount: 0,
  });
  assert.deepEqual(plain(planMediaTransfer(1)), {
    mode: 'inline',
    chunkBytes: 1,
    chunkCount: 1,
  });
  assert.deepEqual(plain(planMediaTransfer(1024)), {
    mode: 'inline',
    chunkBytes: 1024,
    chunkCount: 1,
  });
});

test('planMediaTransfer treats the inline limit as inclusive and streams past it', () => {
  assert.equal(planMediaTransfer(DEFAULT_MAX_INLINE_BYTES).mode, 'inline');
  const justOver = planMediaTransfer(DEFAULT_MAX_INLINE_BYTES + 1);
  assert.equal(justOver.mode, 'stream');
  assert.equal(justOver.chunkBytes, DEFAULT_STREAM_CHUNK_BYTES);
  assert.equal(
    justOver.chunkCount,
    Math.ceil((DEFAULT_MAX_INLINE_BYTES + 1) / DEFAULT_STREAM_CHUNK_BYTES)
  );

  const sixteen = planMediaTransfer(16 * MIB);
  assert.equal(sixteen.mode, 'stream');
  assert.equal(sixteen.chunkCount, 32, '16 MiB fills 32 chunks of 512 KiB');

  const twenty = planMediaTransfer(20 * MIB);
  assert.deepEqual(plain(twenty), { mode: 'stream', chunkBytes: 512 * 1024, chunkCount: 40 });

  // A video far past the limit still streams in whole, covering chunks.
  const video = planMediaTransfer(600 * MIB + 7);
  assert.equal(video.mode, 'stream');
  assert.ok(video.chunkCount * video.chunkBytes >= 600 * MIB + 7, 'the last chunk covers the tail');
});

test('planMediaTransfer honours custom limits', () => {
  assert.deepEqual(plain(planMediaTransfer(100, 100)), {
    mode: 'inline',
    chunkBytes: 100,
    chunkCount: 1,
  });
  assert.deepEqual(plain(planMediaTransfer(101, 100, 10)), {
    mode: 'stream',
    chunkBytes: 10,
    chunkCount: 11,
  });
  assert.deepEqual(plain(planMediaTransfer(1000, 10, 100)), {
    mode: 'stream',
    chunkBytes: 100,
    chunkCount: 10,
  });
  // A one-byte chunk is absurd but well formed: it is honoured, not rejected.
  assert.deepEqual(plain(planMediaTransfer(10, 5, 1)), {
    mode: 'stream',
    chunkBytes: 1,
    chunkCount: 10,
  });
  // Passing undefined explicitly asks for the default, it is not an error.
  assert.deepEqual(
    plain(planMediaTransfer(20 * MIB, undefined, undefined)),
    plain(planMediaTransfer(20 * MIB))
  );
});

test('planMediaTransfer rejects sizes and limits that are unsafe or exceed the NDJSON cap', () => {
  for (const byteLength of [
    -1,
    -0.5,
    NaN,
    Infinity,
    -Infinity,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    '10',
    null,
    undefined,
    {},
  ]) {
    assert.throws(
      () => planMediaTransfer(byteLength),
      { name: 'RangeError', message: /byteLength/ },
      `byteLength ${String(byteLength)} throws`
    );
  }
  for (const maxInlineBytes of [
    0,
    -1,
    NaN,
    Infinity,
    1.5,
    MAX_NDJSON_RAW_BYTES + 1,
    16 * MIB,
    Number.MAX_SAFE_INTEGER + 1,
    '100',
    null,
    {},
  ]) {
    assert.throws(
      () => planMediaTransfer(10, maxInlineBytes),
      { name: 'RangeError', message: /maxInlineBytes/ },
      `maxInlineBytes ${String(maxInlineBytes)} throws`
    );
  }
  for (const chunkBytes of [
    0,
    -1,
    NaN,
    Infinity,
    0.5,
    MAX_NDJSON_RAW_BYTES + 1,
    16 * MIB,
    Number.MAX_SAFE_INTEGER + 1,
    '100',
    null,
    {},
  ]) {
    assert.throws(
      () => planMediaTransfer(10, 5, chunkBytes),
      { name: 'RangeError', message: /chunkBytes/ },
      `chunkBytes ${String(chunkBytes)} throws`
    );
  }
  // Right at MAX_NDJSON_RAW_BYTES is still allowed.
  assert.deepEqual(plain(planMediaTransfer(MAX_NDJSON_RAW_BYTES, MAX_NDJSON_RAW_BYTES)), {
    mode: 'inline',
    chunkBytes: MAX_NDJSON_RAW_BYTES,
    chunkCount: 1,
  });
});

test('isSafeRendererMediaUrl accepts object URLs and web URLs only', () => {
  assert.equal(
    isSafeRendererMediaUrl('blob:https://matrix.org/550e8400-e29b-41d4-a716-446655440000'),
    true
  );
  assert.equal(
    isSafeRendererMediaUrl('https://matrix.org/_matrix/media/v3/download/matrix.org/abc'),
    true
  );
  assert.equal(isSafeRendererMediaUrl('http://localhost:8008/_matrix/media/v3/download/s/i'), true);
  assert.equal(isSafeRendererMediaUrl('HTTPS://matrix.org/m'), true, 'scheme is case-insensitive');
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?ts=123&v=2'), true);
});

test('isSafeRendererMediaUrl rejects local paths, unsafe blob origins, userinfo, scripts and data URLs', () => {
  for (const url of [
    'file:///home/user/pic.png',
    'file://localhost/pic.png',
    'blob:file:///home/user/pic.png',
    'blob:null/550e8400-e29b-41d4-a716-446655440000',
    'blob:javascript:alert(1)',
    'blob:https://alice:secret@matrix.org/550e8400-e29b-41d4-a716-446655440000',
    'https://alice:secret@matrix.org/m',
    'https://alice@matrix.org/m',
    'http://:secret@localhost:8008/m',
    'javascript:alert(1)',
    'data:image/png;base64,iVBORw0KGgo=',
    'mxc://matrix.org/abc',
    'ftp://matrix.org/abc',
    '/_matrix/media/v3/download/s/i',
    'pic.png',
    './blob:https://matrix.org/x',
    'not a url',
    '',
    null,
    undefined,
    42,
    {},
  ]) {
    assert.equal(isSafeRendererMediaUrl(url), false, `${JSON.stringify(url)} is rejected`);
  }
});

test('isSafeRendererMediaUrl rejects raw and percent-encoded access tokens in query or fragment', () => {
  assert.equal(
    isSafeRendererMediaUrl('https://matrix.org/_matrix/media/v3/download/s/i?access_token=SECRET'),
    false
  );
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?Access_Token=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?ACCESS_TOKEN=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?%61ccess_token=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?%2561ccess_token=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m#access_token=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m#%61ccess_token=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?a=1&access_token=SECRET#b=2'), false);
  assert.equal(isSafeRendererMediaUrl('blob:https://matrix.org/x?access_token=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('blob:https://matrix.org/x?%61ccess_token=SECRET'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?bad=%E0%A4%A'), false);
  // The check is a substring match, so a longer parameter name is rejected too.
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?access_token_id=7'), false);
  assert.equal(isSafeRendererMediaUrl('https://matrix.org/m?token=SECRET'), true);
});

test('mapMediaHttpError separates final failures from ones worth retrying and honours M_TOO_LARGE', () => {
  assert.deepEqual(plain(mapMediaHttpError(401)), { code: 'unauthorized', retryable: false });
  assert.deepEqual(plain(mapMediaHttpError(403)), { code: 'unauthorized', retryable: false });
  assert.deepEqual(plain(mapMediaHttpError(404)), { code: 'not_found', retryable: false });
  assert.deepEqual(plain(mapMediaHttpError(413)), { code: 'too_large', retryable: false });
  assert.deepEqual(
    plain(mapMediaHttpError(502, 'M_TOO_LARGE')),
    { code: 'too_large', retryable: false },
    'Matrix federation 502 with M_TOO_LARGE is final and not retryable'
  );
  assert.deepEqual(plain(mapMediaHttpError(413, 'M_TOO_LARGE')), {
    code: 'too_large',
    retryable: false,
  });
  for (const status of [408, 429, 500, 502, 503, 504, 599]) {
    assert.deepEqual(
      plain(mapMediaHttpError(status)),
      { code: 'server_error', retryable: true },
      `${status} is retryable`
    );
  }
  for (const status of [200, 206, 301, 400, 402, 405, 409, 418, 451]) {
    assert.deepEqual(
      plain(mapMediaHttpError(status)),
      { code: 'unknown', retryable: false },
      `${status} is not an error the UI knows`
    );
  }
  for (const status of [0, -1, 1.5, NaN, Infinity, '404', null, undefined]) {
    assert.deepEqual(
      plain(mapMediaHttpError(status)),
      { code: 'unknown', retryable: false },
      `${String(status)} falls back to unknown`
    );
  }
});

test('mapMediaHttpError hands back a fresh object every call', () => {
  const first = mapMediaHttpError(404);
  const second = mapMediaHttpError(404);
  assert.notEqual(first, second);
  first.code = 'too_large';
  assert.equal(second.code, 'not_found', 'callers cannot corrupt the mapping');
});
