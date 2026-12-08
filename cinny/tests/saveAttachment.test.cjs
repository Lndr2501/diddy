// #265: in the macOS app, FileSaver can navigate the whole WKWebView to a blob URL. That replaces
// the running app, so Matrix sync and a running call drop ("connection lost" after a download).
// Downloads go through saveAttachment, which uses the system "Save as" window there instead.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const srcRoot = path.join(__dirname, '../src');

const sourceFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

// These two only call FileSaver after `!canSaveWithDialog()` and use the dialog otherwise.
const guarded = new Set([
  'app/features/settings/general/LanguageSettings.tsx',
  'app/features/settings/diddy/DiddyProfileSettings.tsx',
]);

test('only saveAttachment and dialog-guarded exports use FileSaver', () => {
  const users = sourceFiles(srcRoot)
    .filter((file) => /from 'file-saver'/.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(srcRoot, file).split(path.sep).join('/'));
  const unexpected = users.filter((rel) => rel !== 'app/utils/saveAttachment.ts' && !guarded.has(rel));
  assert.deepEqual(unexpected, []);
  guarded.forEach((rel) => {
    const code = fs.readFileSync(path.join(srcRoot, rel), 'utf8');
    assert.match(code, /if \(!canSaveWithDialog\(\)\) \{[^}]*FileSaver\.saveAs/, rel);
  });
});

function load(dialog) {
  const file = path.join(srcRoot, 'app/utils/saveAttachment.ts');
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
  }).outputText;
  const calls = [];
  const modules = {
    'file-saver': { default: { saveAs: (blob, name) => calls.push(['fileSaver', name]) } },
    '../plugins/tauri': {
      canSaveWithDialog: () => dialog,
      saveFileAs: async (name) => calls.push(['dialog', name]),
    },
  };
  const exports = {};
  vm.runInNewContext(code, { exports, require: (id) => modules[id] });
  return { saveAttachment: exports.saveAttachment, calls };
}

test('the macOS app saves with the system dialog, never with FileSaver', async () => {
  const env = load(true);
  await env.saveAttachment({}, 'photo.png');
  assert.deepEqual(env.calls, [['dialog', 'photo.png']]);
});

test('browsers and the Electron shell use the normal download', async () => {
  const env = load(false);
  await env.saveAttachment({}, 'notes.txt');
  assert.deepEqual(env.calls, [['fileSaver', 'notes.txt']]);
});

test('a sender-chosen name only suggests a file name, no folder', async () => {
  const env = load(true);
  await env.saveAttachment({}, '../../Library/evil\u0007.sh');
  await env.saveAttachment({}, 'C:\\Users\\x\\..');
  await env.saveAttachment({}, '');
  assert.deepEqual(
    env.calls.map(([, name]) => name),
    ['evil.sh', 'download', 'download']
  );
});
