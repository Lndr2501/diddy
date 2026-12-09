/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads CommonJS. */
// Unit tests for the native address, directory and upgrade operations (src/client/nativeRoomAddresses.ts).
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
  return load(path.join(srcRoot, 'client/nativeRoomAddresses.ts'));
};

const addr = createLoader();

const sessionOf = (handlers) => {
  const calls = [];
  return {
    calls,
    call: async (cmd, args) => {
      calls.push({ cmd, args });
      const handler = handlers[cmd];
      if (!handler) throw new Error(`unexpected ${cmd}`);
      return handler(args);
    },
  };
};

test('canonical alias content is read defensively', () => {
  assert.deepEqual(addr.parseCanonicalAlias(undefined), { altAliases: [] });
  assert.deepEqual(addr.parseCanonicalAlias({}), { alias: undefined, altAliases: [] });
  const parsed = addr.parseCanonicalAlias({ alias: '#a:hs', alt_aliases: ['#b:hs', 3, '', '#a:hs'] });
  assert.deepEqual(parsed, { alias: '#a:hs', altAliases: ['#b:hs'] });
  assert.deepEqual(addr.publishedAddresses(parsed), ['#a:hs', '#b:hs']);
  assert.deepEqual(addr.publishedAddresses({ altAliases: ['#c:hs'] }), ['#c:hs']);
});

test('main, publish and unpublish build the same event content as the JS settings', () => {
  const current = { alias: '#a:hs', altAliases: ['#b:hs'] };
  // A new main address keeps the old one published, and does not list it twice.
  assert.deepEqual(addr.mainAliasContent(current, '#b:hs'), { alias: '#b:hs', alt_aliases: ['#a:hs'] });
  assert.deepEqual(addr.mainAliasContent(current, undefined), { alt_aliases: ['#a:hs', '#b:hs'] });
  assert.deepEqual(addr.publishAliasesContent(current, ['#c:hs', '#b:hs', '#a:hs']), {
    alias: '#a:hs',
    alt_aliases: ['#b:hs', '#c:hs'],
  });
  assert.deepEqual(addr.unpublishAliasesContent(current, ['#b:hs', '#a:hs']), {
    alias: '#a:hs',
    alt_aliases: [],
  });
});

test('a typed local part becomes a full address', () => {
  assert.equal(addr.localAliasOf(' my room ', 'hs'), '#my-room:hs');
  assert.equal(addr.localAliasOf('#x', 'hs'), '#x:hs');
  assert.equal(addr.localAliasOf('  ', 'hs'), undefined);
  assert.equal(addr.localAliasOf('x', ''), undefined);
});

test('addresses go through the sidecar commands', async () => {
  const session = sessionOf({
    backend_room_state: () => [{ content: { alias: '#a:hs', alt_aliases: ['#b:hs'] } }],
    backend_send_state: () => '$s',
    backend_room_aliases: () => ({ aliases: ['#a:hs', 7, '#b:hs'] }),
    backend_set_room_alias: () => null,
    backend_delete_room_alias: () => null,
  });
  assert.deepEqual(await addr.fetchNativeCanonicalAlias(session, '!r:hs'), { alias: '#a:hs', altAliases: ['#b:hs'] });
  await addr.sendNativeCanonicalAlias(session, '!r:hs', { alias: '#a:hs', alt_aliases: [] });
  assert.deepEqual(await addr.fetchNativeLocalAliases(session, '!r:hs'), ['#a:hs', '#b:hs']);
  await addr.addNativeLocalAlias(session, '!r:hs', '#c:hs');
  await addr.removeNativeLocalAlias(session, '#c:hs');
  assert.deepEqual(
    session.calls.map((c) => [c.cmd, c.args]),
    [
      ['backend_room_state', { roomId: '!r:hs', eventType: 'm.room.canonical_alias', stateKey: '' }],
      ['backend_send_state', { roomId: '!r:hs', eventType: 'm.room.canonical_alias', stateKey: '', content: { alias: '#a:hs', alt_aliases: [] } }],
      ['backend_room_aliases', { roomId: '!r:hs' }],
      ['backend_set_room_alias', { roomId: '!r:hs', alias: '#c:hs' }],
      ['backend_delete_room_alias', { alias: '#c:hs' }],
    ]
  );
});

test('a taken address is told apart from other failures', async () => {
  const taken = sessionOf({
    backend_set_room_alias: () => {
      throw 'set room alias: [409 / M_ROOM_IN_USE] Room alias already taken';
    },
  });
  await assert.rejects(addr.addNativeLocalAlias(taken, '!r:hs', '#c:hs'), (err) => {
    assert.equal(addr.isAliasInUseError(err), true);
    return true;
  });
  const forbidden = sessionOf({
    backend_set_room_alias: () => {
      throw 'set room alias: [403 / M_FORBIDDEN] no';
    },
  });
  await assert.rejects(addr.addNativeLocalAlias(forbidden, '!r:hs', '#c:hs'), (err) => {
    assert.equal(addr.isAliasInUseError(err), false);
    assert.equal(err.code, 'forbidden');
    return true;
  });
});

test('directory visibility reads and writes the public/private flag', async () => {
  let visibility = 'private';
  const session = sessionOf({
    backend_get_room_visibility: () => ({ visibility }),
    backend_set_room_visibility: (args) => {
      visibility = args.visibility;
      return null;
    },
  });
  assert.equal(await addr.fetchNativeDirectoryVisibility(session, '!r:hs'), false);
  await addr.setNativeDirectoryVisibility(session, '!r:hs', true);
  assert.equal(await addr.fetchNativeDirectoryVisibility(session, '!r:hs'), true);
  assert.equal(addr.canListInDirectory('public'), true);
  assert.equal(addr.canListInDirectory('knock_restricted'), true);
  assert.equal(addr.canListInDirectory('invite'), false);
});

test('upgrade picks a newer version and names creators only where they exist', async () => {
  assert.equal(addr.defaultUpgradeVersion('10'), '11');
  assert.equal(addr.defaultUpgradeVersion('12'), '12');
  assert.equal(addr.defaultUpgradeVersion('1'), '9');
  assert.equal(addr.upgradeSupportsCreators('11'), false);
  assert.equal(addr.upgradeSupportsCreators('12'), true);
  const session = sessionOf({ backend_upgrade_room: () => ({ replacementRoom: '!new:hs' }) });
  assert.equal(await addr.upgradeNativeRoom(session, '!r:hs', '11', ['@a:hs']), '!new:hs');
  assert.equal(await addr.upgradeNativeRoom(session, '!r:hs', '12', ['@a:hs']), '!new:hs');
  assert.equal(await addr.upgradeNativeRoom(session, '!r:hs', '12', []), '!new:hs');
  assert.deepEqual(
    session.calls.map((c) => c.args),
    [
      { roomId: '!r:hs', newVersion: '11' },
      { roomId: '!r:hs', newVersion: '12', additionalCreators: ['@a:hs'] },
      { roomId: '!r:hs', newVersion: '12' },
    ]
  );
});
