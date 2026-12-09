/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Settings > Notifications on the native backend: keyword input is trimmed and a keyword becomes a
// content rule whose id and pattern are the keyword, like the JS shell creates it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const load = (file) => {
  const source = fs.readFileSync(path.join(__dirname, '../src/client', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  // eslint-disable-next-line no-new-func -- test helper: evaluates the transpiled module
  new Function('exports', 'require', outputText)(exports, require);
  return exports;
};
const { keywordFromInput, keywordRuleBody } = load('nativePushRules.ts');

test('a keyword is trimmed and blank input is no keyword', () => {
  assert.equal(keywordFromInput('  diddy  '), 'diddy');
  assert.equal(keywordFromInput('   '), undefined);
  assert.equal(keywordFromInput(''), undefined);
});

test('a keyword rule matches the keyword and carries the notify actions', () => {
  const actions = [
    'notify',
    { set_tweak: 'highlight', value: true },
  ];
  assert.deepEqual(keywordRuleBody('diddy', actions), {
    rule_id: 'diddy',
    enabled: true,
    default: false,
    pattern: 'diddy',
    actions,
  });
});
