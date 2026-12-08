// Builds the Rust backend sidecar (`diddy-backend`, matrix-rust-sdk) from rust-core/ into native/bin.
// Runs cargo inside the crate folder so its lockfile and settings apply. Usage: node native/build-backend.cjs
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { backendBinaryName } = require('../lib/rustBackend.cjs');

const crate = path.join(__dirname, '..', '..', 'rust-core');
if (!fs.existsSync(path.join(crate, 'Cargo.toml'))) {
  console.error(`missing ${crate}/Cargo.toml (the Rust core is not in this source tree)`);
  process.exit(1);
}
const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(crate, 'target');
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: crate, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: targetDir } });
  if (result.error) {
    console.error(`could not run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
};

const cargoArgs = ['build', '--release', '--locked', '--bin', 'diddy-backend'];
const name = backendBinaryName();
const dest = path.join(__dirname, 'bin');
fs.mkdirSync(dest, { recursive: true });
const output = path.join(dest, name);

// Keep the helper native in both arm64 and Intel Electron packages.
const macTargets = process.env.DIDDY_MAC_TARGETS ?? 'aarch64-apple-darwin,x86_64-apple-darwin';
if (process.platform === 'darwin' && macTargets !== 'host') {
  const targets = [...new Set(macTargets.split(',').map((target) => target.trim()).filter(Boolean))];
  if (!targets.length || targets.some((target) => !['aarch64-apple-darwin', 'x86_64-apple-darwin'].includes(target))) {
    console.error('DIDDY_MAC_TARGETS must be host or a list of supported Apple Rust targets');
    process.exit(1);
  }
  run('rustup', ['target', 'add', ...targets]);
  targets.forEach((target) => run('cargo', [...cargoArgs, '--target', target]));
  const binaries = targets.map((target) => path.join(targetDir, target, 'release', name));
  if (binaries.length === 1) fs.copyFileSync(binaries[0], output);
  else run('lipo', ['-create', '-output', output, ...binaries]);
} else {
  run('cargo', cargoArgs);
  fs.copyFileSync(path.join(targetDir, 'release', name), output);
}
if (process.platform !== 'win32') fs.chmodSync(output, 0o755);
console.log(`built native/bin/${name}`);
