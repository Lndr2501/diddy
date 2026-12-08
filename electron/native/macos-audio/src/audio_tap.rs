//! Core Audio process tap (macOS 14.2+): records everything except Diddy's own processes.
//!
//! Taken from the macOS (Tauri) shell's `src-tauri/src/audio_tap.rs` without the microphone part and
//! without any Tauri dependency: the Electron shell runs it in this standalone helper.
//!
//! Setup: a private global stereo tap that excludes Diddy's process tree (Electron starts renderer,
//! GPU and utility processes below the main process, they play the call, so the participants never
//! hear themselves), a private aggregate device that contains the tap, and an IOProc on that device
//! that hands the interleaved f32 frames to a channel. Permission: the "System Audio Recording"
//! privacy setting (NSAudioCaptureUsageDescription in the app's Info.plist).
//!
//! Property listeners notice new processes of ours (they get excluded live) and output device
//! changes (the caller rebuilds tap and aggregate).

use std::{
    collections::BTreeMap,
    ffi::c_void,
    ptr,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
        mpsc::SyncSender,
        Arc, Mutex, Once, PoisonError,
    },
};

use objc2::{
    msg_send, sel, Message,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, Sel},
};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString};

use crate::protocol::{descendants, is_ours, report};

fn log(message: &str) {
    report("INFO", message);
}

type AudioObjectID = u32;
type OSStatus = i32;
type AudioDeviceIOProcID = *mut c_void;

#[repr(C)]
struct AudioObjectPropertyAddress {
    selector: u32,
    scope: u32,
    element: u32,
}

#[repr(C)]
struct AudioBuffer {
    number_channels: u32,
    data_byte_size: u32,
    data: *mut c_void,
}

