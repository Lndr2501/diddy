// The page tells the Electron shell from the Tauri shell by `window.__DIDDY_SHELL__` (set by
// electron/preload.cjs), not by the operating system: on macOS both exist. Hardware-free.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/app/plugins/tauri.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
}).outputText;

const load = (window, platform) => {
  const exports = {};
  vm.runInNewContext(compiled, { exports, window, navigator: { platform }, Uint8Array, TextEncoder });
  return exports;
};
const shell = ({ platform, electron = false, invoke = true }) => {
  const window = {};
  if (invoke) window.__TAURI_INTERNALS__ = { invoke: async () => null };
  if (electron) window.__DIDDY_SHELL__ = 'electron';
  return load(window, platform);
};

test('only the exact value "electron" marks the Electron shell', () => {
  assert.equal(shell({ platform: 'MacIntel', electron: true }).isElectronShell(), true);
  assert.equal(shell({ platform: 'MacIntel' }).isElectronShell(), false);
  assert.equal(load({ __DIDDY_SHELL__: 'tauri' }, 'MacIntel').isElectronShell(), false);
});

test('the Tauri macOS shell is a Mac with commands and without the Electron marker', () => {
  assert.equal(shell({ platform: 'MacIntel' }).isTauriMacShell(), true);
  // Electron on the same Mac: its commands exist, the Tauri plugins and title bar do not
  assert.equal(shell({ platform: 'MacIntel', electron: true }).isTauriMacShell(), false);
  assert.equal(shell({ platform: 'Linux x86_64', electron: true }).isTauriMacShell(), false);
  assert.equal(shell({ platform: 'Win32', electron: true }).isTauriMacShell(), false);
  // a plain browser on a Mac has no shell at all
  assert.equal(shell({ platform: 'MacIntel', invoke: false }).isTauriMacShell(), false);
});

test('the Tauri save dialog is offered in the Tauri macOS shell only', () => {
  assert.equal(shell({ platform: 'MacIntel' }).canSaveWithDialog(), true);
  assert.equal(shell({ platform: 'MacIntel', electron: true }).canSaveWithDialog(), false);
  assert.equal(shell({ platform: 'Linux x86_64', electron: true }).canSaveWithDialog(), false);
});

test('call sites that need the Electron commands skip the Tauri macOS shell only', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '../src/app', file), 'utf8');
  for (const file of [
    'i18n.ts',
    'components/CallEmbedProvider.tsx',
    'components/AgentVoiceSync.tsx',
    'plugins/systemHotkey.ts',
    'features/settings/general/AgentVoiceSettings.tsx',
    'features/settings/general/PushToTalkSettings.tsx',
  ]) {
    assert.match(read(file), /isTauriMacShell\(\)/, file);
    assert.doesNotMatch(read(file), /canInvoke\(\) \|\| isMacOS\(\)/, file);
  }
  assert.match(read('components/titlebar/TitleBar.tsx'), /isTauriMacShell\(\)/);
});
