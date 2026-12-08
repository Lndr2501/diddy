/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The opt-in "Rust backend" boot (issues #317, #302): the persisted setting, which backend a
// window boots with, the fallback to the JS client, the stored native identity, the start screen
// plan and the `useNativeSession()` hook (src/client/nativeBoot.ts, nativeBackend.ts,
// src/app/hooks/useMatrixSession.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const srcDir = path.join(__dirname, '../src');
const find = (name) =>
  [`client/${name}.ts`, `app/hooks/${name}.ts`]
    .map((f) => path.join(srcDir, f))
    .find(fs.existsSync);

/** Loads a src module; `stubs` replace imports by their base name (`tauri`, `rustBackend`, `react`). */
const loadModule = (name, stubs = {}, cache = new Map()) => {
  if (cache.has(name)) return cache.get(name);
  const filename = find(name);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  cache.set(name, exports);
  const req = (id) => {
    const base = path.basename(id);
    if (stubs[base]) return stubs[base];
    if (stubs[id]) return stubs[id];
    return loadModule(base, stubs, cache);
  };
  vm.runInNewContext(
    compiled,
    { exports, require: req, URL, window: stubs.windowObject },
    { filename }
  );
  return exports;
};

const memory = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    data,
  };
};
const boot = loadModule('nativeBoot');
const plain = (value) => JSON.parse(JSON.stringify(value));

test('the setting is off by default, persists, and a broken storage means off', () => {
  const storage = memory();
  assert.equal(boot.readNativeOptIn(storage), false);
  boot.writeNativeOptIn(storage, true);
  assert.equal(storage.getItem(boot.NATIVE_OPT_IN_KEY), '1');
  assert.equal(boot.readNativeOptIn(storage), true);
  boot.writeNativeOptIn(storage, false);
  assert.equal(boot.readNativeOptIn(storage), false);
  assert.equal(storage.data.has(boot.NATIVE_OPT_IN_KEY), false);
  const broken = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
    removeItem: () => {
      throw new Error('denied');
    },
  };
  assert.equal(boot.readNativeOptIn(broken), false);
  assert.doesNotThrow(() => boot.writeNativeOptIn(broken, true));
  assert.equal(boot.readNativeOptIn(undefined), false);
});

test('only the opt-in with a sidecar boots the native session; everything else stays on JS', () => {
  assert.deepEqual(plain(boot.chooseBackend({ optIn: false, sidecar: true })), {
    kind: 'js',
    reason: 'default',
  });
  assert.deepEqual(plain(boot.chooseBackend({ optIn: false, sidecar: false })), {
    kind: 'js',
    reason: 'default',
  });
  assert.deepEqual(plain(boot.chooseBackend({ optIn: true, sidecar: false })), {
    kind: 'js',
    reason: 'no_sidecar',
  });
  assert.deepEqual(plain(boot.chooseBackend({ optIn: true, sidecar: true })), {
    kind: 'rust',
    reason: 'opt_in',
  });
});

test('only the homeserver and user ID are persisted; a damaged entry counts as none', () => {
  const storage = memory();
  assert.equal(boot.readNativeIdentity(storage), undefined);
  boot.writeNativeIdentity(storage, {
    homeserver: 'https://matrix.example.org',
    userId: '@alice:example.org',
    deviceId: 'D',
    password: 'fixture-password',
    recoveryKey: 'fixture-recovery',
    loginToken: 'fixture-token',
  });
  assert.deepEqual(plain(boot.readNativeIdentity(storage)), {
    homeserver: 'https://matrix.example.org',
    userId: '@alice:example.org',
  });
  assert.deepEqual(JSON.parse(storage.getItem(boot.NATIVE_IDENTITY_KEY)), {
    homeserver: 'https://matrix.example.org',
    userId: '@alice:example.org',
  });
  boot.clearNativeIdentity(storage);
  assert.equal(boot.readNativeIdentity(storage), undefined);
  for (const bad of ['{', 'null', '{"homeserver":"x"}', '{"homeserver":"","userId":""}', '[]']) {
    assert.equal(boot.readNativeIdentity(memory({ [boot.NATIVE_IDENTITY_KEY]: bad })), undefined);
  }
});

