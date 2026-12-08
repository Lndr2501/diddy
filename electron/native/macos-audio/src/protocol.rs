//! The platform-independent parts of the helper: output protocol, framing, resampling, argument
//! parsing, process-tree logic. Compiled (and unit-tested) on every platform; only the Core Audio
//! capture itself (`audio_tap.rs`) needs macOS.

use std::collections::{BTreeSet, VecDeque};
use std::io::Write;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// One line per call, written at once so lines never interleave; control characters are replaced.
/// `READY` carries no text. Lines are at most 500 bytes (`lib/systemAudio.cjs` caps partial lines).
pub fn report(level: &str, message: &str) {
    let mut line = format_line(level, message);
    line.push('\n');
    let mut err = std::io::stderr().lock();
    let _ = err.write_all(line.as_bytes());
    let _ = err.flush();
}

pub fn format_line(level: &str, message: &str) -> String {
    if level == "READY" {
        return "READY".to_string();
    }
    let clean: String = message.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let mut line = format!("{level} {clean}");
    if line.len() > 500 {
        let mut end = 500;
        while !line.is_char_boundary(end) {
            end -= 1;
        }
        line.truncate(end);
    }
    line
}

/// Samples in one output block: 480 stereo frames, 10 ms at 48 kHz (`BLOCK_BYTES` in systemAudio.cjs).
pub const BLOCK_SAMPLES: usize = 480 * 2;
/// The rate Diddy's page plays.
pub const OUTPUT_RATE: f64 = 48_000.0;
/// At most 200 ms waits for the pipe; older audio is dropped rather than delayed.
const MAX_PENDING: usize = BLOCK_SAMPLES * 20;

/// What the command line asks for.
#[derive(Debug, PartialEq)]
pub enum Args {
    /// Capture everything except this process tree.
    Capture(i32),
    /// Capture briefly with this helper excluded, report and exit (macOS CI).
    Probe,
}

pub fn parse_args(args: &[String]) -> Result<Args, String> {
    const USAGE: &str = "usage: diddy-system-audio <diddy-pid> | --probe";
    match args {
        [flag] if flag == "--probe" => Ok(Args::Probe),
        [pid] => match pid.parse::<i32>() {
            Ok(pid) if pid > 0 => Ok(Args::Capture(pid)),
            _ => Err(USAGE.to_string()),
        },
        _ => Err(USAGE.to_string()),
    }
}

/// Collects captured packets (any size) and hands out whole little-endian float blocks.
#[derive(Default)]
pub struct Framer {
    pending: VecDeque<f32>,
}

impl Framer {
    /// Interleaved stereo f32 little-endian bytes (what the tap and the resampler deliver).
    pub fn push_bytes(&mut self, bytes: &[u8]) {
        self.pending.extend(
            bytes
                .chunks_exact(4)
                .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                .map(|s| if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 }),
        );
        self.bound();
    }
    fn bound(&mut self) {
        if self.pending.len() > MAX_PENDING {
            let drop = self.pending.len() - MAX_PENDING;
            // Keep block alignment of the remaining stereo frames.
            self.pending.drain(..drop + drop % 2);
        }
    }
    pub fn next_block(&mut self) -> Option<Vec<u8>> {
        if self.pending.len() < BLOCK_SAMPLES {
            return None;
        }
        Some(self.pending.drain(..BLOCK_SAMPLES).flat_map(f32::to_le_bytes).collect())
    }
    pub fn clear(&mut self) {
        self.pending.clear();
    }
}

/// Blocks waiting for the pipe (160 ms). When Diddy reads too slowly the oldest are dropped, so the
/// capture loop never waits on the pipe.
pub const QUEUE_BLOCKS: usize = 16;

/// Bounded hand-over from the capture loop to the stdout writer thread.
pub struct BlockQueue {
    state: Mutex<QueueState>,
    ready: Condvar,
    capacity: usize,
}

struct QueueState {
    blocks: VecDeque<Vec<u8>>,
    /// The reader went away (write failed) or the capture ended.
    closed: bool,
    dropped: u64,
}

