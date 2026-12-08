//! Log lines of the backend. By default they go to stderr (the sidecar's stdout
//! carries only protocol responses); the Electron shell forwards stderr into its
//! app log (`electron/lib/rustBackend.cjs`). A host that has its own log (the
//! Tauri shell) installs a sink with [`set_log_sink`] instead. Never pass a
//! password, an access token or a store passphrase here.

use std::sync::OnceLock;

static SINK: OnceLock<fn(&str)> = OnceLock::new();

/// Routes every later log line to `sink` instead of stderr. Only the first call counts.
pub fn set_log_sink(sink: fn(&str)) {
    let _ = SINK.set(sink);
}

/// Writes one line (newlines removed, length limited) to the sink or stderr.
pub fn diag_log(line: String) {
    let line: String = line.chars().filter(|c| *c != '\n' && *c != '\r').take(600).collect();
    match SINK.get() {
        Some(sink) => sink(&line),
        None => eprintln!("{line}"),
    }
}
