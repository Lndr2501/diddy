// Switchable app icon (same ids and config file as the Tauri build, src-tauri/src/app_icon.rs).
// X11 shows the window icon; Wayland takes the taskbar icon from the .desktop file, so the choice
// may not change the dock there (it still applies to the window and is kept for the next start).
// macOS has no window icons: the choice goes to the Dock (`setDockIcon`, Electron's app.dock.setIcon)
// with the `<id>-mac.png` variant, which has the macOS icon-grid margin (same as the Tauri build).
const fs = require('node:fs');
const path = require('node:path');

const ICON_IDS = [
  'pink',
  'blue',
  'purple',
  'black',
  'magenta',
  'valentine',
  'easter',
  'halloween',
  'christmas',
  'newyear',
];

const createAppIcons = ({ iconsDir, configDir, nativeImage, windows, setDockIcon, log = () => {}, fileSystem = fs }) => {
  const iconFile = () => path.join(configDir(), 'app-icon');

  const saved = () => {
    try {
      const id = fileSystem.readFileSync(iconFile(), 'utf8').trim();
      return ICON_IDS.includes(id) ? id : undefined;
    } catch {
      return undefined;
    }
  };

  const image = (file) => {
    if (!iconsDir) return undefined;
    const loaded = nativeImage.createFromPath(path.join(iconsDir, `${file}.png`));
    return loaded && !loaded.isEmpty() ? loaded : undefined;
  };

  /** Icon for a new window: the saved choice, else the default. macOS windows have none. */
  const forNewWindow = () => (setDockIcon ? undefined : image(saved() ?? 'pink'));

  /** Shows `id` in the Dock (macOS) or on every window. False when its file is missing. */
  const show = (id) => {
    if (setDockIcon) {
      const loaded = image(`${id}-mac`) ?? image(id);
      if (!loaded) return false;
      setDockIcon(loaded);
      return true;
    }
    const loaded = image(id);
    if (!loaded) return false;
    windows.forEach((win) => {
      if (typeof win.setIcon === 'function' && !win.isDestroyed?.()) win.setIcon(loaded);
    });
    return true;
  };

  /**
   * macOS: the Dock shows the bundle icon until told otherwise, so the saved choice is applied at
   * startup (the Tauri build does the same). Nothing saved: the bundle icon (pink) stays.
   */
  const applySaved = () => {
    const id = saved();
    if (!setDockIcon || !id) return false;
    return show(id);
  };

  const set = (id, persist) => {
    if (!ICON_IDS.includes(id)) throw new Error(`unknown icon: ${id}`);
    if (!show(id)) log(`app icon: ${id}.png not found in ${iconsDir ?? '(no icons folder)'}`);
    if (persist) {
      fileSystem.mkdirSync(configDir(), { recursive: true });
      fileSystem.writeFileSync(iconFile(), id);
    }
  };

  return { saved, forNewWindow, set, applySaved };
};

module.exports = { ICON_IDS, createAppIcons };
