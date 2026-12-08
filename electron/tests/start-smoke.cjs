// Starts the packaged app and checks that the window comes up with Diddy's page, the desktop API and
// the log in the platform's folder. No accounts, no network. Used for the Windows installer build:
//   node electron/tests/start-smoke.cjs electron/dist/win-unpacked/Diddy.exe
// (further arguments go to the app, e.g. `node_modules/.bin/electron . --no-sandbox` while developing)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { systemAudioSupport } = require('../lib/systemAudio.cjs');
const { logDir } = require('../lib/paths.cjs');
// The Windows job installs only playwright-core (NODE_PATH); elsewhere the frontend's copy is used.
const { chromium } = (() => {
  try {
    return require('playwright-core');
  } catch {
    return require('../../cinny/node_modules/playwright');
  }
})();

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diddy-start-'));
  // Use private paths on Linux and Windows. The macOS job runs on a fresh CI runner.
  const env = {
    ...process.env,
    APPDATA: path.join(dir, 'roaming'),
    LOCALAPPDATA: path.join(dir, 'local'),
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    XDG_DATA_HOME: path.join(dir, 'data'),
    XDG_STATE_HOME: path.join(dir, 'state'),
  };
  // Verify that the application resolves the binary from its own resources.
  delete env.DIDDY_BACKEND_HELPER;
  const app = spawn(path.resolve(process.argv[2]), [...process.argv.slice(3), '--remote-debugging-port=0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let browser;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(new Error(`Electron startup: ${log.slice(-2000)}`)), 60000);
      app.stderr.on('data', (data) => {
        log += data;
        const match = log.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      app.once('error', reject);
      app.once('exit', (code) => reject(new Error(`Electron exited with ${code}: ${log.slice(-2000)}`)));
    });
    browser = await chromium.connectOverCDP(endpoint);
    const context = browser.contexts()[0];
    context.setDefaultTimeout(60000);
    const page = context.pages()[0] ?? (await context.waitForEvent('page'));
    await page.waitForURL('http://localhost:44548/**');
    await page.waitForFunction(() => !!document.getElementById('root')?.childElementCount);
    const shell = await page.evaluate(() => ({
      invoke: typeof window.__TAURI_INTERNALS__?.invoke === 'function',
      systemAudio: !!window.__DIDDY_SYS_AUDIO__,
      systemAudioUnavailable: window.__DIDDY_SYS_AUDIO_UNAVAILABLE__ ?? null,
    }));
    assert.ok(shell.invoke, 'the desktop API is missing');
    const backendStatus = await page.evaluate(async () => {
      try {
        await window.__TAURI_INTERNALS__.invoke('backend_whoami');
        return 'unexpected session';
      } catch (error) {
        return String(error);
      }
    });
    assert.match(backendStatus, /backend not started$/, 'the packaged sidecar answers before login');
    // the system-audio bridge exists where its helper is shipped: Linux, and Windows 10 2004+ (process
    // loopback). Older Windows gets only the reason, so the page shows the option greyed out.
    const expectAudio = systemAudioSupport({ release: os.release() }).available;
    assert.equal(shell.systemAudio, expectAudio, `system audio bridge on ${process.platform} ${os.release()}`);
    if (process.platform === 'win32') assert.equal(shell.systemAudioUnavailable === null, expectAudio);
    // Windows: the packaged helper really starts a process loopback capture for the app's own process
    // tree (READY), then stops. Linux checks its helper against real sound servers (native-audio.py).
    if (process.platform === 'win32' && expectAudio) {
      const capture = await page.evaluate(async () => {
        const bridge = window.__DIDDY_SYS_AUDIO__;
        const id = await bridge.start();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await bridge.stop(id);
        return id;
      });
      assert.equal(typeof capture, 'string');
      console.log('start smoke: system audio capture started and stopped');
    }
    const logFile = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('log_path'));
    const expected = path.join(logDir(env), 'app.log');
    assert.equal(logFile, expected);
    assert.match(fs.readFileSync(logFile, 'utf8'), new RegExp(`started \\(${process.platform} `));
    console.log(`start smoke ok: ${await page.title()} ${page.url()} log=${logFile}`);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
  }
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
