// Run from electron/: node --test tests/*.test.cjs
// The macOS (darwin) support of the Electron shell, with Electron faked: folders, Dock icon, the
// system-sound support check, the application menu, packaging. The Core Audio helper itself is
// compiled and exercised on a Mac (native/macos-audio, `--probe`).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const paths = require('../lib/paths.cjs');
const { createAppIcons } = require('../lib/appIcon.cjs');
const { systemAudioSupport, helperName, DARWIN_MIN_MAJOR, DARWIN_MIN_MINOR } = require('../lib/systemAudio.cjs');
const { buildMacMenuTemplate } = require('../lib/macMenu.cjs');

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..');
// The Nix check phase only sees electron/: checks that read the rest of the repo skip there.
const fullCheckout = fs.existsSync(path.join(REPO, 'cinny/src')) && fs.existsSync(path.join(REPO, 'src-tauri'));
const needsCheckout = fullCheckout ? {} : { skip: 'needs the full repository' };

// ---- folders ---------------------------------------------------------------------------------

test('macOS folders: the Tauri config folder is shared, Chromium data and the log go where they belong', () => {
  const env = { HOME: '/Users/luis', XDG_CONFIG_HOME: '/ignored' };
  assert.equal(paths.configDir(env, 'darwin'), '/Users/luis/Library/Application Support/app.diddy.desktop');
  assert.equal(paths.browserDataDir(env, 'darwin'), '/Users/luis/Library/Application Support/app.diddy.desktop/electron');
  assert.equal(paths.logDir(env, 'darwin'), '/Users/luis/Library/Logs/Diddy');
  // Linux and Windows are unchanged
  assert.equal(paths.configDir({ HOME: '/home/a' }, 'linux'), '/home/a/.config/app.diddy.desktop');
  assert.equal(paths.logDir({ HOME: '/home/a' }, 'linux'), '/home/a/.local/state/diddy');
});

test('macOS log folder is the one the Tauri build writes to', needsCheckout, () => {
  const diag = fs.readFileSync(path.join(REPO, 'src-tauri/src/diag.rs'), 'utf8');
  assert.ok(diag.includes('Library/Logs/Diddy'));
  assert.equal(paths.IDENTIFIER, JSON.parse(fs.readFileSync(path.join(REPO, 'src-tauri/tauri.conf.json'), 'utf8')).identifier);
});

// ---- Dock icon -------------------------------------------------------------------------------

const dockFixture = ({ missing = [] } = {}) => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'diddy-mac-'));
  const docked = [];
  const windowIcons = [];
  const windows = new Map([['main', { setIcon: (image) => windowIcons.push(image), isDestroyed: () => false }]]);
  const icons = createAppIcons({
    iconsDir: '/icons',
    configDir: () => config,
    nativeImage: {
      createFromPath: (file) => ({ file, isEmpty: () => missing.some((name) => file.endsWith(`${name}.png`)) }),
    },
    windows,
    setDockIcon: (image) => docked.push(path.basename(image.file)),
    log: () => {},
  });
  return { config, docked, windowIcons, icons };
};

test('Dock icon: the macOS variant of the choice goes to the Dock, windows get none', () => {
  const { config, docked, windowIcons, icons } = dockFixture();
  assert.equal(icons.forNewWindow(), undefined);
  icons.set('blue', true);
  assert.deepEqual(docked, ['blue-mac.png']);
  assert.deepEqual(windowIcons, []);
  assert.equal(fs.readFileSync(path.join(config, 'app-icon'), 'utf8'), 'blue');
});

test('Dock icon: the saved choice is applied at start, nothing saved keeps the bundle icon', () => {
  const { config, docked, icons } = dockFixture();
  assert.equal(icons.applySaved(), false);
  assert.deepEqual(docked, []);
  fs.writeFileSync(path.join(config, 'app-icon'), 'halloween\n');
  assert.equal(icons.applySaved(), true);
  assert.deepEqual(docked, ['halloween-mac.png']);
});

test('Dock icon: falls back to the plain icon when the -mac file is missing', () => {
  const { docked, icons } = dockFixture({ missing: ['pink-mac'] });
  icons.set('pink', false);
  assert.deepEqual(docked, ['pink.png']);
});

test('without a Dock the icon goes to the windows as before, and applySaved does nothing', () => {
  const set = [];
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'diddy-lin-'));
  fs.writeFileSync(path.join(config, 'app-icon'), 'blue');
  const icons = createAppIcons({
    iconsDir: '/icons',
    configDir: () => config,
    nativeImage: { createFromPath: (file) => ({ file, isEmpty: () => false }) },
    windows: new Map([['main', { setIcon: (image) => set.push(path.basename(image.file)) }]]),
  });
  assert.equal(icons.applySaved(), false);
  icons.set('blue', false);
  assert.deepEqual(set, ['blue.png']);
});

test('every Dock icon variant exists', needsCheckout, () => {
  const { ICON_IDS } = require('../lib/appIcon.cjs');
  for (const id of ICON_IDS) assert.ok(fs.existsSync(path.join(REPO, 'src-tauri/app-icons', `${id}-mac.png`)), id);
});

// ---- system sound ----------------------------------------------------------------------------

