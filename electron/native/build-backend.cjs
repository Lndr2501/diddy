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
const target = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(crate, 'target');
const built = spawnSync('cargo', ['build', '--release', '--locked', '--bin', 'diddy-backend'], {
  cwd: crate,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (built.status !== 0) process.exit(built.status ?? 1);
const name = backendBinaryName();
const builtFile = path.join(target, 'release', name);
if (!fs.existsSync(builtFile)) {
  console.error(`missing ${builtFile}`);
  process.exit(1);
}
const dest = path.join(__dirname, 'bin');
fs.mkdirSync(dest, { recursive: true });
fs.copyFileSync(builtFile, path.join(dest, name));
console.log(`built native/bin/${name}`);
