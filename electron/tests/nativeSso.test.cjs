const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { createNativeSso } = require('../lib/nativeSso.cjs');

function setup(options = {}) {
  const browser = new EventEmitter();
  const sender = new EventEmitter();
  const sso = createNativeSso({
    openExternal: (url) => browser.emit('open', new URL(url)),
    ...options,
  });
  return { browser, sender, sso };
}

function withQuery(callback, params) {
  const url = new URL(callback);
  url.search = new URLSearchParams(params);
  return url;
}

test('system browser SSO accepts one return at its loopback callback without echoing the token', async () => {
  const { browser, sender, sso } = setup();
  const opened = once(browser, 'open');
  const result = sso.start(sender, {
    homeserver: 'https://matrix.example.org',
    provider: 'corp/idp',
  });
  const [url] = await opened;
  assert.equal(url.origin, 'https://matrix.example.org');
  assert.equal(url.pathname, '/_matrix/client/v3/login/sso/redirect/corp%2Fidp');
  assert.equal(url.searchParams.get('action'), 'login');
  const callback = new URL(url.searchParams.get('redirectUrl'));
  assert.equal(callback.hostname, '127.0.0.1');

  const secret = 'fixture+sso=token';
  const tokenUrl = withQuery(callback, { loginToken: secret });
  const wrongPath = new URL('/diddy-sso/wrong', tokenUrl);
  wrongPath.search = tokenUrl.search;
  assert.equal((await fetch(wrongPath)).status, 404);
  assert.equal((await fetch(tokenUrl, { method: 'HEAD' })).status, 404);
  const wrongHostStatus = await new Promise((resolve, reject) => {
    http.get(tokenUrl, { headers: { Host: 'wrong.example' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(wrongHostStatus, 404);
  const duplicate = withQuery(callback, [['loginToken', secret], ['loginToken', 'duplicate']]);
  assert.equal((await fetch(duplicate)).status, 400);
  const response = await fetch(tokenUrl);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.match(body, /history\.replaceState/);
  assert.ok(!body.includes(secret));
  assert.equal(await result, secret);
  assert.equal(sender.listenerCount('destroyed'), 0);
  await assert.rejects(fetch(tokenUrl));
});

test('cancelling makes an old callback unusable and allows the next attempt', async () => {
  const { browser, sender, sso } = setup();
  let opened = once(browser, 'open');
  const first = sso.start(sender, { homeserver: 'https://matrix.example.org' });
  const [firstUrl] = await opened;
  const firstCallback = withQuery(firstUrl.searchParams.get('redirectUrl'), { loginToken: 'stale' });
  sso.cancel(sender);
  assert.equal(await first, null);
  await assert.rejects(fetch(firstCallback));

  opened = once(browser, 'open');
  const next = sso.start(sender, { homeserver: 'https://matrix.example.org' });
  const [nextUrl] = await opened;
  assert.equal(nextUrl.pathname, '/_matrix/client/v3/login/sso/redirect');
  assert.notEqual(new URL(nextUrl.searchParams.get('redirectUrl')).pathname, firstCallback.pathname);
  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(sender.listenerCount('destroyed'), 1);
  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(await next, null);
});

test('releasing an SSO listener never exposes an external-launch error', async () => {
  const secret = 'fixture-secret-in-launch-error';
  const { sender, sso } = setup({ openExternal: () => { throw new Error(secret); } });
  await assert.rejects(sso.start(sender, { homeserver: 'https://matrix.example.org' }), {
    message: 'Could not open browser sign-in',
  });
  assert.equal(sender.listenerCount('destroyed'), 0);
});