#[repr(C)]
struct AudioBufferList {
    number_buffers: u32,
    buffers: [AudioBuffer; 1],
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct AudioStreamBasicDescription {
    sample_rate: f64,
    format_id: u32,
    format_flags: u32,
    bytes_per_packet: u32,
    frames_per_packet: u32,
    bytes_per_frame: u32,
    channels_per_frame: u32,
    bits_per_channel: u32,
    reserved: u32,
}

type AudioDeviceIOProc = extern "C" fn(
    device: AudioObjectID,
    now: *const c_void,
    input: *const AudioBufferList,
    input_time: *const c_void,
    output: *mut AudioBufferList,
    output_time: *const c_void,
    client: *mut c_void,
) -> OSStatus;

type AudioObjectPropertyListenerProc = extern "C" fn(
    object: AudioObjectID,
    count: u32,
    addresses: *const AudioObjectPropertyAddress,
    client: *mut c_void,
) -> OSStatus;

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectGetPropertyDataSize(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> OSStatus;
    fn AudioObjectGetPropertyData(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> OSStatus;
    fn AudioObjectSetPropertyData(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: u32,
        data: *const c_void,
    ) -> OSStatus;
    fn AudioObjectAddPropertyListener(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> OSStatus;
    fn AudioObjectRemovePropertyListener(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> OSStatus;
    fn AudioHardwareCreateProcessTap(description: *mut AnyObject, tap: *mut AudioObjectID) -> OSStatus;
    fn AudioHardwareDestroyProcessTap(tap: AudioObjectID) -> OSStatus;
    fn AudioHardwareCreateAggregateDevice(description: *const c_void, device: *mut AudioObjectID) -> OSStatus;
    fn AudioHardwareDestroyAggregateDevice(device: AudioObjectID) -> OSStatus;
    fn AudioDeviceCreateIOProcID(
        device: AudioObjectID,
        proc_: AudioDeviceIOProc,
        client: *mut c_void,
        id: *mut AudioDeviceIOProcID,
    ) -> OSStatus;
    fn AudioDeviceDestroyIOProcID(device: AudioObjectID, id: AudioDeviceIOProcID) -> OSStatus;
    fn AudioDeviceStart(device: AudioObjectID, id: AudioDeviceIOProcID) -> OSStatus;
    fn AudioDeviceStop(device: AudioObjectID, id: AudioDeviceIOProcID) -> OSStatus;
}

extern "C" {
    /// libproc: pids by filter (`PROC_PPID_ONLY`: the children of `typeinfo`). Returns the number of
    /// bytes written; with a null buffer, the number of bytes needed. Negative on failure.
    fn proc_listpids(kind: u32, typeinfo: u32, buffer: *mut c_void, buffersize: i32) -> i32;
    /// Which app is responsible for `pid` (Chromium's helper processes are attributed to the app).
    fn responsibility_get_pid_responsible_for_pid(pid: i32) -> i32;
}

const fn fourcc(code: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*code)
}

const SYSTEM_OBJECT: AudioObjectID = 1;
const SCOPE_GLOBAL: u32 = fourcc(b"glob");
const ELEMENT_MAIN: u32 = 0;
const PROCESS_OBJECT_LIST: u32 = fourcc(b"prs#");
const PROCESS_PID: u32 = fourcc(b"ppid");
const DEFAULT_OUTPUT_DEVICE: u32 = fourcc(b"dOut");
const TAP_FORMAT: u32 = fourcc(b"tfmt");
const DEVICE_IS_ALIVE: u32 = fourcc(b"livn");
const NOMINAL_SAMPLE_RATE: u32 = fourcc(b"nsrt");
const TAP_DESCRIPTION: u32 = fourcc(b"tdsc");
const HARDWARE_RUN_LOOP: u32 = fourcc(b"rnlp");
const FORMAT_FLAG_NON_INTERLEAVED: u32 = 1 << 5;

fn address(selector: u32) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress { selector, scope: SCOPE_GLOBAL, element: ELEMENT_MAIN }
}

fn check(status: OSStatus, what: &str) -> Result<(), String> {
    if status == 0 {
        Ok(())
    } else {
        Err(format!("{what} failed ({status})"))
    }
}

fn get_pod<T: Copy + Default>(id: AudioObjectID, selector: u32, what: &str) -> Result<T, String> {
    let mut value = T::default();
    let mut size = std::mem::size_of::<T>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(id, &address(selector), 0, ptr::null(), &mut size, &mut value as *mut T as *mut c_void)
    };
    check(status, what)?;
    Ok(value)
}

// --- property listeners ----------------------------------------------------------------------
//
// Core Audio gets a plain number as client data; the callback looks the handler up in a registry.
// Removing a watch takes its handler out of the registry, so a notification that races with the
// removal finds nothing (or still holds its own Arc) and never touches freed memory.

type Handler = Arc<dyn Fn(AudioObjectID, u32) + Send + Sync>;

static WATCH_HANDLERS: Mutex<BTreeMap<usize, Handler>> = Mutex::new(BTreeMap::new());
static NEXT_WATCH: AtomicUsize = AtomicUsize::new(1);

extern "C" fn property_listener(
    object: AudioObjectID,
    count: u32,
    addresses: *const AudioObjectPropertyAddress,
    client: *mut c_void,
) -> OSStatus {
    if addresses.is_null() {
        return 0;
    }
    let handler = WATCH_HANDLERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&(client as usize))
        .cloned();
    let Some(handler) = handler else { return 0 };
    let addresses = unsafe { std::slice::from_raw_parts(addresses, count as usize) };
    for changed in addresses {
        handler(object, changed.selector);
    }
    0
}

/// By default the HAL delivers notifications on the main run loop. The helper process never runs
/// one, and the app's main thread should not wait for Core Audio, so let the HAL use its own thread.
fn use_hal_notification_thread() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let run_loop: *const c_void = ptr::null();
        let status = unsafe {
            AudioObjectSetPropertyData(
                SYSTEM_OBJECT,
                &address(HARDWARE_RUN_LOOP),
                0,
                ptr::null(),
                std::mem::size_of::<*const c_void>() as u32,
                &run_loop as *const _ as *const c_void,
            )
        };
        if status != 0 {
            log(&format!("notification thread setup failed ({status})"));
        }
    });
}

