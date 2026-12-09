/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// The native shell (Rust backend) replaces ClientRoot/Router.tsx, so it has to provide the theme
// itself. Without it every `useTheme()` caller threw "No theme provided!" (blank error page).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const file = path.join(__dirname, '../src/app/pages/client/native/NativeClientRoot.tsx');

test('native shell wraps every screen in the theme manager', { skip: !fs.existsSync(file) }, () => {
  const src = fs.readFileSync(file, 'utf8');
  assert.match(src, /import \{ AuthRouteThemeManager \} from '..\/..\/ThemeManager'/);
  // splash/login/restore screens
  assert.match(src, /<AuthRouteThemeManager>\s*<SplashScreen>/);
  // the ready layout, inside the per-session Jotai store
  assert.match(
    src,
    /<JotaiProvider key=\{currentSession\}>\s*<AuthRouteThemeManager>\s*<NativeClientLayout/
  );
});
