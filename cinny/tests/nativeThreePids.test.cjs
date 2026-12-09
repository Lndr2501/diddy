/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Email notifications on the native backend follow the JS shell: the email pusher of one of the
// account's addresses is on, and turning it on or off sends the same pusher body.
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
const { emailNotificationState, emailPusherRequest, emailAddressesOf } = load('nativeThreePids.ts');

const email = { medium: 'email', address: 'a@example.org' };
const phone = { medium: 'msisdn', address: '+100' };
const emailPusher = { pushkey: 'a@example.org', kind: 'email', app_id: 'm.email' };

test('only email 3PIDs count as addresses', () => {
  assert.deepEqual(emailAddressesOf([phone, email]), ['a@example.org']);
});

test('no email on the account means nothing to switch', () => {
  assert.deepEqual(emailNotificationState([phone], [emailPusher]), { enabled: false });
});

test('an email with an email pusher is on, one without is off', () => {
  assert.deepEqual(emailNotificationState([email], [emailPusher]), {
    enabled: true,
    email: 'a@example.org',
  });
  assert.deepEqual(emailNotificationState([email], []), {
    enabled: false,
    email: 'a@example.org',
  });
});

test('a pusher for another address or app does not turn the switch on', () => {
  const other = { pushkey: 'b@example.org', kind: 'email', app_id: 'm.email' };
  const webPush = { pushkey: 'a@example.org', kind: 'http', app_id: 'app.other' };
  assert.deepEqual(emailNotificationState([email], [other, webPush]), {
    enabled: false,
    email: 'a@example.org',
  });
});

test('the pusher body matches the JS shell, and off removes it', () => {
  assert.deepEqual(emailPusherRequest('a@example.org', true), {
    kind: 'email',
    app_id: 'm.email',
    pushkey: 'a@example.org',
    app_display_name: 'Email Notifications',
    device_display_name: 'a@example.org',
    lang: 'en',
    data: { brand: 'Diddy' },
  });
  assert.deepEqual(emailPusherRequest('a@example.org', false), {
    pushkey: 'a@example.org',
    app_id: 'm.email',
    kind: null,
  });
});
