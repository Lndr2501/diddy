// Builds the macOS system-audio helper into native/bin/diddy-system-audio.
// A universal binary (arm64 + x86_64, joined with lipo) so one helper serves both Electron builds.
// DIDDY_MAC_TARGETS=host builds for this Mac only (faster for local tries); a comma-separated list
// of Rust targets overrides the default.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (process.platform !== 'darwin') {
  console.error('the macOS audio helper is built on macOS (Core Audio and the Apple SDK are needed)');
  process.exit(1);
}

const crate = path.join(__dirname, 'macos-audio');
const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(crate, 'target');
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: crate, stdio: 'inherit', ...options });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

const wanted = process.env.DIDDY_MAC_TARGETS ?? 'aarch64-apple-darwin,x86_64-apple-darwin';
const dest = path.join(__dirname, 'bin');
fs.mkdirSync(dest, { recursive: true });
const output = path.join(dest, 'diddy-system-audio');

if (wanted === 'host') {
  run('cargo', ['build', '--release', '--locked']);
  fs.copyFileSync(path.join(targetDir, 'release', 'diddy-system-audio'), output);
} else {
  const targets = wanted.split(',').map((t) => t.trim()).filter(Boolean);
  const installed = spawnSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' }).stdout ?? '';
  for (const target of targets) {
    if (!installed.split('\n').includes(target)) run('rustup', ['target', 'add', target]);
    run('cargo', ['build', '--release', '--locked', '--target', target]);
  }
  const built = targets.map((target) => path.join(targetDir, target, 'release', 'diddy-system-audio'));
  if (built.length === 1) fs.copyFileSync(built[0], output);
  else run('lipo', ['-create', '-output', output, ...built]);
}
fs.chmodSync(output, 0o755);
console.log('built native/bin/diddy-system-audio');
