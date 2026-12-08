//! `diddy-backend`: the matrix-rust-sdk backend as a sidecar process.
//!
//! The Electron shell (`electron/lib/rustBackend.cjs`) spawns it on the first
//! `backend_*` call and talks newline-delimited JSON over stdin/stdout
//! (`src/protocol.rs`). Stdout carries only response lines; stderr carries
//! `READY` once the sidecar accepts requests, plus log lines (never secrets).
//!
//! ```text
//! diddy-backend --data-dir <absolute path> [--app-version <version>]
//! ```
//!
//! The stores live under `<data dir>/backend/`. Stdin EOF, SIGTERM or SIGINT
//! (Ctrl-C on Windows) stop the running session cleanly — the sync task is
//! awaited and the sqlite store closed — and the process exits with 0.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use diddy_core::backend::set_app_version;
use diddy_core::protocol::{serve, Backend};

const USAGE: &str = "usage: diddy-backend --data-dir <absolute path> [--app-version <version>]";

#[derive(Debug, PartialEq)]
struct Options {
    data_dir: PathBuf,
    app_version: Option<String>,
}

fn parse_options(args: impl IntoIterator<Item = String>) -> Result<Options, String> {
    let mut data_dir = None;
    let mut app_version = None;
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) if name.starts_with("--") => (name.to_owned(), Some(value.to_owned())),
            _ => (arg.clone(), None),
        };
        let mut value = || {
            inline
                .clone()
                .or_else(|| args.next())
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match name.as_str() {
            "--data-dir" => data_dir = Some(value()?),
            "--app-version" => app_version = Some(value()?),
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    let data_dir = data_dir
        .filter(|dir| !dir.trim().is_empty())
        .ok_or("--data-dir is required")?;
    let data_dir = PathBuf::from(data_dir);
    if !data_dir.is_absolute() {
        return Err("--data-dir must be an absolute path".to_owned());
    }
    Ok(Options {
        data_dir,
        app_version: app_version.filter(|v| !v.trim().is_empty()),
    })
}

/// Installs the SIGTERM/SIGINT handlers (Ctrl-C / Ctrl-Break on Windows) right
/// away and returns a future that resolves on the first of them. Called before
/// `READY` is printed: a handler installed lazily on first poll left a window in
/// which a signal right after `READY` hit the default action and killed the
/// process uncleanly. If the handlers cannot be installed, the future never
/// resolves and stdin EOF still ends the process.
fn termination() -> impl std::future::Future<Output = ()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let handlers = (signal(SignalKind::terminate()), signal(SignalKind::interrupt()));
        async move {
            match handlers {
                (Ok(mut term), Ok(mut int)) => {
                    tokio::select! {
                        _ = term.recv() => {}
                        _ = int.recv() => {}
                    }
                }
                _ => std::future::pending::<()>().await,
            }
        }
    }
    #[cfg(not(unix))]
    {
        async {
            if tokio::signal::ctrl_c().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }
}

fn main() -> ExitCode {
    let options = match parse_options(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("diddy-backend: {error}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    if let Some(version) = &options.app_version {
        set_app_version(version);
    }
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("diddy-backend")
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("diddy-backend: runtime: {error}");
            return ExitCode::from(1);
        }
    };
    let result = runtime.block_on(async {
        let backend = Arc::new(Backend::new(options.data_dir));
        let stdin = tokio::io::BufReader::with_capacity(64 * 1024, tokio::io::stdin());
        let stop = termination();
        eprintln!("READY");
        serve(backend, stdin, tokio::io::stdout(), stop).await
    });
    // Tokio's stdin reads on a blocking thread that only returns once a line
    // or EOF arrives; after a signal it may never return, so the runtime is
    // not waited for indefinitely.
    runtime.shutdown_timeout(Duration::from_millis(500));
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("diddy-backend: stdio: {error}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn options_need_an_absolute_data_dir() {
        let dir = std::env::temp_dir();
        let dir_str = dir.to_string_lossy().into_owned();
        assert_eq!(
            parse_options(args(&["--data-dir", &dir_str])).unwrap(),
            Options {
                data_dir: dir.clone(),
                app_version: None
            }
        );
        assert_eq!(
            parse_options(args(&[&format!("--data-dir={dir_str}"), "--app-version", "1.2.3"])).unwrap(),
            Options {
                data_dir: dir,
                app_version: Some("1.2.3".into())
            }
        );
        assert!(parse_options(args(&[])).is_err());
        assert!(parse_options(args(&["--data-dir"])).is_err());
        assert!(parse_options(args(&["--data-dir", ""])).is_err());
        assert!(parse_options(args(&["--data-dir", "  "])).is_err());
        assert!(parse_options(args(&["--data-dir", "relative/dir"])).is_err());
        assert!(parse_options(args(&["--data-dir", &dir_str, "--bogus"])).is_err());
    }
}