test('the start screen: unavailable, restore, login as the JS account, blank login', () => {
  assert.deepEqual(plain(boot.planNativeBoot({ available: false, reason: 'not_installed' })), {
    screen: 'unavailable',
    reason: 'not_installed',
  });
  const stored = { homeserver: 'https://matrix.example.org', userId: '@alice:example.org' };
  const js = { userId: '@alice:example.org', baseUrl: 'https://matrix.example.org' };
  assert.deepEqual(plain(boot.planNativeBoot({ available: true, stored, js })), {
    screen: 'restore',
    ...stored,
  });
  // The stored native device wins even over a JS session of another account.
  assert.equal(
    boot.planNativeBoot({
      available: true,
      stored,
      js: { userId: '@bob:example.org', baseUrl: 'https://matrix.example.org' },
    }).screen,
    'restore'
  );
  assert.deepEqual(plain(boot.planNativeBoot({ available: true, js })), {
    screen: 'login',
    homeserver: js.baseUrl,
    userId: js.userId,
    keepJs: true,
  });
  assert.deepEqual(plain(boot.planNativeBoot({ available: true })), {
    screen: 'login',
    keepJs: false,
  });
});

const runtime = ({ stored, sidecar, deactivate }) => {
  const localStorage = memory(stored);
  let reloads = 0;
  const windowObject = {
    localStorage,
    location: {
      reload: () => {
        reloads += 1;
      },
    },
  };
  const module = loadModule('nativeBackend', {
    windowObject,
    tauri: {
      canInvoke: () => sidecar,
      isElectronShell: () => sidecar,
      invoke: async (cmd) => {
        assert.equal(cmd, 'native_session_deactivate');
        await deactivate?.();
      },
    },
    rustBackend: { hasBackend: () => sidecar },
  });
  return { module, localStorage, reloads: () => reloads };
};

test('boot: default is JS; opt-in without a sidecar falls back to JS; opt-in with one is native', () => {
  assert.equal(runtime({ sidecar: true }).module.isNativeBackend(), false);
  const noSidecar = runtime({ sidecar: false, stored: { [boot.NATIVE_OPT_IN_KEY]: '1' } });
  assert.equal(noSidecar.module.isNativeBackend(), false);
  assert.equal(noSidecar.module.bootBackend().reason, 'no_sidecar');
  const on = runtime({ sidecar: true, stored: { [boot.NATIVE_OPT_IN_KEY]: '1' } });
  assert.equal(on.module.isNativeBackend(), true);
});

test('changing the setting takes effect on the next start only', () => {
  const run = runtime({ sidecar: true });
  assert.equal(run.module.isNativeBackend(), false);
  run.module.setNativeOptIn(true);
  assert.equal(run.module.getNativeOptIn(), true);
  assert.equal(run.module.isNativeBackend(), false, 'this window keeps its backend');
  assert.equal(run.reloads(), 0);
});