/// The property listeners of one capture. Dropping it removes them.
struct PropertyWatch {
    id: usize,
    registered: Vec<(AudioObjectID, u32)>,
}

impl PropertyWatch {
    fn new(handler: Handler) -> PropertyWatch {
        use_hal_notification_thread();
        let id = NEXT_WATCH.fetch_add(1, Ordering::SeqCst);
        WATCH_HANDLERS.lock().unwrap_or_else(PoisonError::into_inner).insert(id, handler);
        PropertyWatch { id, registered: Vec::new() }
    }

    /// Listens to `selector` (global scope) of `object`. A failure is logged and returned; most
    /// callers let the capture run on without that listener.
    fn add(&mut self, object: AudioObjectID, selector: u32, what: &str) -> Result<(), String> {
        let status = unsafe {
            AudioObjectAddPropertyListener(object, &address(selector), property_listener, self.id as *mut c_void)
        };
        match check(status, what) {
            Ok(()) => {
                self.registered.push((object, selector));
                Ok(())
            }
            Err(e) => {
                log(&format!("listener: {e}"));
                Err(e)
            }
        }
    }
}

impl Drop for PropertyWatch {
    fn drop(&mut self) {
        for (object, selector) in self.registered.drain(..) {
            unsafe {
                AudioObjectRemovePropertyListener(object, &address(selector), property_listener, self.id as *mut c_void);
            }
        }
        WATCH_HANDLERS.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.id);
    }
}


/// Process objects of all processes that currently use audio.
fn process_objects() -> Result<Vec<AudioObjectID>, String> {
    let mut size = 0u32;
    check(
        unsafe { AudioObjectGetPropertyDataSize(SYSTEM_OBJECT, &address(PROCESS_OBJECT_LIST), 0, ptr::null(), &mut size) },
        "process list size",
    )?;
    let mut ids = vec![0 as AudioObjectID; size as usize / std::mem::size_of::<AudioObjectID>()];
    check(
        unsafe {
            AudioObjectGetPropertyData(
                SYSTEM_OBJECT,
                &address(PROCESS_OBJECT_LIST),
                0,
                ptr::null(),
                &mut size,
                ids.as_mut_ptr() as *mut c_void,
            )
        },
        "process list",
    )?;
    ids.truncate(size as usize / std::mem::size_of::<AudioObjectID>());
    Ok(ids)
}

/// libproc's `PROC_PPID_ONLY`.
const PROC_PPID_ONLY: u32 = 6;

/// The direct children of `pid` (empty when it has none or cannot be read).
fn child_pids(pid: i32) -> Vec<i32> {
    if pid <= 0 {
        return Vec::new();
    }
    let needed = unsafe { proc_listpids(PROC_PPID_ONLY, pid as u32, ptr::null_mut(), 0) };
    if needed <= 0 {
        return Vec::new();
    }
    // some room for children that start between the two calls
    let mut pids = vec![0i32; needed as usize / std::mem::size_of::<i32>() + 16];
    let written = unsafe {
        proc_listpids(
            PROC_PPID_ONLY,
            pid as u32,
            pids.as_mut_ptr() as *mut c_void,
            (pids.len() * std::mem::size_of::<i32>()) as i32,
        )
    };
    if written <= 0 {
        return Vec::new();
    }
    pids.truncate(written as usize / std::mem::size_of::<i32>());
    pids.retain(|&p| p > 0);
    pids
}