impl BlockQueue {
    pub fn new(capacity: usize) -> Self {
        BlockQueue {
            state: Mutex::new(QueueState { blocks: VecDeque::with_capacity(capacity), closed: false, dropped: 0 }),
            ready: Condvar::new(),
            capacity: capacity.max(1),
        }
    }
    fn lock(&self) -> MutexGuard<'_, QueueState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
    /// Never blocks on the pipe. Returns false once the queue is closed (stdout gone: stop capturing).
    pub fn push(&self, block: Vec<u8>) -> bool {
        let mut state = self.lock();
        if state.closed {
            return false;
        }
        if state.blocks.len() >= self.capacity {
            state.blocks.pop_front();
            state.dropped += 1;
        }
        state.blocks.push_back(block);
        drop(state);
        self.ready.notify_one();
        true
    }
    /// Waits for the next block; None once closed.
    pub fn pop(&self) -> Option<Vec<u8>> {
        let mut state = self.lock();
        loop {
            if state.closed {
                return None;
            }
            if let Some(block) = state.blocks.pop_front() {
                return Some(block);
            }
            state = self.ready.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
    pub fn clear(&self) {
        self.lock().blocks.clear();
    }
    pub fn close(&self) {
        self.lock().closed = true;
        self.ready.notify_all();
    }
    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }
    pub fn dropped(&self) -> u64 {
        self.lock().dropped
    }
}

/// Writes queued blocks to `out` (blocking is fine here) until the queue closes or a write fails;
/// a failed write (Diddy closed the pipe) closes the queue, which tells the capture loop to stop.
pub fn spawn_writer<W: Write + Send + 'static>(queue: Arc<BlockQueue>, mut out: W) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        while let Some(block) = queue.pop() {
            if out.write_all(&block).and_then(|_| out.flush()).is_err() {
                break;
            }
        }
        queue.close();
    })
}

/// Linear resampler for interleaved stereo f32 frames (the page plays 48 kHz).
pub struct Resampler {
    step: f64,
    pos: f64,
    pending: Vec<[f32; 2]>,
}

impl Resampler {
    pub fn new(input_rate: f64, output_rate: f64) -> Self {
        // A broken rate must not stall or spin the loop: treat it as already 48 kHz.
        let step = if input_rate.is_finite() && input_rate > 1000.0 { input_rate / output_rate } else { 1.0 };
        Resampler { step, pos: 0.0, pending: Vec::new() }
    }

    pub fn is_passthrough(&self) -> bool {
        (self.step - 1.0).abs() < 1e-9
    }

    /// Takes interleaved stereo f32 bytes, returns interleaved stereo f32 bytes at the output rate.
    pub fn process(&mut self, input: &[u8]) -> Vec<u8> {
        if self.is_passthrough() {
            return input.to_vec();
        }
        for frame in input.chunks_exact(8) {
            let l = f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
            let r = f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]);
            self.pending.push([l, r]);
        }
        let mut out = Vec::new();
        while self.pos + 1.0 < self.pending.len() as f64 {
            let i = self.pos.floor() as usize;
            let t = (self.pos - i as f64) as f32;
            let (a, b) = (self.pending[i], self.pending[i + 1]);
            for c in 0..2 {
                out.extend_from_slice(&(a[c] + (b[c] - a[c]) * t).to_le_bytes());
            }
            self.pos += self.step;
        }
        let consumed = (self.pos.floor() as usize).min(self.pending.len());
        self.pending.drain(..consumed);
        self.pos -= consumed as f64;
        out
    }

    pub fn clear(&mut self) {
        self.pending.clear();
        self.pos = 0.0;
    }
}

/// Fires once `delay` has passed since the last noted change, or once `max_delay` (when set)
/// has elapsed since the first un-settled change so continuous churn cannot defer forever.
pub struct Settle {
    delay: Duration,
    max_delay: Option<Duration>,
    first: Option<Instant>,
    since: Option<Instant>,
}

impl Settle {
    pub fn new(delay: Duration) -> Self {
        Settle { delay, max_delay: None, first: None, since: None }
    }

    pub fn with_max_delay(delay: Duration, max_delay: Duration) -> Self {
        Settle { delay, max_delay: Some(max_delay), first: None, since: None }
    }

    pub fn note(&mut self, now: Instant) {
        if self.first.is_none() {
            self.first = Some(now);
        }
        self.since = Some(now);
    }

    pub fn is_pending(&self) -> bool {
        self.since.is_some()
    }

    pub fn clear(&mut self) {
        self.first = None;
        self.since = None;
    }

    /// True once per settled burst (or when `max_delay` caps a continuous burst).
    pub fn due(&mut self, now: Instant) -> bool {
        let settled = matches!(self.since, Some(t) if now.duration_since(t) >= self.delay);
        let capped = matches!((self.first, self.max_delay), (Some(f), Some(max)) if now.duration_since(f) >= max);
        if settled || capped {
            self.clear();
            true
        } else {
            false
        }
    }
}

/// `root` and everything below it, by parent links (`children_of` answers one level).
/// Electron starts renderer, GPU and utility processes below the main process; they play the
/// call's voices, so they must not be recorded.
pub fn descendants(root: i32, children_of: impl Fn(i32) -> Vec<i32>) -> BTreeSet<i32> {
    let mut seen = BTreeSet::new();
    let mut queue = vec![root];
    while let Some(pid) = queue.pop() {
        if !seen.insert(pid) {
            continue;
        }
        queue.extend(children_of(pid).into_iter().filter(|&child| child > 0));
    }
    seen
}

