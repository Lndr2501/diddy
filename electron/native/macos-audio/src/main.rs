//! macOS application-audio capture for screen sharing (Electron shell).
//!
//! Records everything macOS plays except Diddy's own process tree, with a Core Audio process tap
//! (macOS 14.2 and later). The call's voices play inside that tree, so the others never hear
//! themselves as an echo.
//!
//! Same protocol as the Linux and Windows helpers (`native/system-audio.c`, `native/windows-audio`,
//! `lib/systemAudio.cjs`):
//! - argument: the PID of Diddy's main process (its whole tree is excluded), or `--probe`
//! - stdout: interleaved stereo 32-bit float PCM at 48 kHz, in blocks of 480 frames (10 ms)
//! - stderr: one line per message, `READY` once capturing, `INFO`/`WARN` for the log,
//!   `ERROR <text>` for a fatal failure (the process then exits)
//!
//! `--probe` records briefly with the helper itself excluded, reports and exits (macOS CI). The helper
//! ends on SIGTERM / SIGINT, when stdout closes, or when its parent (Diddy) is gone; it always
//! destroys the tap first, which ends macOS's audio-recording indicator.

// Everything except the Core Audio capture is portable and tested on any platform.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

mod protocol;

#[cfg(target_os = "macos")]
mod audio_tap;
#[cfg(target_os = "macos")]
mod capture;

#[cfg(target_os = "macos")]
fn main() {
    std::process::exit(capture::run(std::env::args().skip(1).collect()));
}

#[cfg(not(target_os = "macos"))]
fn main() {
    protocol::report("ERROR", "macOS only");
    std::process::exit(2);
}