/// Process objects of Diddy's processes that currently use audio, sorted: the app, everything
/// below it in the process tree (Electron's renderer, GPU and utility processes), this helper and
/// anything macOS attributes to the app.
fn our_process_objects(app_pid: i32) -> Result<Vec<AudioObjectID>, String> {
    let own_pid = std::process::id() as i32;
    let tree = descendants(app_pid, child_pids);
    let mut ours: Vec<AudioObjectID> = process_objects()?
        .into_iter()
        .filter(|&object| {
            let Ok(pid) = get_pod::<i32>(object, PROCESS_PID, "process pid") else { return false };
            let responsible = unsafe { responsibility_get_pid_responsible_for_pid(pid) };
            is_ours(pid, responsible, app_pid, own_pid, &tree)
        })
        .collect();
    ours.sort_unstable();
    Ok(ours)
}

/// The device clocking the aggregate and the rates the capture was built for.
#[derive(Clone, Copy, Debug, PartialEq)]
struct OutputState {
    device: AudioObjectID,
    device_rate: f64,
    tap_rate: f64,
}

/// The tap must be rebuilt when the default output moved or a rate changed (or cannot be read).
fn output_moved(built_for: OutputState, now: Option<OutputState>) -> bool {
    match now {
        None => true,
        Some(now) => {
            now.device != built_for.device
                || (now.device_rate - built_for.device_rate).abs() > 0.5
                || (now.tap_rate - built_for.tap_rate).abs() > 0.5
        }
    }
}

/// What changed while a tap was being built: compared once its listeners are registered.
/// Unreadable values count as changed, so the helper looks again.
fn start_drift(
    built_for: OutputState,
    output_now: Option<OutputState>,
    excluded: &[AudioObjectID],
    ours_now: Option<&[AudioObjectID]>,
) -> TapChangeSet {
    TapChangeSet {
        processes: ours_now != Some(excluded),
        output: output_moved(built_for, output_now),
    }
}

fn current_output(tap: AudioObjectID) -> Option<OutputState> {
    let device: AudioObjectID = get_pod(SYSTEM_OBJECT, DEFAULT_OUTPUT_DEVICE, "default output device").ok()?;
    let device_rate: f64 = get_pod(device, NOMINAL_SAMPLE_RATE, "output rate").ok()?;
    let format: AudioStreamBasicDescription = get_pod(tap, TAP_FORMAT, "tap format").ok()?;
    Some(OutputState { device, device_rate, tap_rate: format.sample_rate })
}

pub struct TapCapture {
    tap: AudioObjectID,
    device: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
    state: *mut CallbackState,
    pub sample_rate: f64,
    /// kept to change the excluded processes of the live tap
    description: Retained<AnyObject>,
    excluded: Vec<AudioObjectID>,
    output: OutputState,
    changes: Arc<TapChanges>,
    watch: Option<PropertyWatch>,
}

// The raw pointers are only touched again in stop(), after the IOProc has been stopped; the
// description is only used by the thread that owns the capture.
unsafe impl Send for TapCapture {}

/// Set by the listeners, taken by the helper's loop.
#[derive(Default)]
struct TapChanges {
    processes: AtomicBool,
    output: AtomicBool,
}

/// What changed since the last look (see [`TapCapture::take_changes`]).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TapChangeSet {
    /// the list of audio processes changed: a new or restarted process of ours may need excluding
    pub processes: bool,
    /// default output device, its rate or the tap format changed
    pub output: bool,
}

struct CallbackState {
    tx: SyncSender<Vec<u8>>,
}

