// Application menu of the macOS shell. Without one, Cmd+C/V/X/A/Z, Cmd+Q, Cmd+H, Cmd+M and Cmd+W do
// nothing in Electron. Same entries as the Tauri build (src-tauri/src/menu.rs: Diddy, Edit, View,
// Window) plus the usual reload / zoom / developer tools. A pure template builder, so it runs
// headless in the tests; main.cjs hands it to Menu.buildFromTemplate.

/** `name` is the app name shown in the first menu ("Diddy"). */
const buildMacMenuTemplate = (name = 'Diddy') => [
  {
    label: name,
    submenu: [
      { role: 'about', label: `About ${name}` },
      { type: 'separator' },
      { role: 'hide', label: `Hide ${name}` },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit', label: `Quit ${name}` },
    ],
  },
  {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'pasteAndMatchStyle' },
      { role: 'selectAll' },
    ],
  },
  {
    label: 'View',
    submenu: [
      { role: 'reload' },
      { role: 'forceReload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  },
  {
    label: 'Window',
    role: 'windowMenu',
    submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }, { type: 'separator' }, { role: 'front' }],
  },
];

module.exports = { buildMacMenuTemplate };
