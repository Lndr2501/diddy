/* eslint-disable @typescript-eslint/no-var-requires, no-restricted-syntax -- Node's test runner loads this CommonJS file. */
// The client contract of the Rust backend migration (issue #295,
// src/client/matrixBackendContract.ts): every error-classification branch
// maps to the typed code and retryability, the capability probe treats a
// missing helper as `not_installed`, an active `whoami` and a `backend not
// started` answer as available, and the canonical session key normalizes the
// homeserver URL and Matrix user ID without touching the localpart case.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/client/matrixBackendContract.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
// A fresh vm context has no `URL` global; the module parses the homeserver
// with `new URL(...)`, so the harness provides it.
vm.runInNewContext(compiled, { exports: mod, URL }, { filename });
const { classifyBackendError, probeRustBackendSupport, canonicalSessionKey, RUST_STAGE1_CAPABILITIES } = mod;

test('classifyBackendError: missing sidecar helper / unknown command', () => {
  const viaError = classifyBackendError(new Error('Rust backend helper is not installed'));
  assert.equal(viaError.code, 'not_installed');
  assert.equal(viaError.retryable, false);
  const viaString = classifyBackendError('unknown command: backend_whoami');
  assert.equal(viaString.code, 'not_installed');
  assert.equal(viaString.retryable, false);
});

test('classifyBackendError: a call for a replaced session and a Tauri-missing command', () => {
  const stale = classifyBackendError(
    new Error('stale session: request for session 1, running session 2'),
  );
  assert.equal(stale.code, 'stale_session');
  assert.equal(stale.retryable, false);
  assert.equal(classifyBackendError('Command backend_info not found').code, 'not_installed');
});

test('classifyBackendError: command outside the main window', () => {
  const classified = classifyBackendError(
    new Error('Rust backend is only available in the main window'),
  );
  assert.equal(classified.code, 'main_window_only');
  assert.equal(classified.retryable, false);
});

test('classifyBackendError: backend not started', () => {
  const classified = classifyBackendError(new Error('backend not started'));
  assert.equal(classified.code, 'not_started');
  assert.equal(classified.retryable, false);
});

test('classifyBackendError: authentication failures exclude room-level M_FORBIDDEN', () => {
  for (const message of [
    'M_UNKNOWN_TOKEN: the token was sent but not found',
    'M_MISSING_TOKEN',
    'login: M_FORBIDDEN: invalid password',
    'authentication_required',
  ]) {
    const classified = classifyBackendError(message);
    assert.equal(classified.code, 'auth_failed', message);
    assert.equal(classified.retryable, false, message);
  }
  for (const message of [
    'send: M_FORBIDDEN: you are not allowed to post',
    'invite: [403 / M_FORBIDDEN] request timed out',
    'send state: the server returned an error: [403 / M_FORBIDDEN] Insufficient power level',
  ]) {
    const roomDenied = classifyBackendError(message);
    assert.equal(roomDenied.code, 'forbidden');
    assert.equal(roomDenied.retryable, false);
  }
});

test('classifyBackendError: stored session unusable', () => {
  const classified = classifyBackendError(new Error('stored session unusable: no key in the store'));
  assert.equal(classified.code, 'store_unusable');
  assert.equal(classified.retryable, false);
});

test('classifyBackendError: both Electron start and request timeouts are retryable', () => {
  for (const message of [
    'Rust backend did not start in time',
    'Rust backend did not answer backend_whoami in time',
    'the request timed out',
  ]) {
    const classified = classifyBackendError(message);
    assert.equal(classified.code, 'timeout', message);
    assert.equal(classified.retryable, true, message);
  }
});

test('classifyBackendError: network failures are retryable without matching hostnames', () => {
  for (const message of [
    'Rust backend is not reachable',
    'Rust backend stopped (exited)',
    'Rust backend could not start (ENOENT)',
    'network error while syncing',
    'connect ECONNREFUSED 127.0.0.1:61616',
    'getaddrinfo ENOTFOUND matrix.example.org',
    'fetch failed',
  ]) {
    const classified = classifyBackendError(message);
    assert.equal(classified.code, 'network', message);
    assert.equal(classified.retryable, true, message);
  }
  const badUrl = classifyBackendError('invalid homeserver URL "http://network.example:bad"');
  assert.equal(badUrl.code, 'unknown');
  assert.equal(badUrl.retryable, false);
});