extern "C" fn io_proc(
    _device: AudioObjectID,
    _now: *const c_void,
    input: *const AudioBufferList,
    _input_time: *const c_void,
    _output: *mut AudioBufferList,
    _output_time: *const c_void,
    client: *mut c_void,
) -> OSStatus {
    if input.is_null() || client.is_null() {
        return 0;
    }
    let state = unsafe { &*(client as *const CallbackState) };
    // Read the variable-length AudioBufferList via raw field pointers rather than `&AudioBufferList`,
    // whose Rust type covers only `[AudioBuffer; 1]`.
    let count = unsafe { ptr::addr_of!((*input).number_buffers).read() } as usize;
    let buffers_ptr = unsafe { ptr::addr_of!((*input).buffers) as *const AudioBuffer };
    let buffers = if count == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(buffers_ptr, count) }
    };
    let bytes = |b: &AudioBuffer| -> &[u8] {
        if b.data.is_null() {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(b.data as *const u8, b.data_byte_size as usize) }
        }
    };
    let out: Vec<u8> = match buffers {
        [] => return 0,
        // one buffer: interleaved (stereo, or mono that is doubled)
        [only] => match only.number_channels {
            2 => bytes(only).to_vec(),
            // One allocation per callback; the real-time thread must not allocate per sample.
            1 => {
                let data = bytes(only);
                let mut out = Vec::with_capacity(data.len() / 4 * 8);
                for sample in data.chunks_exact(4) {
                    out.extend_from_slice(sample);
                    out.extend_from_slice(sample);
                }
                out
            }
            n if n > 2 => {
                let data = bytes(only);
                let frame = 4 * n as usize;
                let mut out = Vec::with_capacity(data.len() / frame * 8);
                for f in data.chunks_exact(frame) {
                    out.extend_from_slice(&f[..8]);
                }
                out
            }
            _ => return 0,
        },
        // one buffer per channel: interleave the first two
        [left, right, ..] => {
            let (l, r) = (bytes(left), bytes(right));
            let frames = l.len().min(r.len()) / 4;
            let mut out = Vec::with_capacity(frames * 8);
            for i in 0..frames {
                out.extend_from_slice(&l[i * 4..i * 4 + 4]);
                out.extend_from_slice(&r[i * 4..i * 4 + 4]);
            }
            out
        }
    };
    // never block the real-time thread: drop the chunk when the reader lags
    let _ = state.tx.try_send(out);
    0
}

