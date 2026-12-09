/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads CommonJS. */
// Unit tests for native header helpers (src/client/nativeHeaderHelpers.ts).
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
  return load(path.join(srcRoot, 'client/nativeHeaderHelpers.ts'));
};

const helpers = createLoader();

const msg = (eventId, timestampMs, extra = {}) => ({
  eventId,
  sender: '@alice:hs',
  eventType: 'm.room.message',
  msgtype: 'm.text',
  body: eventId,
  timestampMs,
  utd: false,
  ...extra,
});

test('mediaItemFromBackendMessage maps images, videos and files and skips text/redacted/edits', () => {
  const img = helpers.mediaItemFromBackendMessage(
    msg('$img1', 1000, {
      msgtype: 'm.image',
      body: 'photo.png',
      media: {
        url: 'mxc://hs/img1',
        filename: 'photo.png',
        info: { mimetype: 'image/png', size: 1234, w: 800, h: 600 },
      },
    })
  );
  assert.equal(img.eventId, '$img1');
  assert.equal(img.kind, 'pictures');
  assert.equal(img.mxc, 'mxc://hs/img1');
  assert.equal(img.name, 'photo.png');
  assert.equal(img.size, 1234);

  const file = helpers.mediaItemFromBackendMessage(
    msg('$file1', 2000, {
      msgtype: 'm.file',
      body: 'spec.pdf',
      media: {
        url: 'mxc://hs/doc1',
        filename: 'spec.pdf',
        info: { mimetype: 'application/pdf', size: 2048 },
      },
    })
  );
  assert.equal(file.kind, 'files');
  assert.equal(file.name, 'spec.pdf');

  // Redacted, undecryptable, plain text, or edit events are ignored.
  assert.equal(helpers.mediaItemFromBackendMessage(msg('$txt', 1000)), undefined);
  assert.equal(
    helpers.mediaItemFromBackendMessage(
      msg('$red', 1000, {
        msgtype: 'm.image',
        redacted: true,
        media: { url: 'mxc://hs/x' },
      })
    ),
    undefined
  );
  assert.equal(
    helpers.mediaItemFromBackendMessage(
      msg('$edit', 1000, {
        msgtype: 'm.image',
        relation: { relType: 'm.replace', eventId: '$img1', key: null, inReplyTo: null },
        media: { url: 'mxc://hs/x' },
      })
    ),
    undefined
  );
});

test('findEventAtTimestamp picks earliest message at or after targetTs, or newest if all older', () => {
  const messages = [
    msg('$e1', 1000),
    msg('$e2', 2000, { redacted: true }),
    msg('$e3', 3000),
    msg('$e4', 5000),
  ];
  assert.equal(helpers.findEventAtTimestamp(messages, 500), '$e1');
  assert.equal(helpers.findEventAtTimestamp(messages, 1500), '$e3'); // skips redacted $e2
  assert.equal(helpers.findEventAtTimestamp(messages, 3000), '$e3');
  assert.equal(helpers.findEventAtTimestamp(messages, 9000), '$e4'); // fallback to newest
  assert.equal(helpers.findEventAtTimestamp([], 1000), undefined);
});

test('scanHistoryForTimestamp paginates backward until covering targetTs and reports truncation', async () => {
  const pages = new Map([
    ['t2', { messages: [msg('$e2', 2000)], prevBatch: 't1' }],
    ['t1', { messages: [msg('$e1', 1000)], prevBatch: null }],
  ]);
  const calls = [];
  const session = {
    call: async (cmd, args) => {
      calls.push({ cmd, args });
      return pages.get(args.from);
    },
  };

  // Already covered by loaded messages -> no RPC calls.
  const fast = await helpers.scanHistoryForTimestamp(
    session,
    '!r:hs',
    3500,
    [msg('$e3', 3000), msg('$e4', 4000)],
    't2'
  );
  assert.equal(calls.length, 0);
  assert.equal(fast.eventId, '$e4');
  assert.equal(fast.truncated, false);

  // Needs two backward pages to cover targetTs = 1500.
  const scanned = await helpers.scanHistoryForTimestamp(
    session,
    '!r:hs',
    1500,
    [msg('$e3', 3000)],
    't2'
  );
  assert.equal(calls.length, 2);
  assert.equal(scanned.eventId, '$e2');
  assert.equal(scanned.reachedStart, true);
  assert.equal(scanned.truncated, false);

  // Capped at 1 page when target is older than oldest scanned message.
  const capped = await helpers.scanHistoryForTimestamp(
    session,
    '!r:hs',
    500,
    [msg('$e3', 3000)],
    't2',
    { maxPages: 1 }
  );
  assert.equal(capped.eventId, undefined);
  assert.equal(capped.truncated, true);
});

test('parseRoomsSearchParam splits, trims and deduplicates room IDs', () => {
  assert.deepEqual(helpers.parseRoomsSearchParam(null), []);
  assert.deepEqual(helpers.parseRoomsSearchParam(''), []);
  assert.deepEqual(
    helpers.parseRoomsSearchParam(' !a:hs , !b:hs, !a:hs , '),
    ['!a:hs', '!b:hs']
  );
});

test('viaServersFromNativeRoom prioritizes creator/highest-power server then top member servers', () => {
  const members = [
    { userId: '@u1:beta.org' },
    { userId: '@u2:beta.org' },
    { userId: '@u3:gamma.org' },
    { userId: '@u4:delta.org' },
    { userId: '@admin:alpha.org' },
  ];
  assert.deepEqual(
    helpers.viaServersFromNativeRoom(new Set(['@admin:alpha.org']), {}, members),
    ['alpha.org', 'beta.org', 'gamma.org']
  );
  assert.deepEqual(
    helpers.viaServersFromNativeRoom(
      new Set(),
      { users_default: 0, users: { '@mod:gamma.org': 50, '@admin:alpha.org': 100 } },
      members
    ),
    ['alpha.org', 'beta.org', 'gamma.org']
  );
});