test('classifyBackendError: ignores inherited prototype messages and throwing getters', () => {
  const inherited = Object.create({ message: 'backend not started' });
  assert.equal(classifyBackendError(inherited).code, 'unknown');
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'message', {
    get() {
      throw new Error('boom');
    },
  });
  assert.equal(classifyBackendError(throwingGetter).code, 'unknown');
});

test('classifyBackendError: everything else is unknown and not retryable', () => {
  for (const err of [new Error('segmentation fault'), 'weird failure', null, undefined, 42]) {
    const classified = classifyBackendError(err);
    assert.equal(classified.code, 'unknown');
    assert.equal(classified.retryable, false);
  }
});

test('classifyBackendError keeps the original message for logs', () => {
  const classified = classifyBackendError(new Error('M_UNKNOWN_TOKEN'));
  assert.equal(classified.message, 'M_UNKNOWN_TOKEN');
});

// The probe object comes from the vm realm, so compare field by field.
const assertProbe = (probe, available, reason, message) => {
  assert.equal(probe.available, available, message);
  assert.equal(probe.reason, reason, message);
};

const probeDeps = (canInvoke, whoami) => {
  const state = { whoamiCalls: 0 };
  return {
    deps: {
      canInvoke: () => canInvoke,
      whoami: () => {
        state.whoamiCalls += 1;
        return whoami();
      },
    },
    state,
  };
};

test('probeRustBackendSupport: no invoke bridge means not_installed, without probing', async () => {
  const { deps, state } = probeDeps(false, () => Promise.resolve({ user_id: '@a:b.c' }));
  const probe = await probeRustBackendSupport(deps);
  assertProbe(probe, false, 'not_installed');
  assert.equal(state.whoamiCalls, 0, 'whoami is not called when the helper is missing');
});

test('probeRustBackendSupport: an active session answers available', async () => {
  const { deps } = probeDeps(true, () => Promise.resolve({ user_id: '@a:b.c' }));
  const probe = await probeRustBackendSupport(deps);
  assertProbe(probe, true);
});

test('probeRustBackendSupport: "backend not started" still means available', async () => {
  const { deps } = probeDeps(true, () => Promise.reject(new Error('backend not started')));
  const probe = await probeRustBackendSupport(deps);
  assertProbe(probe, true, undefined, 'installed and answering, just no session yet');
});

test('probeRustBackendSupport: a missing helper rejects with not_installed', async () => {
  const { deps } = probeDeps(true, () =>
    Promise.reject(new Error('Rust backend helper is not installed')),
  );
  const probe = await probeRustBackendSupport(deps);
  assertProbe(probe, false, 'not_installed');
});

test('probeRustBackendSupport: main-window-only rejects as unavailable', async () => {
  const { deps } = probeDeps(true, () =>
    Promise.reject(new Error('Rust backend is only available in the main window')),
  );
  const probe = await probeRustBackendSupport(deps);
  assertProbe(probe, false, 'main_window_only');
});

test('probeRustBackendSupport: a throwing canInvoke or inherited error never rejects or spoofs availability', async () => {
  const probe1 = await probeRustBackendSupport({
    canInvoke: () => {
      throw new Error('bridge broken');
    },
    whoami: () => Promise.resolve({}),
  });
  assertProbe(probe1, false, 'unknown');

  const spoofed = Object.create({ message: 'backend not started' });
  const probe2 = await probeRustBackendSupport({
    canInvoke: () => true,
    whoami: () => Promise.reject(spoofed),
  });
  assertProbe(probe2, false, 'unknown');
});