impl TapCapture {
    /// Starts capturing everything except `app_pid`, its helpers and this process.
    pub fn start(tx: SyncSender<Vec<u8>>, app_pid: i32) -> Result<TapCapture, String> {
        let class = AnyClass::get(c"CATapDescription")
            .ok_or("system audio needs macOS 14.2 or newer")?;
        let excluded = our_process_objects(app_pid)?;
        log(&format!("tap excludes {} of our processes", excluded.len()));
        let excluded_list = process_array(&excluded);

        // init… may return nil; a non-optional Retained would abort the helper on nil.
        let description: Retained<AnyObject> = unsafe {
            let allocated: Allocated<AnyObject> = msg_send![class, alloc];
            let description: Option<Retained<AnyObject>> =
                msg_send![allocated, initStereoGlobalTapButExcludeProcesses: &*excluded_list];
            description
        }
        .ok_or("could not create the tap description")?;
        // An unknown selector raises an Objective-C exception, which aborts this process (that
        // happened with a wrong setter name). So every optional setter is checked first.
        let responds = |selector: Sel| description.class().responds_to(selector);
        unsafe {
            if responds(sel!(setPrivate:)) {
                let _: () = msg_send![&*description, setPrivate: true];
            } else {
                log("tap: setPrivate: missing, the tap is visible to other apps");
            }
            if responds(sel!(setName:)) {
                let name = NSString::from_str("Diddy screen share audio");
                let _: () = msg_send![&*description, setName: &*name];
            }
        }
        if !responds(sel!(UUID)) {
            return Err("tap description has no UUID".into());
        }
        let tap_uid: Retained<NSString> = unsafe {
            let uuid: Option<Retained<AnyObject>> = msg_send![&*description, UUID];
            let uuid = uuid.ok_or("tap description has no UUID")?;
            let uid: Option<Retained<NSString>> = msg_send![&*uuid, UUIDString];
            uid
        }
        .ok_or("tap UUID has no string form")?;

        let mut tap: AudioObjectID = 0;
        check(
            unsafe { AudioHardwareCreateProcessTap(Retained::as_ptr(&description) as *mut AnyObject, &mut tap) },
            "create process tap",
        )?;
        let cleanup_tap = |tap| unsafe {
            AudioHardwareDestroyProcessTap(tap);
        };

        let format: AudioStreamBasicDescription = match get_pod(tap, TAP_FORMAT, "tap format") {
            Ok(f) => f,
            Err(e) => {
                cleanup_tap(tap);
                return Err(e);
            }
        };
        log(&format!(
            "tap format rate={} channels={} non_interleaved={}",
            format.sample_rate,
            format.channels_per_frame,
            format.format_flags & FORMAT_FLAG_NON_INTERLEAVED != 0
        ));

        let output_device: AudioObjectID = match get_pod(SYSTEM_OBJECT, DEFAULT_OUTPUT_DEVICE, "default output device") {
            Ok(device) => device,
            Err(e) => {
                cleanup_tap(tap);
                return Err(e);
            }
        };
        let output = OutputState {
            device: output_device,
            device_rate: get_pod(output_device, NOMINAL_SAMPLE_RATE, "output rate").unwrap_or(0.0),
            tap_rate: format.sample_rate,
        };
        let device = match create_aggregate(&tap_uid) {
            Ok(device) => device,
            Err(e) => {
                cleanup_tap(tap);
                return Err(e);
            }
        };

        let state = Box::into_raw(Box::new(CallbackState { tx }));
        let mut proc_id: AudioDeviceIOProcID = ptr::null_mut();
        let status = unsafe { AudioDeviceCreateIOProcID(device, io_proc, state as *mut c_void, &mut proc_id) };
        if status != 0 {
            unsafe {
                AudioHardwareDestroyAggregateDevice(device);
                drop(Box::from_raw(state));
            }
            cleanup_tap(tap);
            return Err(format!("create io proc failed ({status})"));
        }
        let changes = Arc::new(TapChanges::default());
        let watch = match watch_tap(&changes, tap, output_device) {
            Ok(watch) => watch,
            Err(e) => {
                unsafe {
                    AudioDeviceDestroyIOProcID(device, proc_id);
                    AudioHardwareDestroyAggregateDevice(device);
                    drop(Box::from_raw(state));
                }
                cleanup_tap(tap);
                return Err(e);
            }
        };
        // A change between the snapshots above and the listeners would otherwise go unnoticed
        // until the next one: compare again now that the listeners run, and hand any difference
        // to the helper's loop like a notification.
        let drift = start_drift(
            output,
            current_output(tap),
            &excluded,
            our_process_objects(app_pid).ok().as_deref(),
        );
        if drift.output {
            changes.output.store(true, Ordering::SeqCst);
        }
        if drift.processes {
            changes.processes.store(true, Ordering::SeqCst);
        }
        if drift != TapChangeSet::default() {
            log(&format!("tap: changed while starting {drift:?}"));
        }
        let capture = TapCapture {
            tap,
            device,
            proc_id,
            state,
            sample_rate: format.sample_rate,
            description,
            excluded,
            output,
            changes,
            watch: Some(watch),
        };
        let status = unsafe { AudioDeviceStart(device, proc_id) };
        if status != 0 {
            capture.stop();
            return Err(format!("start audio device failed ({status})"));
        }
        Ok(capture)
    }

    /// What the listeners saw since the last call.
    pub fn take_changes(&self) -> TapChangeSet {
        TapChangeSet {
            processes: self.changes.processes.swap(false, Ordering::SeqCst),
            output: self.changes.output.swap(false, Ordering::SeqCst),
        }
    }

    /// True when the default output device or a rate is no longer what tap and aggregate were
    /// built for. The aggregate is clocked by the old device, so it has to be rebuilt.
    pub fn output_moved(&self) -> bool {
        output_moved(self.output, current_output(self.tap))
    }

