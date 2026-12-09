/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Interactive device verification on the native backend: which flow the dialog shows and what it
// asks of the user at each phase (src/client/nativeVerification.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../src/client/nativeVerification.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});
const loaded = {};
// eslint-disable-next-line no-new-func -- test helper: evaluates the transpiled module
new Function("exports", "require", outputText)(loaded, require);
const { applyVerificationUpdates, flowToShow, verificationStep, isFinished } = loaded;

const flow = (flowId, phase, extra) => ({
  flowId,
  userId: '@a:hs',
  isSelf: true,
  initiatedByMe: false,
  phase,
  ...extra,
});

test('an update replaces the flow with the same ID and new flows are appended', () => {
  let flows = applyVerificationUpdates([], [flow('a', 'requested')]);
  flows = applyVerificationUpdates(flows, [flow('b', 'requested'), flow('a', 'ready')]);
  assert.deepEqual(
    flows.map((f) => [f.flowId, f.phase]),
    [
      ['a', 'ready'],
      ['b', 'requested'],
    ]
  );
});

test('verification of other people is not shown', () => {
  assert.deepEqual(applyVerificationUpdates([], [flow('x', 'requested', { isSelf: false })]), []);
});

test('the newest running flow is shown, a finished one stays until it is dismissed', () => {
  const none = new Set();
  const flows = [flow('old', 'done'), flow('mid', 'started'), flow('new', 'requested')];
  assert.equal(flowToShow(flows, none).flowId, 'new');
  assert.equal(flowToShow(flows, new Set(['new'])).flowId, 'mid');
  assert.equal(flowToShow([flow('old', 'done')], none).flowId, 'old');
  assert.equal(flowToShow([flow('old', 'done')], new Set(['old'])), undefined);
  assert.equal(flowToShow([], none), undefined);
  assert.equal(isFinished(flow('c', 'cancelled')), true);
  assert.equal(isFinished(flow('c', 'ready')), false);
});

test('the step follows the phase and who asked', () => {
  const step = (phase, initiatedByMe, extra) => verificationStep(flow('f', phase, { initiatedByMe, ...extra }));
  assert.equal(step('requested', true), 'wait_for_accept');
  assert.equal(step('requested', false), 'accept');
  assert.equal(step('ready', true), 'starting');
  assert.equal(step('ready', false), 'wait_for_start');
  assert.equal(step('started', true), 'waiting');
  assert.equal(step('started', true, { emojis: [] }), 'waiting');
  assert.equal(step('started', false, { emojis: [['🐶', 'Dog']] }), 'compare');
  assert.equal(step('done', false), 'done');
  assert.equal(step('cancelled', false), 'cancelled');
});