/// Whether a process belongs to Diddy: in the app's tree, this helper, or anything the app is
/// responsible for (`responsible` is the pid macOS attributes the process to; helpers started by
/// other means than fork, for example by LaunchServices, are only reachable through it).
pub fn is_ours(pid: i32, responsible: i32, app_pid: i32, own_pid: i32, tree: &BTreeSet<i32>) -> bool {
    pid == app_pid || pid == own_pid || responsible == app_pid || tree.contains(&pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stereo(frames: usize) -> Vec<u8> {
        (0..frames)
            .flat_map(|i| {
                let v = (i as f32 / frames as f32).to_le_bytes();
                [v, v].concat()
            })
            .collect()
    }

    fn floats(values: &[f32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    #[test]
    fn arguments_take_a_positive_pid_or_probe() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_args(&args(&["4242"])), Ok(Args::Capture(4242)));
        assert_eq!(parse_args(&args(&["--probe"])), Ok(Args::Probe));
        for bad in [&[][..], &["0"], &["-5"], &["abc"], &["12", "13"], &["--probe", "1"], &[""]] {
            assert!(parse_args(&args(bad)).unwrap_err().starts_with("usage:"), "{bad:?}");
        }
    }

    #[test]
    fn status_lines_are_single_bounded_lines() {
        assert_eq!(format_line("READY", "ignored"), "READY");
        assert_eq!(format_line("INFO", "a\nb\tc"), "INFO a b c");
        let long = format_line("ERROR", &"é".repeat(400));
        assert!(long.len() <= 500 && long.starts_with("ERROR é"));
        assert!(!long.contains('\n'));
    }

    #[test]
    fn packets_of_any_size_become_whole_10ms_blocks() {
        let mut framer = Framer::default();
        framer.push_bytes(&floats(&vec![0.5; 700]));
        assert!(framer.next_block().is_none());
        framer.push_bytes(&floats(&vec![-0.25; 300]));
        let block = framer.next_block().unwrap();
        assert_eq!(block.len(), 480 * 2 * 4);
        assert_eq!(f32::from_le_bytes(block[0..4].try_into().unwrap()), 0.5);
        assert_eq!(f32::from_le_bytes(block[699 * 4..700 * 4].try_into().unwrap()), 0.5);
        assert_eq!(f32::from_le_bytes(block[700 * 4..701 * 4].try_into().unwrap()), -0.25);
        assert!(framer.next_block().is_none());
    }

    #[test]
    fn bad_samples_are_clamped_and_backlog_is_bounded() {
        let mut framer = Framer::default();
        let mut samples = vec![f32::NAN, 3.0];
        samples.resize(BLOCK_SAMPLES, 0.0);
        framer.push_bytes(&floats(&samples));
        let block = framer.next_block().unwrap();
        assert_eq!(f32::from_le_bytes(block[0..4].try_into().unwrap()), 0.0);
        assert_eq!(f32::from_le_bytes(block[4..8].try_into().unwrap()), 1.0);
        framer.push_bytes(&floats(&vec![0.0; MAX_PENDING * 3 + 4]));
        assert!(framer.pending.len() <= MAX_PENDING);
        assert_eq!(framer.pending.len() % 2, 0);
    }

    #[test]
    fn a_full_queue_drops_the_oldest_blocks_and_never_blocks() {
        let queue = BlockQueue::new(3);
        for i in 0..10u8 {
            assert!(queue.push(vec![i]));
        }
        assert_eq!(queue.dropped(), 7);
        assert_eq!(queue.pop(), Some(vec![7]));
        assert_eq!(queue.pop(), Some(vec![8]));
        assert_eq!(queue.pop(), Some(vec![9]));
        queue.close();
        assert_eq!(queue.pop(), None);
        assert!(!queue.push(vec![1]));
    }

    struct Sink {
        written: Arc<Mutex<Vec<u8>>>,
        fail_after: usize,
    }
    impl Write for Sink {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let mut written = self.written.lock().unwrap();
            if written.len() + data.len() > self.fail_after {
                return Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed"));
            }
            written.extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn the_writer_delivers_in_order_and_a_closed_pipe_stops_the_capture() {
        let written = Arc::new(Mutex::new(Vec::new()));
        let queue = Arc::new(BlockQueue::new(QUEUE_BLOCKS));
        let writer = spawn_writer(queue.clone(), Sink { written: written.clone(), fail_after: 4 });
        assert!(queue.push(vec![1, 2]));
        assert!(queue.push(vec![3, 4]));
        assert!(queue.push(vec![5, 6]));
        writer.join().unwrap();
        assert_eq!(*written.lock().unwrap(), vec![1, 2, 3, 4]);
        // what the capture loop sees: stop
        assert!(queue.is_closed());
        assert!(!queue.push(vec![7]));
    }

    #[test]
    fn closing_the_queue_ends_an_idle_writer() {
        let queue = Arc::new(BlockQueue::new(2));
        let writer = spawn_writer(queue.clone(), Sink { written: Arc::new(Mutex::new(Vec::new())), fail_after: usize::MAX });
        queue.close();
        writer.join().unwrap();
    }

    #[test]
    fn resampling_44100_to_48000_keeps_the_duration() {
        let mut r = Resampler::new(44_100.0, OUTPUT_RATE);
        let mut produced = 0usize;
        // one second in 10 ms chunks
        for _ in 0..100 {
            produced += r.process(&stereo(441)).len() / 8;
        }
        assert!((47_900..=48_000).contains(&produced), "{produced}");
    }

    #[test]
    fn same_rate_is_passed_through_unchanged() {
        let mut r = Resampler::new(48_000.0, OUTPUT_RATE);
        let input = stereo(480);
        assert_eq!(r.process(&input), input);
    }

    #[test]
    fn an_unreadable_rate_does_not_stall_the_stream() {
        for rate in [0.0, f64::NAN, -1.0] {
            assert!(Resampler::new(rate, OUTPUT_RATE).is_passthrough());
        }
    }

    #[test]
    fn interpolated_values_stay_between_their_neighbours() {
        let mut r = Resampler::new(44_100.0, OUTPUT_RATE);
        let out = r.process(&stereo(1000));
        for frame in out.chunks_exact(4) {
            let v = f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
            assert!((0.0..=1.0).contains(&v));
        }
    }

    #[test]
    fn settle_fires_once_after_the_last_change_of_a_burst() {
        let start = Instant::now();
        let mut settle = Settle::new(Duration::from_millis(200));
        assert!(!settle.is_pending());
        assert!(!settle.due(start));
        settle.note(start);
        assert!(settle.is_pending());
        settle.note(start + Duration::from_millis(150));
        assert!(!settle.due(start + Duration::from_millis(300)));
        assert!(settle.due(start + Duration::from_millis(400)));
        assert!(!settle.is_pending());
        assert!(!settle.due(start + Duration::from_millis(900)));
        settle.note(start);
        settle.clear();
        assert!(!settle.is_pending());
        assert!(!settle.due(start + Duration::from_secs(5)));
    }

    #[test]
    fn settle_with_max_delay_caps_continuous_bursts_and_clear_drops_buffered_audio() {
        let start = Instant::now();
        let mut settle = Settle::with_max_delay(Duration::from_millis(200), Duration::from_millis(500));
        for step in [0, 150, 300, 450] {
            settle.note(start + Duration::from_millis(step));
            assert!(!settle.due(start + Duration::from_millis(step)));
        }
        assert!(settle.due(start + Duration::from_millis(500)));
        assert!(!settle.is_pending());

        let mut framer = Framer::default();
        framer.push_bytes(&floats(&vec![0.5; BLOCK_SAMPLES]));
        framer.clear();
        assert!(framer.next_block().is_none());

        let mut resampler = Resampler::new(44_100.0, OUTPUT_RATE);
        let _ = resampler.process(&stereo(10));
        resampler.clear();
        assert!(resampler.pending.is_empty());

        let queue = BlockQueue::new(4);
        assert!(queue.push(vec![1, 2, 3]));
        queue.clear();
        queue.close();
        assert_eq!(queue.pop(), None);
    }

    #[test]
    fn the_whole_process_tree_is_found_and_cycles_do_not_loop() {
        // 100 (app) -> 101 (GPU), 102 (renderer) -> 103 (its child); 200 is unrelated
        let children = |pid: i32| match pid {
            100 => vec![101, 102],
            102 => vec![103],
            103 => vec![100], // a nonsense cycle must terminate
            _ => vec![],
        };
        let tree = descendants(100, children);
        assert_eq!(tree.into_iter().collect::<Vec<_>>(), vec![100, 101, 102, 103]);
        assert_eq!(descendants(7, |_| vec![]).into_iter().collect::<Vec<_>>(), vec![7]);
    }

    #[test]
    fn diddy_processes_are_recognised_by_tree_pid_or_responsibility() {
        let (app, helper) = (100, 200);
        let tree = descendants(app, |pid| if pid == app { vec![150] } else { vec![] });
        assert!(is_ours(100, 1, app, helper, &tree));
        assert!(is_ours(200, 1, app, helper, &tree));
        // a renderer in the tree, and one only attributed to the app (also after a restart)
        assert!(is_ours(150, 1, app, helper, &tree));
        assert!(is_ours(4711, 100, app, helper, &tree));
        assert!(!is_ours(300, 300, app, helper, &tree));
    }
}