    /// Excludes Diddy's processes that started audio (or restarted) after the tap was made.
    /// Returns whether the list changed. An error means the live tap could not be updated; the
    /// caller then rebuilds the tap, which takes a fresh snapshot.
    pub fn update_exclusions(&mut self, app_pid: i32) -> Result<bool, String> {
        let now = our_process_objects(app_pid)?;
        if now == self.excluded {
            return Ok(false);
        }
        if !self.description.class().responds_to(sel!(setProcesses:)) {
            return Err("tap description cannot change its processes".into());
        }
        let list = process_array(&now);
        unsafe {
            let _: () = msg_send![&*self.description, setProcesses: &*list];
        }
        let description = Retained::as_ptr(&self.description);
        check(
            unsafe {
                AudioObjectSetPropertyData(
                    self.tap,
                    &address(TAP_DESCRIPTION),
                    0,
                    ptr::null(),
                    std::mem::size_of::<*const AnyObject>() as u32,
                    &description as *const _ as *const c_void,
                )
            },
            "update tap description",
        )?;
        log(&format!("tap now excludes {} of our processes", now.len()));
        self.excluded = now;
        Ok(true)
    }

    pub fn stop(self) {
        let TapCapture { tap, device, proc_id, state, watch, .. } = self;
        // no notification may arrive for a capture that is being torn down
        drop(watch);
        let (stop_status, destroy_proc_status, destroy_dev_status, destroy_tap_status) = unsafe {
            (
                AudioDeviceStop(device, proc_id),
                AudioDeviceDestroyIOProcID(device, proc_id),
                AudioHardwareDestroyAggregateDevice(device),
                AudioHardwareDestroyProcessTap(tap),
            )
        };
        if stop_status != 0 {
            log(&format!("tap: stop audio device failed ({stop_status})"));
        }
        if destroy_proc_status != 0 {
            log(&format!("tap: destroy io proc failed ({destroy_proc_status})"));
        }
        if destroy_dev_status != 0 {
            log(&format!("tap: destroy aggregate device failed ({destroy_dev_status})"));
        }
        if destroy_tap_status != 0 {
            log(&format!("tap: destroy process tap failed ({destroy_tap_status})"));
        }
        // Only free CallbackState when Core Audio confirmed the IOProc is unregistered; leaking one
        // small struct on teardown failure avoids a use-after-free on the real-time audio thread.
        if destroy_proc_status == 0 {
            unsafe { drop(Box::from_raw(state)) };
        } else {
            log("tap: keeping callback state because IOProc teardown did not return ok");
        }
    }
}

fn process_array(objects: &[AudioObjectID]) -> Retained<NSArray<NSNumber>> {
    let numbers: Vec<Retained<NSNumber>> = objects.iter().map(|&o| NSNumber::new_u32(o)).collect();
    NSArray::from_retained_slice(&numbers)
}

/// Listens for new audio processes, default output changes, and rate changes of the output
/// device and the tap. The callbacks only set flags; the helper's loop does the work.
///
/// Without the process list listener, Diddy helpers started later (the call's renderer, a new
/// audio process) would never be excluded and the share would echo the call back, so that one
/// failing aborts the capture. The others only cost a rebuild on output changes.
fn watch_tap(
    changes: &Arc<TapChanges>,
    tap: AudioObjectID,
    output_device: AudioObjectID,
) -> Result<PropertyWatch, String> {
    let flags = changes.clone();
    let mut watch = PropertyWatch::new(Arc::new(move |_object, selector| {
        if selector == PROCESS_OBJECT_LIST {
            flags.processes.store(true, Ordering::SeqCst);
        } else {
            flags.output.store(true, Ordering::SeqCst);
        }
    }));
    watch.add(SYSTEM_OBJECT, PROCESS_OBJECT_LIST, "process list listener")?;
    let _ = watch.add(SYSTEM_OBJECT, DEFAULT_OUTPUT_DEVICE, "default output listener");
    let _ = watch.add(output_device, NOMINAL_SAMPLE_RATE, "output rate listener");
    let _ = watch.add(output_device, DEVICE_IS_ALIVE, "output alive listener");
    let _ = watch.add(tap, TAP_FORMAT, "tap format listener");
    Ok(watch)
}