test('system sound on macOS: Darwin 23.2 (macOS 14.2) and newer with the helper', () => {
  assert.equal(DARWIN_MIN_MAJOR, 23);
  assert.equal(DARWIN_MIN_MINOR, 2);
  for (const release of ['23.2.0', '23.6.0', '24.0.0', '24.5.0', '25.0.0', '26.1.0']) {
    assert.deepEqual(systemAudioSupport({ platform: 'darwin', release }), { available: true }, release);
  }
  for (const release of ['23.1.0', '23.0.0', '22.6.0', '21.6.0', '', 'garbage', '23']) {
    const support = systemAudioSupport({ platform: 'darwin', release });
    assert.equal(support.available, false, release);
    assert.equal(support.reason, 'Needs macOS 14.2 or later to share system sound.', release);
  }
  const missing = systemAudioSupport({ platform: 'darwin', release: '24.0.0', helperExists: () => false });
  assert.deepEqual(missing, { available: false, reason: 'The system sound helper is missing from this installation. Reinstall Diddy.' });
  assert.equal(helperName('darwin'), 'diddy-system-audio');
});

// ---- menu ------------------------------------------------------------------------------------

test('macOS menu: app, edit, view and window menus with the roles the keyboard needs', () => {
  const template = buildMacMenuTemplate('Diddy');
  assert.deepEqual(template.map((menu) => menu.label), ['Diddy', 'Edit', 'View', 'Window']);
  const roles = (label) => template.find((menu) => menu.label === label).submenu.map((item) => item.role).filter(Boolean);
  for (const role of ['about', 'hide', 'hideOthers', 'unhide', 'quit']) assert.ok(roles('Diddy').includes(role), role);
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) assert.ok(roles('Edit').includes(role), role);
  for (const role of ['reload', 'toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen']) assert.ok(roles('View').includes(role), role);
  for (const role of ['minimize', 'zoom', 'close']) assert.ok(roles('Window').includes(role), role);
  assert.equal(template[0].submenu.find((item) => item.role === 'quit').label, 'Quit Diddy');
});

// ---- packaging and wiring ---------------------------------------------------------------------

test('packaging: macOS targets, usage strings, entitlements and the helper are configured', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const mac = pkg.build.mac;
  assert.equal(mac.category, 'public.app-category.social-networking');
  assert.equal(mac.hardenedRuntime, true);
  assert.equal(mac.icon, '../src-tauri/icons/icon.icns');
  assert.equal(mac.artifactName, 'Diddy_${version}_${arch}.${ext}');
  assert.deepEqual(mac.target.map((t) => [t.target, t.arch]), [['dmg', ['arm64', 'x64']], ['zip', ['arm64', 'x64']]]);
  for (const key of ['NSMicrophoneUsageDescription', 'NSCameraUsageDescription', 'NSAudioCaptureUsageDescription']) {
    assert.ok(mac.extendInfo[key]?.length > 10, key);
  }
  assert.ok(mac.extraResources.some(({ from, to }) => (
    from === 'native/bin/diddy-system-audio' && to === 'diddy-system-audio'
  )));
  assert.equal(pkg.scripts['build:audio:mac'], 'node native/build-macos-audio.cjs');
  assert.match(pkg.scripts['dist:mac'], /npm run build:audio:mac && electron-builder --mac --publish never$/);
  const entitlements = fs.readFileSync(path.join(ROOT, mac.entitlements), 'utf8');
  for (const key of ['com.apple.security.cs.allow-jit', 'com.apple.security.device.audio-input', 'com.apple.security.device.camera']) {
    assert.ok(entitlements.includes(key), key);
  }
  for (const relaxed of ['com.apple.security.cs.allow-unsigned-executable-memory', 'com.apple.security.cs.disable-library-validation']) {
    assert.ok(!entitlements.includes(relaxed), `entitlements should not include ${relaxed}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'native/build-macos-audio.cjs')));
  assert.ok(fs.existsSync(path.join(ROOT, 'native/macos-audio/Cargo.lock')));
});

test('packaging: the usage strings match the Tauri build and the icon exists', needsCheckout, () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const plist = fs.readFileSync(path.join(REPO, 'src-tauri/Info.plist'), 'utf8');
  for (const [key, text] of Object.entries(pkg.build.mac.extendInfo)) {
    assert.ok(plist.includes(`<key>${key}</key>`) && plist.includes(text), key);
  }
  assert.ok(fs.existsSync(path.join(ROOT, pkg.build.mac.icon)));
});

test('main.cjs keeps the app alive without windows on macOS and reopens one on activate', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.cjs'), 'utf8');
  assert.match(main, /window-all-closed', \(\) => \{ if \(process\.platform !== 'darwin'\) app\.quit\(\); \}/);
  assert.match(main, /app\.on\('activate'/);
  assert.ok(
    main.indexOf("app.on('activate'") > main.indexOf("createClientWindow('main')"),
    'activate handler must be registered after static server start and initial main window'
  );
  assert.match(main, /process\.platform === 'darwin' \? Menu\.buildFromTemplate\(buildMacMenuTemplate/);
  assert.match(main, /setDockIcon: process\.platform === 'darwin'/);
});

test('the preload marks the shell as Electron for the page', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'preload.cjs'), 'utf8');
  assert.match(preload, /exposeInMainWorld\('__DIDDY_SHELL__', 'electron'\)/);
});

test('macOS: no Linux hotkey helper is looked for and Electron globalShortcut is the path', () => {
  const { sessionKind, planPaths, describeGlobal } = require('../lib/globalHotkey.cjs');
  // a Mac session has neither DISPLAY nor WAYLAND_DISPLAY
  const session = sessionKind({ HOME: '/Users/luis' });
  assert.equal(session, 'unknown');
  const global = describeGlobal({ code: 'KeyK', ctrl: true, alt: false, shift: false, meta: false });
  assert.deepEqual(planPaths({ session, global, helperAvailable: false, globalShortcutAvailable: true }), ['x11']);
});
