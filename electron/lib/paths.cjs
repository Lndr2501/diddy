// Folders of the Electron shell.
//
// Linux: the config folder is the one the Tauri build uses (`$XDG_CONFIG_HOME/app.diddy.desktop`),
// so saved connections and the icon choice carry over. Browser data (logins, keys) lives in its own
// folder: WebKitGTK's store cannot be read by Chromium.
//
// Windows: settings in the roaming profile (`%APPDATA%\app.diddy.desktop`), browser data and the log
// in the local one (`%LOCALAPPDATA%\app.diddy.desktop`): keys and caches must not roam.
//
// macOS: the config folder of the Tauri build (`~/Library/Application Support/app.diddy.desktop`),
// so saved connections and the icon choice carry over; Chromium's data in `electron/` below it
// (WKWebView's store cannot be read by Chromium). The log goes where the Tauri build writes it
// (`~/Library/Logs/Diddy`, src-tauri/src/diag.rs).
const path = require('node:path');

const IDENTIFIER = 'app.diddy.desktop';

const isWindows = (platform) => platform === 'win32';
const isMac = (platform) => platform === 'darwin';

const home = (env) => env.HOME || env.USERPROFILE || '/';

const xdg = (env, name, fallback) =>
  env[name] && path.posix.isAbsolute(env[name]) ? env[name] : path.posix.join(home(env), fallback);

/** A Windows profile folder from the environment, else the usual place below the user folder. */
const windowsDir = (env, name, fallback) =>
  env[name] && path.win32.isAbsolute(env[name])
    ? env[name]
    : path.win32.join(env.USERPROFILE || 'C:\\', fallback);

/** ~/Library/<sub> on macOS (Tauri's app_config_dir and log_dir). */
const macLibrary = (env, ...parts) => path.posix.join(home(env), 'Library', ...parts);

const configDir = (env = process.env, platform = process.platform) => {
  if (isWindows(platform)) return path.win32.join(windowsDir(env, 'APPDATA', 'AppData\\Roaming'), IDENTIFIER);
  if (isMac(platform)) return macLibrary(env, 'Application Support', IDENTIFIER);
  return path.posix.join(xdg(env, 'XDG_CONFIG_HOME', '.config'), IDENTIFIER);
};

const browserDataDir = (env = process.env, platform = process.platform) => {
  if (isWindows(platform)) return path.win32.join(windowsDir(env, 'LOCALAPPDATA', 'AppData\\Local'), IDENTIFIER, 'electron');
  if (isMac(platform)) return macLibrary(env, 'Application Support', IDENTIFIER, 'electron');
  return path.posix.join(xdg(env, 'XDG_DATA_HOME', '.local/share'), IDENTIFIER, 'electron');
};

/** Linux: same place as the Tauri build, `$XDG_STATE_HOME/diddy` (default ~/.local/state/diddy). */
const logDir = (env = process.env, platform = process.platform) => {
  if (isWindows(platform)) return path.win32.join(windowsDir(env, 'LOCALAPPDATA', 'AppData\\Local'), IDENTIFIER, 'logs');
  if (isMac(platform)) return macLibrary(env, 'Logs', 'Diddy');
  return path.posix.join(xdg(env, 'XDG_STATE_HOME', '.local/state'), 'diddy');
};

module.exports = { IDENTIFIER, configDir, browserDataDir, logDir };
