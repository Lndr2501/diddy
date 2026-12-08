const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');
const { isSsoStart } = require('./ssoWindow.cjs');

const LOOPBACK = '127.0.0.1';
const CLEAR_CALLBACK_URL = "history.replaceState(null, '', '/');";
const SCRIPT_HASH = createHash('sha256').update(CLEAR_CALLBACK_URL).digest('base64');
const PAGE = `<!doctype html><meta charset="utf-8"><title>Diddy</title>
<script>${CLEAR_CALLBACK_URL}</script>
<p>Return to Diddy to finish signing in.</p><p>Kehre zu Diddy zurück, um die Anmeldung abzuschließen.</p>`;

// Use the same Matrix redirect and login action as the standard login. The system browser returns
// to a loopback listener instead of navigating Diddy's window to a URL containing the login token.
function makeSsoUrl(homeserver, provider, callback) {
  const url = new URL(homeserver);
  const local = ['localhost', LOOPBACK, '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
    url.username || url.password || url.search || url.hash
  ) throw new Error('Invalid SSO homeserver');
  if (provider !== undefined && (typeof provider !== 'string' || !provider || /^\.{1,2}$/.test(provider))) {
    throw new Error('Invalid SSO provider');
  }
  const suffix = provider === undefined ? '' : `/${encodeURIComponent(provider)}`;
  url.pathname = `${url.pathname.replace(/\/$/, '')}/_matrix/client/v3/login/sso/redirect${suffix}`;
  if (!isSsoStart(url.href)) throw new Error('Invalid SSO endpoint');
  url.searchParams.set('redirectUrl', callback);
  url.searchParams.set('action', 'login');
  url.searchParams.set('org.matrix.msc3824.action', 'login');
  return url.href;
}

function createNativeSso({ openExternal, timeoutMs = 5 * 60_000 }) {
  const pending = new Map();
  return {
    start(sender, { homeserver, provider }) {
      if (pending.has(sender)) throw new Error('SSO sign-in is already in progress');

      return new Promise((resolve, reject) => {
        const path = `/diddy-sso/${randomUUID()}`;
        let host;
        const server = http.createServer((req, res) => {
          if (req.method !== 'GET' || req.headers.host !== host) {
            res.writeHead(404).end();
            return;
          }
          const target = req.url ?? '';
          if (target !== path && !target.startsWith(`${path}?`)) {
            res.writeHead(404).end();
            return;
          }
          const tokens = new URLSearchParams(target.slice(path.length)).getAll('loginToken');
          if (tokens.length !== 1 || !tokens[0]) {
            res.writeHead(400, { 'Cache-Control': 'no-store' }).end();
            return;
          }
          res.writeHead(200, {
            'Cache-Control': 'no-store',
            'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${SCRIPT_HASH}'; frame-ancestors 'none'`,
            'Content-Type': 'text/html; charset=utf-8',
            'Referrer-Policy': 'no-referrer',
            Connection: 'close',
          }).end(PAGE);
          finish(tokens[0]);
        });

        const finish = (token, failure) => {
          if (pending.get(sender) !== cancel) return;
          pending.delete(sender);
          clearTimeout(timer);
          sender.removeListener('destroyed', cancel);
          sender.removeListener('render-process-gone', cancel);
          sender.removeListener('did-start-navigation', onNavigation);
          server.close();
          server.closeIdleConnections();
          if (failure) reject(new Error(failure));
          else resolve(token);
        };
        const cancel = () => finish(null);
        const onNavigation = ({ isMainFrame, isSameDocument }) => {
          if (isMainFrame && !isSameDocument) cancel();
        };
        const fail = () => finish(null, 'Could not open browser sign-in');
        const timer = setTimeout(() => finish(null, 'Browser sign-in timed out'), timeoutMs);
        pending.set(sender, cancel);
        sender.once('destroyed', cancel);
        sender.once('render-process-gone', cancel);
        sender.on('did-start-navigation', onNavigation);
        server.on('error', fail);
        server.listen(0, LOOPBACK, () => {
          if (pending.get(sender) !== cancel) return;
          host = `${LOOPBACK}:${server.address().port}`;
          Promise.resolve()
            .then(() => openExternal(makeSsoUrl(homeserver, provider, `http://${host}${path}`)))
            .catch(fail);
        });
      });
    },
    cancel(sender) {
      pending.get(sender)?.();
    },
  };
}

module.exports = { createNativeSso };
