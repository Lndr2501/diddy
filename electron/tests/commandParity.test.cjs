// Contract test: every Tauri command (macOS) the page can call must exist in the Electron shell
// (Linux), otherwise the page gets "unknown command" and the feature silently does nothing.
// Reads the sources as text, no Electron needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const libRsPath = path.join(root, 'src-tauri', 'src', 'lib.rs');
// The Nix build only copies electron/ (nix/package.nix shellSrc), so the Rust side is not there.
const libRs = fs.existsSync(libRsPath) ? fs.readFileSync(libRsPath, 'utf8') : undefined;
const skip = libRs === undefined && 'src-tauri/src/lib.rs not in this source tree';
const mainCjs = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
const { BACKEND_COMMANDS } = require('../lib/rustBackend.cjs');

// Only the macOS updater window (cinny/public/updater.html) calls these; Linux has no native updater.
// The backend_* commands (Rust backend, docs/rust-backend.md) exist on both shells: Tauri runs the
// backend in-process, Electron forwards them to the `diddy-backend` sidecar (lib/rustBackend.cjs).
const MACOS_ONLY = new Set([
  'updater_state',
  'updater_action',
  'updater_open_release_page',
]);
// The global agent voice hotkey (#135) is read by the shell only on Linux; on macOS the page never
// calls these (AgentVoiceSync checks isMacOS), the Tauri side reads Fn/F13-F20 by itself.
// set_in_call switches background throttling of the Electron window by call state; Tauri keeps its
// own fixed setting and the page only calls it outside macOS (CallEmbedProvider).
// hotkey_bind is the same for the page's other hotkeys (push-to-talk); hotkey_wait exists on both.
// microphone_access and open_microphone_settings read and open the Windows privacy settings (micProblem.ts
// only calls them on Windows).
const LINUX_ONLY = new Set([
  'agent_voice_bind',
  'agent_voice_hotkey_info',
  'hotkey_bind',
  'set_in_call',
  'set_ui_language',
  'microphone_access',
  'open_microphone_settings',
]);

const tauriCommands = () => {
  const block = /generate_handler!\[([\s\S]*?)\]/.exec(libRs);
  assert.ok(block, 'generate_handler![...] not found in src-tauri/src/lib.rs');
  return block[1]
    .split(',')
    .map((entry) => entry.replace(/\/\/.*$/gm, '').trim())
    .filter(Boolean)
    .map((entry) => entry.split('::').pop());
};

const electronCommands = () => {
  const block = /const commands = \{\n([\s\S]*?)\n\};/.exec(mainCjs);
  assert.ok(block, '`const commands = {...}` not found in electron/main.cjs');
  const named = [...block[1].matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]);
  // The backend commands are spread in from the sidecar's list (lib/rustBackend.cjs).
  const backend = /^ {2}\.\.\.Object\.fromEntries\(BACKEND_COMMANDS\.map/m.test(block[1]) ? BACKEND_COMMANDS : [];
  return [...named, ...backend];
};

// Commands of the native session that only the sidecar serves: Tauri keeps the ten stage-1 backend
// commands, and macOS moves to the Electron shell (#301) instead of growing a second implementation.
const SIDECAR_ONLY = new Set(BACKEND_COMMANDS.filter((name) => libRs && !tauriCommands().includes(name)));
const ELECTRON_NATIVE_COMMANDS = new Set([
  'native_sso_start',
  'native_sso_cancel',
  'native_session_deactivate',
]);

test('the parsers find the command lists', { skip }, () => {
  assert.ok(tauriCommands().length >= 10);
  assert.ok(electronCommands().includes('diag_log'));
});

test('every Tauri command exists in the Electron shell, except the macOS-only updater ones', { skip }, () => {
  const linux = new Set(electronCommands());
  const missing = tauriCommands().filter((name) => !linux.has(name) && !MACOS_ONLY.has(name));
  assert.deepEqual(missing, [], `missing in electron/main.cjs commands: ${missing.join(', ')}`);
});

test('the macOS-only allow-list only names real Tauri commands, and Linux does not fake them', { skip }, () => {
  const tauri = new Set(tauriCommands());
  const linux = new Set(electronCommands());
  for (const name of MACOS_ONLY) {
    assert.ok(tauri.has(name), `${name} is not a Tauri command any more, drop it from the allow-list`);
    assert.ok(!linux.has(name), `${name} exists on Linux, drop it from the allow-list`);
  }
});

test('Electron only adds its documented shell and sidecar commands', { skip }, () => {
  const tauri = new Set(tauriCommands());
  const extra = electronCommands().filter(
    (name) =>
      !tauri.has(name) && !LINUX_ONLY.has(name) && !SIDECAR_ONLY.has(name) && !ELECTRON_NATIVE_COMMANDS.has(name)
  );
  assert.deepEqual(extra, []);
  for (const name of ELECTRON_NATIVE_COMMANDS) assert.ok(electronCommands().includes(name));
});

test('the Linux-only allow-list only names real Electron commands that Tauri does not have', { skip }, () => {
  const tauri = new Set(tauriCommands());
  const linux = new Set(electronCommands());
  for (const name of LINUX_ONLY) {
    assert.ok(linux.has(name), `${name} is not an Electron command any more, drop it from the allow-list`);
    assert.ok(!tauri.has(name), `${name} exists in Tauri now, drop it from the allow-list`);
  }
});
