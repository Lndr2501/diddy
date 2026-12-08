// Gives the page the same small desktop API the Tauri build injects (see cinny/src/app/plugins/tauri.ts):
// `window.__TAURI_INTERNALS__.invoke(cmd, args)`, plus `window.__DIDDY_CONNECTION__` in windows of a
// separate login. Runs sandboxed in the top frame only; the commands themselves live in main.cjs.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
  invoke: async (cmd, args) => {
    const result = await ipcRenderer.invoke('diddy:invoke', String(cmd), args ?? {});
    // Preserve the command's error value, including structured sidecar failures.
    if (!result.ok) throw result.error;
    return result.value;
  },
});

// Tells the page which shell it runs in: on macOS it may be Electron (this) or the Tauri/WKWebView
// build, and some behaviour (Chromium microphone, shell commands) depends on that, not on the OS.
contextBridge.exposeInMainWorld('__DIDDY_SHELL__', 'electron');

const connection = ipcRenderer.sendSync('diddy:connection');
if (connection) {
  contextBridge.exposeInMainWorld('__DIDDY_CONNECTION__', Object.freeze(connection));
}

// Only the trusted top frame gets the audio transport; the call iframe uses its parent's wrapper.
// Linux: PulseAudio/PipeWire helper. Windows 10 2004+: process loopback helper that records everything
// except Diddy's process tree. Chromium's own loopback would include the call itself (the others would
// hear themselves), so older Windows gets no transport, only the reason (the page greys the option out).
const audioSupport = ipcRenderer.sendSync('diddy:audio-support') ?? { available: false };
if (!audioSupport.available && typeof audioSupport.reason === 'string') {
  contextBridge.exposeInMainWorld('__DIDDY_SYS_AUDIO_UNAVAILABLE__', audioSupport.reason);
}
if (audioSupport.available) {
  contextBridge.exposeInMainWorld('__DIDDY_SYS_AUDIO__', {
    // The page passes its own capture id (errors may arrive before this answer).
    start: (id) => ipcRenderer.invoke('diddy:audio-start', typeof id === 'string' ? id : undefined),
    stop: (id) => ipcRenderer.invoke('diddy:audio-stop', id),
    // Errors of the capture; the PCM itself never passes through here (see below).
    subscribe: (listener) => {
      const receive = (_event, message) => listener(message);
      ipcRenderer.on('diddy:audio-data', receive);
      return () => ipcRenderer.removeListener('diddy:audio-data', receive);
    },
  });
  // The PCM port of a capture. contextBridge cannot pass MessagePorts, so it goes to the page with
  // window.postMessage on this very window (the page checks source and origin), and from there to the
  // AudioWorklet: the page's main thread is not involved per chunk.
  ipcRenderer.on('diddy:audio-port', (event, message) => {
    const [port] = event.ports ?? [];
    if (!port) return;
    if (typeof message?.id !== 'string') { port.close(); return; }
    window.postMessage({ type: 'diddy:system-audio-port', id: message.id }, window.location.origin, [port]);
  });
}

// With backgroundThrottling: false, Chromium reports document.visibilityState === 'visible' even
// when the window is minimised or hidden. Mirror native window visibility for timers and video.
let windowVisible = true;
const visibilityListeners = new Set();
ipcRenderer.on('diddy:window-visible', (_event, visible) => {
  const next = Boolean(visible);
  if (next === windowVisible) return;
  windowVisible = next;
  for (const listener of visibilityListeners) {
    // One failing page listener must not keep the others from hearing the change.
    try {
      listener(next);
    } catch (error) {
      console.error('diddy: window visibility listener failed', error);
    }
  }
});
contextBridge.exposeInMainWorld('__DIDDY_WINDOW_VISIBILITY__', {
  isVisible: () => windowVisible,
  subscribe: (listener) => {
    if (typeof listener !== 'function') return () => undefined;
    visibilityListeners.add(listener);
    return () => {
      visibilityListeners.delete(listener);
    };
  },
});

// Mouse side buttons (back = 3, forward = 4): Electron on Linux does not map them to history.
// main.cjs checks that there is a page to go to (lib/shellInput.cjs).
window.addEventListener('mouseup', (event) => {
  if (event.button !== 3 && event.button !== 4) return;
  event.preventDefault();
  ipcRenderer.send('diddy:nav', event.button === 3 ? 'back' : 'forward');
});
