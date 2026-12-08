//! End-to-end tests of the `diddy-backend` binary: the real process, its real
//! stdin/stdout and its exit status — no homeserver needed.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

fn data_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("diddy-sidecar-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn spawn(dir: &std::path::Path) -> (Child, BufReader<ChildStdout>) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_diddy-backend"))
        .arg("--data-dir")
        .arg(dir)
        .args(["--app-version", "test"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn diddy-backend");
    // READY arrives on stderr, never on stdout.
    let stderr = child.stderr.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    let ready = rx.recv_timeout(Duration::from_secs(10)).expect("READY on stderr");
    assert_eq!(ready, "READY");
    let stdout = BufReader::new(child.stdout.take().unwrap());
    (child, stdout)
}

fn read_json(stdout: &mut BufReader<ChildStdout>) -> serde_json::Value {
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    serde_json::from_str(&line).expect("one JSON answer per line")
}

fn wait_exit(child: &mut Child) -> std::process::ExitStatus {
    for _ in 0..100 {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    panic!("diddy-backend did not exit within 5 s");
}

#[test]
fn answers_requests_and_exits_cleanly_on_stdin_eof() {
    let dir = data_dir("eof");
    let (mut child, mut stdout) = spawn(&dir);
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(b"{\"id\":1,\"cmd\":\"backend_whoami\"}\n{\"id\":\"x\",\"cmd\":\"nope\"}\nnot json\n")
        .unwrap();
    stdin.flush().unwrap();
    let mut answers = [read_json(&mut stdout), read_json(&mut stdout), read_json(&mut stdout)];
    answers.sort_by_key(|a| a["error"].as_str().unwrap_or_default().to_owned());
    assert_eq!(
        answers[0],
        serde_json::json!({"id": 1, "ok": false, "error": "backend not started"})
    );
    assert_eq!(answers[1]["id"], serde_json::Value::Null);
    assert_eq!(
        answers[2],
        serde_json::json!({"id": "x", "ok": false, "error": "unknown command: nope"})
    );
    drop(stdin);
    assert!(wait_exit(&mut child).success());
    let mut rest = String::new();
    stdout.read_to_string(&mut rest).unwrap();
    assert_eq!(rest, "", "nothing but answers on stdout");
}

#[cfg(unix)]
#[test]
fn exits_cleanly_on_sigterm() {
    let dir = data_dir("sigterm");
    let (mut child, _stdout) = spawn(&dir);
    let status = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .status()
        .unwrap();
    assert!(status.success());
    assert!(wait_exit(&mut child).success());
}

#[test]
fn refuses_to_start_without_a_data_dir() {
    for args in [&[][..], &["--data-dir", ""][..], &["--data-dir", "relative"][..]] {
        let output = Command::new(env!("CARGO_BIN_EXE_diddy-backend"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&output.stderr).contains("READY"));
    }
}
