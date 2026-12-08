//! Log lines of the backend. The sidecar writes them to stderr (stdout carries
//! only protocol responses); the Electron shell forwards stderr into its app log
//! (`electron/lib/rustBackend.cjs`). Never pass a password, an access token or a
//! store passphrase here.

/// Writes one line (newlines removed, length limited) to stderr.
pub fn diag_log(line: String) {
    let line: String = line.chars().filter(|c| *c != '\n' && *c != '\r').take(600).collect();
    eprintln!("{line}");
}