/// Builds a tap-only private aggregate device (no physical subdevices). Including the default
/// output device would also expose microphone / line-in streams on duplex hardware ahead of the
/// tap buffers in the IOProc input list, which could bypass microphone mute during screen share.
fn create_aggregate(tap_uid: &NSString) -> Result<AudioObjectID, String> {
    let s = NSString::from_str;
    let yes = NSNumber::new_bool(true);
    let no = NSNumber::new_bool(false);
    let any = |o: &NSString| -> Retained<AnyObject> { unsafe { Retained::cast_unchecked(o.retain()) } };
    let any_n = |o: &NSNumber| -> Retained<AnyObject> { unsafe { Retained::cast_unchecked(o.retain()) } };

    let tap_entry: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_retained_objects(
        &[&*s("uid"), &*s("drift")],
        &[any(tap_uid), any_n(&yes)],
    );
    let taps = NSArray::from_retained_slice(&[tap_entry]);
    let subs: Retained<NSArray<AnyObject>> = NSArray::from_retained_slice(&[]);
    // unique per helper process and per rebuild, so an aggregate that is still being torn down
    // never collides with its successor
    static AGGREGATES: AtomicU32 = AtomicU32::new(0);
    let aggregate_uid = s(&format!(
        "app.diddy.desktop.tap.{}.{}",
        std::process::id(),
        AGGREGATES.fetch_add(1, Ordering::SeqCst)
    ));

    let description: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_retained_objects(
        &[
            &*s("name"),
            &*s("uid"),
            &*s("private"),
            &*s("stacked"),
            &*s("tapautostart"),
            &*s("subdevices"),
            &*s("taps"),
        ],
        &[
            any(&s("Diddy screen share audio")),
            any(&aggregate_uid),
            any_n(&yes),
            any_n(&no),
            any_n(&yes),
            unsafe { Retained::cast_unchecked(subs) },
            unsafe { Retained::cast_unchecked(taps) },
        ],
    );
    let mut device: AudioObjectID = 0;
    check(
        unsafe { AudioHardwareCreateAggregateDevice(Retained::as_ptr(&description) as *const c_void, &mut device) },
        "create aggregate device",
    )?;
    Ok(device)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tap_is_rebuilt_only_when_the_output_really_moved() {
        let built = OutputState { device: 50, device_rate: 48_000.0, tap_rate: 48_000.0 };
        assert!(!output_moved(built, Some(built)));
        // AirPods connected: another device, often another rate
        assert!(output_moved(built, Some(OutputState { device: 60, ..built })));
        assert!(output_moved(built, Some(OutputState { device_rate: 44_100.0, ..built })));
        assert!(output_moved(built, Some(OutputState { tap_rate: 24_000.0, ..built })));
        // unreadable state: rebuild (and report an error if that fails)
        assert!(output_moved(built, None));
    }

    #[test]
    fn a_tap_that_changed_while_starting_is_flagged_for_the_loop() {
        let built = OutputState { device: 50, device_rate: 48_000.0, tap_rate: 48_000.0 };
        let ours = [3, 9];
        assert_eq!(start_drift(built, Some(built), &ours, Some(&ours)), TapChangeSet::default());
        assert_eq!(
            start_drift(built, Some(built), &ours, Some(&[3, 9, 12])),
            TapChangeSet { processes: true, output: false }
        );
        assert_eq!(
            start_drift(built, Some(OutputState { device: 60, ..built }), &ours, Some(&ours)),
            TapChangeSet { processes: false, output: true }
        );
        assert_eq!(start_drift(built, None, &ours, None), TapChangeSet { processes: true, output: true });
    }

    #[test]
    fn this_process_has_a_readable_child_list() {
        // our own children: none, but the call must not fail or hang
        assert!(child_pids(std::process::id() as i32).is_empty());
        assert!(child_pids(-1).is_empty());
    }
}
