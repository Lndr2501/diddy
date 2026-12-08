//! The helper's run loop (macOS): starts the process tap, converts to 48 kHz stereo blocks and
//! writes them to stdout, rebuilding the tap when the output device or Diddy's processes change.
//! Same driving logic as `system_audio.rs` in the macOS (Tauri) shell, minus its framing.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

use crate::audio_tap::TapCapture;
use crate::protocol::{
    parse_args, report, spawn_writer, Args, BlockQueue, Framer, Resampler, Settle, OUTPUT_RATE, QUEUE_BLOCKS,
};

/// Set by SIGTERM / SIGINT: Diddy ends the share, or the user pressed Ctrl+C in a test run.
static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_signal: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() {
    unsafe {
        libc::signal(libc::SIGTERM, on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t);
        libc::signal(libc::SIGINT, on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t);
        // a closed stdout must show up as a failed write, not kill the process before the tap is gone
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

/// How long the helper waits for the first audio before it reports READY anyway (an output device
/// that does not run yet delivers nothing; the share itself is set up).
const READY_WAIT: Duration = Duration::from_secs(2);
/// How long `--probe` records.
const PROBE_TIME: Duration = Duration::from_millis(300);

pub fn run(args: Vec<String>) -> i32 {
    let (app_pid, probe) = match parse_args(&args) {
        Ok(Args::Capture(pid)) => (pid, false),
        Ok(Args::Probe) => (std::process::id() as i32, true),
        Err(message) => {
            report("ERROR", &message);
            return 2;
        }
    };
    install_signal_handlers();
    report("INFO", &format!("excluding process tree {app_pid}"));
    // In capture mode, compare against the Electron PID passed on argv rather than an initial
    // getppid(): if the helper was already orphaned before this line, getppid() would be 1.
    let expected_parent = if probe { unsafe { libc::getppid() } } else { app_pid };
    if !probe && unsafe { libc::getppid() } != expected_parent {
        report("INFO", "Diddy ended, stopping");
        return 0;
    }

    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(64);
    let mut capture = match TapCapture::start(tx.clone(), app_pid) {
        Ok(capture) => capture,
        Err(message) => {
            report("ERROR", &message);
            return 1;
        }
    };
    let mut resampler = Resampler::new(capture.sample_rate, OUTPUT_RATE);
    let mut framer = Framer::default();
    let queue = Arc::new(BlockQueue::new(QUEUE_BLOCKS));
    // The writer thread owns stdout, so a slow reader never holds up the capture loop.
    let _writer = spawn_writer(queue.clone(), std::io::stdout());

    let flush_audio = |rx: &mpsc::Receiver<Vec<u8>>,
                       resampler: &mut Resampler,
                       framer: &mut Framer,
                       queue: &BlockQueue| {
        while rx.try_recv().is_ok() {}
        resampler.clear();
        framer.clear();
        queue.clear();
    };

    // Core Audio sends bursts of notifications (AirPods connecting: new default, rate, format),
    // so act once things have settled. Cap process-list settle so continuous churn cannot mute
    // screen audio forever; while pending, audio forwarding stays paused so a freshly spawned
    // Diddy renderer/GPU process cannot echo call voices back into the share.
    let mut processes_settle =
        Settle::with_max_delay(Duration::from_millis(200), Duration::from_millis(500));
    let mut output_settle = Settle::new(Duration::from_millis(400));
    let started = Instant::now();
    let mut ready = false;
    let mut chunks = 0u64;
    let mut exit_code = 0;

    while !STOP.load(Ordering::SeqCst) && !queue.is_closed() {
        // macOS has no parent-death signal: when Diddy is gone, so is the share.
        if unsafe { libc::getppid() } != expected_parent {
            report("INFO", "Diddy ended, stopping");
            break;
        }
        let early = capture.take_changes();
        let early_now = Instant::now();
        if early.processes {
            processes_settle.note(early_now);
            flush_audio(&rx, &mut resampler, &mut framer, &queue);
        }
        if early.output {
            output_settle.note(early_now);
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(pcm) => {
                let late = capture.take_changes();
                let late_now = Instant::now();
                if late.processes {
                    processes_settle.note(late_now);
                    flush_audio(&rx, &mut resampler, &mut framer, &queue);
                }
                if late.output {
                    output_settle.note(late_now);
                }
                if !processes_settle.is_pending() {
                    chunks += 1;
                    if !ready {
                        ready = true;
                        report("READY", "");
                    }
                    framer.push_bytes(&resampler.process(&pcm));
                    while let Some(block) = framer.next_block() {
                        if !queue.push(block) {
                            break;
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        let now = Instant::now();
        if !ready && now.duration_since(started) >= READY_WAIT {
            ready = true;
            report("INFO", "no audio from the tap yet, the output device may be idle");
            report("READY", "");
        }
        if probe && now.duration_since(started) >= PROBE_TIME {
            break;
        }
        let changes = capture.take_changes();
        if changes.processes {
            processes_settle.note(now);
            flush_audio(&rx, &mut resampler, &mut framer, &queue);
        }
        if changes.output {
            output_settle.note(now);
        }
        let mut rebuild = None;
        if output_settle.due(now) && capture.output_moved() {
            rebuild = Some("output device changed".to_string());
        } else if processes_settle.due(now) {
            // a renderer or GPU process of ours started audio or came back with a new pid
            match capture.update_exclusions(app_pid) {
                Ok(_) => {
                    // discard packets captured before Core Audio applied the updated exclusion list
                    flush_audio(&rx, &mut resampler, &mut framer, &queue);
                    let after = capture.take_changes();
                    if after.processes {
                        processes_settle.note(Instant::now());
                    }
                    if after.output {
                        output_settle.note(Instant::now());
                    }
                }
                Err(e) => {
                    rebuild = Some(format!("excluded processes not updated live ({e})"));
                }
            }
        }
        if let Some(why) = rebuild {
            report("INFO", &format!("rebuilding the tap: {why}"));
            capture = match rebuild_tap(capture, &tx, app_pid) {
                Ok(capture) => capture,
                Err(message) => {
                    report("ERROR", &message);
                    queue.close();
                    return 1;
                }
            };
            resampler = Resampler::new(capture.sample_rate, OUTPUT_RATE);
            flush_audio(&rx, &mut resampler, &mut framer, &queue);
            // The new tap's snapshot covers what was pending. Its own flags are changes after that
            // snapshot: they stay and are taken on the next turn.
            processes_settle.clear();
            output_settle.clear();
        }
    }
    if probe {
        if chunks == 0 {
            report("ERROR", "the probe recorded nothing");
            exit_code = 1;
        } else {
            report("INFO", &format!("probe recorded {chunks} packets at {} Hz", capture.sample_rate));
        }
    }
    // Always destroy tap and aggregate device: macOS shows the audio-recording indicator for as
    // long as the tap exists.
    capture.stop();
    queue.close();
    let dropped = queue.dropped();
    if dropped > 0 {
        report("INFO", &format!("dropped {dropped} blocks the reader did not take"));
    }
    exit_code
}

/// Replaces tap and aggregate (new output device, rate, or processes the live tap could not take).
/// A device that is just connecting may not be ready yet, so a few attempts are made.
fn rebuild_tap(old: TapCapture, tx: &SyncSender<Vec<u8>>, app_pid: i32) -> Result<TapCapture, String> {
    old.stop();
    let mut last = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(300));
        }
        match TapCapture::start(tx.clone(), app_pid) {
            Ok(capture) => {
                report("INFO", &format!("tap rebuilt rate={}", capture.sample_rate));
                return Ok(capture);
            }
            Err(e) => last = e,
        }
    }
    Err(format!("system audio stopped after an audio device change: {last}"))
}