test('switching back stops sidecar sync before reload and preserves the native identity', async () => {
  const identity = JSON.stringify({ homeserver: 'https://h.example', userId: '@a:h.example' });
  let finishStop;
  const stopped = new Promise((resolve) => { finishStop = resolve; });
  let deactivated = false;
  const run = runtime({
    sidecar: true,
    stored: { [boot.NATIVE_OPT_IN_KEY]: '1', [boot.NATIVE_IDENTITY_KEY]: identity },
    deactivate: async () => {
      deactivated = true;
      assert.equal(run.module.getNativeSession().getState(), 'stopped');
      await stopped;
    },
  });
  assert.equal(run.module.isNativeBackend(), true);
  const leaving = run.module.leaveNativeBackend();
  assert.equal(run.module.getNativeOptIn(), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(deactivated, true);
  assert.equal(run.reloads(), 0);
  finishStop();
  await leaving;
  assert.equal(run.reloads(), 1);
  assert.equal(run.localStorage.getItem(boot.NATIVE_IDENTITY_KEY), identity);
});

test('the window has one native session of kind rust', () => {
  const { module } = runtime({ sidecar: true });
  const session = module.getNativeSession();
  assert.equal(session.kind, 'rust');
  assert.equal(module.getNativeSession(), session);
});

test('useNativeSession returns the instance only when the session is native', () => {
  let current = null;
  const react = {
    createContext: (value) => ({ Provider: {}, value }),
    useContext: () => current,
  };
  const hooks = loadModule('useMatrixSession', { react });
  assert.equal(hooks.useNativeSession(), undefined);
  current = { kind: 'js' };
  assert.equal(hooks.useMatrixSession(), current);
  assert.equal(hooks.useNativeSession(), undefined);
  current = { kind: 'rust' };
  assert.equal(hooks.useNativeSession(), current);
});

const read = (file) => fs.readFileSync(path.join(srcDir, file), 'utf8');

test('the app loads the native router only behind a lazy opt-in boundary', () => {
  const app = read('app/pages/App.tsx');
  const router = read('app/pages/Router.tsx');
  assert.match(app, /lazy\(\(\) => import\('\.\/client\/native\/nativeRouter'\)\)/);
  assert.match(app, /isNativeBackend\(\) \? \([\s\S]*<NativeRouter/);
  assert.doesNotMatch(router, /nativeRouter/);
  assert.match(router, /lazyNamed\(\s*\(\) => import\('\.\.\/features\/room-settings'\)/);
  // ClientRoot (the JS client boot) is untouched by the opt-in.
  assert.ok(
    !/nativeBackend|nativeBoot|useNativeSession/.test(read('app/pages/client/ClientRoot.tsx'))
  );
});

test('the native shell never reaches the JS client and every area has a placeholder', () => {
  const dir = path.join(srcDir, 'app/pages/client/native');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.tsx'));
  assert.ok(files.length >= 4);
  files.forEach((name) => {
    const text = fs
      .readFileSync(path.join(dir, name), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/useMatrixClient|MatrixClientProvider|initMatrix|startClient/.test(text), name);
  });
  const routes = read('app/pages/client/native/nativeRoutes.tsx');
  ['HOME_PATH', 'DIRECT_PATH', 'SPACE_PATH', 'EXPLORE_PATH', 'INBOX_PATH', 'CREATE_PATH'].forEach(
    (path_) => assert.ok(routes.includes(`below(${path_})`), path_)
  );
  assert.ok(routes.includes('path="*"'), 'unknown paths show a placeholder too');
  assert.ok(routes.includes('NativeUnavailable'));
  assert.ok(read('app/pages/client/native/NativeUnavailable.tsx').includes('leaveNativeBackend'));
});

test('the setting is offered only where the sidecar exists', () => {
  const setting = read('app/features/settings/developer-tools/RustBackendSetting.tsx');
  assert.match(setting, /probe\(\).*support/s);
  assert.match(setting, /if \(!available\) return null/);
  assert.ok(
    read('app/features/settings/developer-tools/DevelopTools.tsx').includes(
      '<RustBackendSetting />'
    )
  );
});


test('a saved soft logout goes straight to existing-device authentication on restart', () => {
  const storage = memory();
  const identity = { homeserver: 'https://hs', userId: '@a:hs' };
  boot.writeNativeIdentity(storage, { ...identity, reauth: true });
  assert.deepEqual(plain(boot.planNativeBoot({ available: true, stored: boot.readNativeIdentity(storage) })), {
    screen: 'reauthenticate',
    ...identity,
  });
  boot.writeNativeIdentity(storage, identity);
  assert.deepEqual(plain(boot.planNativeBoot({ available: true, stored: boot.readNativeIdentity(storage) })), {
    screen: 'restore',
    ...identity,
  });
});