test('probeRustBackendSupport: a dead token rejects as auth_failed', async () => {
  const { deps } = probeDeps(true, () => Promise.reject(new Error('M_UNKNOWN_TOKEN')));
  const probe = await probeRustBackendSupport(deps);
  assertProbe(probe, false, 'auth_failed');
});

test('canonicalSessionKey: localpart keeps its case, server is lowercased', () => {
  const key = canonicalSessionKey('https://matrix.example.org', '@Alice_Eve:EXAMPLE.ORG');
  assert.equal(key, 'https://matrix.example.org\n@Alice_Eve:example.org');
});

test('canonicalSessionKey: default ports are dropped, custom ports kept', () => {
  assert.equal(
    canonicalSessionKey('http://hs.example:80', '@a:hs.example'),
    'http://hs.example\n@a:hs.example',
  );
  assert.equal(
    canonicalSessionKey('https://hs.example:443', '@a:hs.example'),
    'https://hs.example\n@a:hs.example',
  );
  assert.equal(
    canonicalSessionKey('https://hs.example:8448', '@a:hs.example'),
    'https://hs.example:8448\n@a:hs.example',
  );
});

test('canonicalSessionKey: trailing slashes and surrounding whitespace are stripped', () => {
  const expected = 'https://hs.example\n@a:hs.example';
  assert.equal(canonicalSessionKey('https://hs.example/', '@a:hs.example'), expected);
  assert.equal(canonicalSessionKey('https://hs.example///', '  @a:hs.example  '), expected);
  assert.equal(canonicalSessionKey('  https://HS.Example  ', '@a:HS.Example'), expected);
});

test('canonicalSessionKey: matches Rust normalize_homeserver and supports ports/IPv6 in user IDs', () => {
  assert.equal(
    canonicalSessionKey('matrix.org', '@alice:example.org:8448'),
    'https://matrix.org\n@alice:example.org:8448',
  );
  assert.equal(
    canonicalSessionKey('https://matrix.org/app?x=1#top', '@Alice:[2001:DB8::1]:8448'),
    'https://matrix.org\n@Alice:[2001:db8::1]:8448',
  );
  assert.equal(
    canonicalSessionKey('https://user:pass@hs.example:443/sub', '@a:hs.example'),
    'https://hs.example\n@a:hs.example',
  );
});

test('canonicalSessionKey: invalid inputs throw', () => {
  for (const [server, user] of [
    ['', '@a:hs.example'], // empty homeserver
    ['ftp://hs.example', '@a:hs.example'], // wrong scheme
    ['not a url', '@a:hs.example'], // unparsable
    ['https://', '@a:hs.example'], // no host
    ['https://hs.example', 'alice'], // bare localpart
    ['https://hs.example', '@:hs.example'], // empty localpart
    ['https://hs.example', '@alice:'], // empty server
    ['https://hs.example', 'alice:hs.example'], // missing leading @
    ['https://hs.example', '@al ice:hs.example'], // whitespace
  ]) {
    assert.throws(() => canonicalSessionKey(server, user), undefined, `${server} / ${user}`);
  }
});

test('RUST_STAGE1_CAPABILITIES: stage 1 covers login, restore, sync, rooms and messages only', () => {
  assert.equal(RUST_STAGE1_CAPABILITIES.kind, 'rust');
  assert.equal(RUST_STAGE1_CAPABILITIES.login, true);
  assert.equal(RUST_STAGE1_CAPABILITIES.restore, true);
  assert.equal(RUST_STAGE1_CAPABILITIES.sync, true);
  assert.equal(RUST_STAGE1_CAPABILITIES.rooms, true);
  assert.equal(RUST_STAGE1_CAPABILITIES.messages, true);
  assert.equal(RUST_STAGE1_CAPABILITIES.media, false);
  assert.equal(RUST_STAGE1_CAPABILITIES.calls, false);
  assert.equal(RUST_STAGE1_CAPABILITIES.sso, false);
  assert.equal(RUST_STAGE1_CAPABILITIES.recovery, false);
  assert.equal(RUST_STAGE1_CAPABILITIES.history, false);
});
