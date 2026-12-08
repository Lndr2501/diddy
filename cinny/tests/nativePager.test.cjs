/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The paged query of search and public rooms (src/client/nativePager.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const file = path.join(__dirname, '../src/client/nativePager.ts');
const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, useDefineForClassFields: false },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod, Set, Promise }, { filename: file });
const { NativePager } = mod;

const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const make = (pages) => {
  const calls = [];
  const pager = new NativePager(
    (token) => { calls.push(token); return pages.shift()(token); },
    (data, page) => [...(data ?? []), ...page.items],
    (page) => page.next
  );
  return { pager, calls };
};

test('pages add up, the token of each answer asks for the next, the last one ends it', async () => {
  const { pager, calls } = make([
    async () => ({ items: [1, 2], next: 't1' }),
    async () => ({ items: [3], next: null }),
  ]);
  assert.equal(pager.getState().status, 'idle');
  await pager.start();
  assert.deepEqual([...pager.getState().data], [1, 2]);
  assert.equal(pager.getState().hasMore, true);
  await pager.more();
  assert.deepEqual([...pager.getState().data], [1, 2, 3]);
  assert.equal(pager.getState().hasMore, false);
  await pager.more();
  assert.deepEqual(calls, [null, 't1']);
});

test('more while a page is out asks once', async () => {
  const second = deferred();
  const { pager, calls } = make([async () => ({ items: [1], next: 't1' }), () => second.promise]);
  await pager.start();
  const one = pager.more();
  const two = pager.more();
  assert.equal(pager.getState().status, 'loadingMore');
  second.resolve({ items: [2], next: null });
  await Promise.all([one, two]);
  assert.deepEqual(calls, [null, 't1']);
  assert.deepEqual([...pager.getState().data], [1, 2]);
});

test('a query that was replaced never writes its answer', async () => {
  const slow = deferred();
  const { pager } = make([() => slow.promise, async () => ({ items: ['new'], next: null })]);
  const first = pager.start();
  await pager.start();
  slow.resolve({ items: ['old'], next: 'x' });
  await first;
  assert.deepEqual([...pager.getState().data], ['new']);
  assert.equal(pager.getState().hasMore, false);
});

test('a failed first page is an error; a failed later page keeps the data and can be retried', async () => {
  const { pager } = make([async () => { throw new Error('down'); }]);
  await pager.start();
  assert.equal(pager.getState().status, 'error');
  assert.equal(pager.getState().data, undefined);
  assert.equal(pager.getState().hasMore, false);

  let fail = true;
  const again = make([
    async () => ({ items: [1], next: 't1' }),
    async (token) => { if (fail) throw new Error('later'); return { items: [token], next: null }; },
    async (token) => ({ items: [token], next: null }),
  ]);
  await again.pager.start();
  await again.pager.more();
  assert.equal(again.pager.getState().status, 'error');
  assert.deepEqual([...again.pager.getState().data], [1]);
  assert.equal(again.pager.getState().hasMore, true);
  fail = false;
  await again.pager.more();
  assert.deepEqual([...again.pager.getState().data], [1, 't1']);
  assert.equal(again.calls[2], 't1');
});

test('a disposed pager is silent', async () => {
  const slow = deferred();
  const { pager } = make([() => slow.promise]);
  let notified = 0;
  pager.subscribe(() => { notified += 1; });
  const run = pager.start();
  const before = notified;
  pager.dispose();
  slow.resolve({ items: [1], next: null });
  await run;
  assert.equal(notified, before);
  assert.equal(pager.getState().status, 'loading');
});
