//! Live Python parser: one long-lived Python process per connection runs the
//! user's `parse(line, raw)` on every completed RX line.
//!
//! The frontend splits RX into lines (App.tsx flushBuffer) and hands finished
//! lines to `parser_feed`, which never blocks: lines go into a bounded queue
//! and are dropped (and counted) when the parser falls behind, so the raw
//! terminal display never waits on Python. A worker task feeds the queue to
//! the process one line at a time over a JSON-lines protocol — see
//! parser_harness.py — and emits each reply as a `parser-output` event.

use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, watch};

const HARNESS: &str = include_str!("parser_harness.py");

/// Lines waiting for the parser; beyond this new lines are skipped
const QUEUE_CAPACITY: usize = 1000;
/// One parse() call taking longer than this logs a warning…
const SLOW_WARN: Duration = Duration::from_secs(1);
/// …and longer than this stops the parser (it is presumed hung)
const HANG_LIMIT: Duration = Duration::from_secs(5);
/// Loading the script plus setup() — generous: a first import of a heavy
/// library (pandas, numpy) can take a while on a cold start
const STARTUP_LIMIT: Duration = Duration::from_secs(30);
const DETECT_LIMIT: Duration = Duration::from_secs(5);
/// On disconnect, lines already queued still get parsed for this long
const DRAIN_LIMIT: Duration = Duration::from_secs(1);
const DROP_REPORT_INTERVAL: Duration = Duration::from_secs(10);
/// stderr (the script's print() output) shown per second before throttling
const STDERR_LINES_PER_SEC: u32 = 50;
/// parse() errors shown per second — one per line at a high data rate would
/// bury everything else
const ERRORS_PER_SEC: u32 = 10;
/// "parse() is slow" warnings at most this often
const SLOW_WARN_EVERY: Duration = Duration::from_secs(10);
/// Parsed output goes to the UI in batches: one event per line would flood
/// it at high data rates
const BATCH_INTERVAL: Duration = Duration::from_millis(30);
const BATCH_MAX: usize = 256;

const NOT_FOUND_HINT: &str = "Python 3 was not found. Install it from https://www.python.org/downloads/ \
(on Windows, tick \"Add python.exe to PATH\"), or set the interpreter path in the Parser window.";

// ─── Types shared with the frontend ──────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
pub struct PythonInfo {
    pub path: String,
    pub version: String,
}

/// An error with an optional Python traceback, shown expandable in the UI
#[derive(Serialize, Debug)]
pub struct ParserError {
    pub message: String,
    pub traceback: String,
}

impl ParserError {
    fn msg(message: impl Into<String>) -> Self {
        Self { message: message.into(), traceback: String::new() }
    }
}

#[derive(Deserialize)]
pub struct FeedLine {
    id: String,
    /// Display timestamp of the source line, given back with its output
    ts: String,
    text: String,
    data: Vec<u8>,
}

#[derive(Serialize)]
pub struct StartInfo {
    session: u64,
    python: PythonInfo,
}

#[derive(Serialize)]
pub struct StopInfo {
    dropped: u64,
}

#[derive(Serialize)]
pub struct TestResult {
    python: Option<PythonInfo>,
    out: Vec<String>,
    error: Option<String>,
    traceback: Option<String>,
    stderr: Vec<String>,
}

#[derive(Serialize, Clone)]
struct OutputItem {
    /// The FeedLine this answers — lets the UI place output under its source
    id: String,
    ts: String,
    out: Vec<String>,
    error: Option<String>,
    traceback: Option<String>,
}

#[derive(Serialize, Clone)]
struct OutputEvent {
    session: u64,
    items: Vec<OutputItem>,
}

#[derive(Serialize, Clone)]
struct LogEvent {
    session: u64,
    /// "stderr" (the script's own output) or "warning" (from ORYX)
    kind: &'static str,
    text: String,
}

#[derive(Serialize, Clone)]
struct ExitEvent {
    session: u64,
    error: String,
}

/// One JSON line from the harness
#[derive(Deserialize, Default)]
struct Reply {
    #[serde(default)]
    ready: bool,
    fatal: Option<String>,
    id: Option<String>,
    #[serde(default)]
    out: Vec<String>,
    error: Option<String>,
    traceback: Option<String>,
}

// ─── Finding Python ──────────────────────────────────────────────────────────

fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

fn candidates() -> Vec<(&'static str, &'static [&'static str])> {
    if cfg!(windows) {
        vec![("py", &["-3"]), ("python", &[]), ("python3", &[])]
    } else if cfg!(target_os = "macos") {
        // Apps started from Finder get a minimal PATH without Homebrew
        vec![
            ("python3", &[]),
            ("/opt/homebrew/bin/python3", &[]),
            ("/usr/local/bin/python3", &[]),
            ("python", &[]),
        ]
    } else {
        vec![("python3", &[]), ("python", &[])]
    }
}

/// Runs `program args` as Python and asks for its real executable and version.
/// Spawning that executable directly (not a launcher like `py`) means killing
/// it really ends Python.
async fn probe(program: &str, args: &[&str]) -> Option<PythonInfo> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .args(["-c", "import sys; print(sys.executable); print('%d.%d.%d' % sys.version_info[:3])"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    no_window(&mut cmd);
    let out = tokio::time::timeout(DETECT_LIMIT, cmd.output()).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines().map(str::trim);
    let exe = lines.next()?;
    let version = lines.next()?;
    if !version.starts_with("3.") {
        return None;
    }
    let path = if exe.is_empty() { program.to_string() } else { exe.to_string() };
    Some(PythonInfo { path, version: version.to_string() })
}

async fn resolve(custom: Option<&str>) -> Result<PythonInfo, ParserError> {
    if let Some(path) = custom.map(str::trim).filter(|p| !p.is_empty()) {
        return probe(path, &[])
            .await
            .ok_or_else(|| ParserError::msg(format!("\"{path}\" is not a working Python 3 interpreter. Fix the path in the Parser window or clear it to auto-detect.")));
    }
    for (program, args) in candidates() {
        if let Some(info) = probe(program, args).await {
            return Ok(info);
        }
    }
    Err(ParserError::msg(NOT_FOUND_HINT))
}

// ─── The harness process ─────────────────────────────────────────────────────

/// Python plus every process the script starts: dropping the tree kills
/// them all, so a subprocess the script launched can't outlive the session.
#[cfg(windows)]
mod tree {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// A job object that kills its processes when its handle is closed
    pub struct ProcessTree(HANDLE);

    // The handle is only closed (in Drop), never shared
    unsafe impl Send for ProcessTree {}

    impl ProcessTree {
        pub fn attach(child: &tokio::process::Child) -> Self {
            // SAFETY: plain Win32 calls on a handle we own; failures leave a
            // null/unassigned job, and the process is still killed directly.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Self(job);
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if let Some(handle) = child.raw_handle() {
                    AssignProcessToJobObject(job, handle as HANDLE);
                }
                Self(job)
            }
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: we own the handle and close it once
                unsafe { CloseHandle(self.0) };
            }
        }
    }
}

#[cfg(unix)]
mod tree {
    /// The process group Python leads (spawned with process_group(0))
    pub struct ProcessTree(Option<i32>);

    impl ProcessTree {
        pub fn attach(child: &tokio::process::Child) -> Self {
            Self(child.id().and_then(|p| i32::try_from(p).ok()))
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            if let Some(pgid) = self.0 {
                // SAFETY: signals only the group Python was started in
                unsafe { libc::killpg(pgid, libc::SIGKILL) };
            }
        }
    }
}

struct Proc {
    child: Child,
    tree: tree::ProcessTree,
}

impl Proc {
    /// Kills Python and everything it started; reaps it in the background
    fn kill(self, reap: bool) {
        let Proc { mut child, tree } = self;
        let _ = child.start_kill();
        drop(tree);
        if reap {
            tauri::async_runtime::spawn(async move { let _ = child.wait().await; });
        }
    }
}

struct Harness {
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
}

/// Starts Python with the harness and loads `code`. Returns once the script
/// is loaded and setup() has run, or with the script's error. stderr lines
/// arrive on the returned channel from the start (so setup()'s print output
/// can't fill the pipe and stall it).
async fn spawn_harness(
    python: &PythonInfo,
    code: &str,
) -> Result<(Harness, Proc, mpsc::UnboundedReceiver<String>), ParserError> {
    let mut cmd = Command::new(&python.path);
    cmd.arg("-u")
        .arg("-c")
        .arg(HARNESS)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Relative paths in the script (open("data.csv")) resolve from the home folder
    if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        cmd.current_dir(home);
    }
    no_window(&mut cmd);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd
        .spawn()
        .map_err(|e| ParserError::msg(format!("Could not start {}: {e}", python.path)))?;
    // Before the script runs, so anything it starts joins the tree
    let tree = tree::ProcessTree::attach(&child);

    let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        Proc { child, tree }.kill(true);
        return Err(ParserError::msg("Could not open pipes to the Python process"));
    };
    let mut proc = Proc { child, tree };

    let (err_tx, err_rx) = mpsc::unbounded_channel();
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if err_tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut h = Harness { stdin, stdout: BufReader::new(stdout).lines() };
    let init = serde_json::json!({ "code": code }).to_string() + "\n";
    let sent = async {
        h.stdin.write_all(init.as_bytes()).await?;
        h.stdin.flush().await
    }
    .await;

    let fail = |proc: Proc, e: ParserError| {
        proc.kill(true);
        Err(e)
    };

    if sent.is_err() {
        return fail(proc, ParserError::msg("The Python process closed its input during startup"));
    }

    match tokio::time::timeout(STARTUP_LIMIT, h.stdout.next_line()).await {
        Err(_) => fail(proc, ParserError::msg(format!(
            "The script did not finish loading within {} s — is setup() blocking?",
            STARTUP_LIMIT.as_secs()
        ))),
        Ok(Ok(Some(line))) => match serde_json::from_str::<Reply>(&line) {
            Ok(r) if r.ready => Ok((h, proc, err_rx)),
            Ok(Reply { fatal: Some(message), traceback, .. }) => {
                fail(proc, ParserError { message, traceback: traceback.unwrap_or_default() })
            }
            _ => fail(proc, ParserError::msg(format!("Unexpected output from the parser: {line}"))),
        },
        Ok(_) => {
            // Exited before replying: whatever it printed to stderr says why
            let mut err_rx = err_rx;
            let _ = tokio::time::timeout(Duration::from_millis(500), proc.child.wait()).await;
            let mut tail = Vec::new();
            while let Ok(l) = err_rx.try_recv() {
                tail.push(l);
            }
            fail(proc, ParserError { message: "Python exited during startup".into(), traceback: tail.join("\n") })
        }
    }
}

fn to_hex(data: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(data.len() * 2);
    for &b in data {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 0xf) as usize] as char);
    }
    s
}

enum Exchange {
    Reply(Reply),
    /// Shutdown requested while waiting
    Stopped,
}

/// Sends one line and waits for its reply. `on_slow` runs once if parse()
/// passes SLOW_WARN; past HANG_LIMIT this gives up with an error.
async fn exchange(
    h: &mut Harness,
    id: &str,
    text: &str,
    data: &[u8],
    shutdown: &mut watch::Receiver<bool>,
    mut on_slow: impl FnMut(),
) -> Result<Exchange, String> {
    let msg = serde_json::json!({ "id": id, "text": text, "hex": to_hex(data) }).to_string() + "\n";
    let write = async {
        h.stdin.write_all(msg.as_bytes()).await?;
        h.stdin.flush().await
    };
    if write.await.is_err() {
        return Err("The Python process stopped unexpectedly".into());
    }
    // Fixed deadlines: output that isn't the reply must not restart the clock
    let sent = tokio::time::Instant::now();
    let mut warned = false;
    loop {
        let deadline = sent + if warned { HANG_LIMIT } else { SLOW_WARN };
        tokio::select! {
            _ = shutdown.changed() => return Ok(Exchange::Stopped),
            r = tokio::time::timeout_at(deadline, h.stdout.next_line()) => match r {
                Ok(Ok(Some(line))) => {
                    let Ok(reply) = serde_json::from_str::<Reply>(&line) else { continue };
                    if reply.id.as_deref() == Some(id) {
                        return Ok(Exchange::Reply(reply));
                    }
                }
                Ok(Ok(None)) => return Err("The Python process exited unexpectedly".into()),
                Ok(Err(e)) => return Err(format!("Reading the parser's output failed: {e}")),
                Err(_) if !warned => {
                    warned = true;
                    on_slow();
                }
                Err(_) => return Err(format!(
                    "parse() did not return within {} s, so the parser was stopped. Reconnect to restart it.",
                    HANG_LIMIT.as_secs()
                )),
            }
        }
    }
}

// ─── Session state ───────────────────────────────────────────────────────────

struct ParserHandle {
    session: u64,
    /// Python version, for a reloaded window's status bar
    version: String,
    tx: mpsc::Sender<FeedLine>,
    shutdown: watch::Sender<bool>,
    child: Arc<Mutex<Option<Proc>>>,
    dropped: Arc<AtomicU64>,
    worker: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Default)]
pub struct ParserState {
    inner: Mutex<Option<ParserHandle>>,
    sessions: AtomicU64,
}

/// Kills the process (if still running) and reaps it in the background
fn kill_child(slot: &Mutex<Option<Proc>>, reap: bool) {
    if let Some(proc) = slot.lock().ok().and_then(|mut g| g.take()) {
        proc.kill(reap);
    }
}

impl ParserState {
    fn take(&self) -> Option<ParserHandle> {
        self.inner.lock().ok().and_then(|mut g| g.take())
    }

    /// Ends the session. `drain`: let the worker parse what is already
    /// queued (up to DRAIN_LIMIT) before the process is killed.
    fn stop(&self, drain: bool, reap: bool) -> u64 {
        let Some(h) = self.take() else { return 0 };
        let dropped = h.dropped.load(Ordering::SeqCst);
        let ParserHandle { tx, shutdown, child, worker, .. } = h;
        drop(tx); // the worker ends once the queue is empty
        if drain {
            tauri::async_runtime::spawn(async move {
                let _ = tokio::time::timeout(DRAIN_LIMIT, worker).await;
                let _ = shutdown.send(true);
                kill_child(&child, true);
            });
        } else {
            let _ = shutdown.send(true);
            kill_child(&child, reap);
        }
        dropped
    }

    /// App exit: kill without waiting on the async runtime
    pub fn kill_now(&self) {
        self.stop(false, false);
    }
}

struct Emit {
    app: AppHandle,
    session: u64,
}

impl Emit {
    fn log(&self, kind: &'static str, text: String) {
        let _ = self.app.emit("parser-log", LogEvent { session: self.session, kind, text });
    }
}

/// At most `per_sec` events per one-second window; the rest are counted
struct Throttle {
    per_sec: u32,
    window: tokio::time::Instant,
    shown: u32,
    hidden: u64,
}

impl Throttle {
    fn new(per_sec: u32) -> Self {
        Self { per_sec, window: tokio::time::Instant::now(), shown: 0, hidden: 0 }
    }

    /// Once the window is over: starts a new one and returns how many were held back
    fn take_hidden(&mut self) -> u64 {
        if self.window.elapsed() < Duration::from_secs(1) {
            return 0;
        }
        let hidden = self.hidden;
        *self = Self::new(self.per_sec);
        hidden
    }

    fn allow(&mut self) -> bool {
        if self.shown < self.per_sec {
            self.shown += 1;
            true
        } else {
            self.hidden += 1;
            false
        }
    }
}

async fn run_session(
    emit: Emit,
    mut h: Harness,
    mut rx: mpsc::Receiver<FeedLine>,
    mut shutdown: watch::Receiver<bool>,
    dropped: Arc<AtomicU64>,
    child: Arc<Mutex<Option<Proc>>>,
) {
    let mut reported = 0u64;
    let mut report = tokio::time::interval(DROP_REPORT_INTERVAL);
    report.tick().await;
    let mut second = tokio::time::interval(Duration::from_secs(1));
    let mut flush = tokio::time::interval(BATCH_INTERVAL);
    flush.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut errors = Throttle::new(ERRORS_PER_SEC);
    let mut last_slow: Option<tokio::time::Instant> = None;
    let mut batch: Vec<OutputItem> = Vec::new();

    let send_batch = |batch: &mut Vec<OutputItem>| {
        if !batch.is_empty() {
            let _ = emit.app.emit("parser-output", OutputEvent { session: emit.session, items: std::mem::take(batch) });
        }
    };
    let report_hidden_errors = |batch: &mut Vec<OutputItem>, errors: &mut Throttle| {
        let hidden = errors.take_hidden();
        if hidden > 0 {
            send_batch(batch); // keep the order: the errors shown came first
            emit.log("warning", format!("{hidden} more parser errors were not shown (at most {ERRORS_PER_SEC} per second)"));
        }
    };

    let failure: Option<String> = loop {
        tokio::select! {
            _ = shutdown.changed() => break None,
            _ = flush.tick() => send_batch(&mut batch),
            _ = second.tick() => report_hidden_errors(&mut batch, &mut errors),
            _ = report.tick() => {
                let total = dropped.load(Ordering::SeqCst);
                if total > reported {
                    send_batch(&mut batch);
                    emit.log("warning", format!("Parser is falling behind, {} messages skipped", total - reported));
                    reported = total;
                }
            }
            msg = rx.recv() => {
                let Some(msg) = msg else { break None };
                let slow = || {
                    if last_slow.is_none_or(|t| t.elapsed() >= SLOW_WARN_EVERY) {
                        last_slow = Some(tokio::time::Instant::now());
                        emit.log("warning", format!(
                            "parse() is taking more than {} s on the line from {}", SLOW_WARN.as_secs(), msg.ts));
                    }
                };
                match exchange(&mut h, &msg.id, &msg.text, &msg.data, &mut shutdown, slow).await {
                    Ok(Exchange::Reply(r)) => {
                        let mut error = r.error;
                        if error.is_some() {
                            report_hidden_errors(&mut batch, &mut errors);
                            if !errors.allow() {
                                error = None;
                            }
                        }
                        // Sent even when empty: the UI holds the source line's log
                        // entry until its answer arrives, to keep the file in order
                        let traceback = if error.is_some() { r.traceback } else { None };
                        batch.push(OutputItem { id: msg.id, ts: msg.ts, out: r.out, error, traceback });
                        if batch.len() >= BATCH_MAX {
                            send_batch(&mut batch);
                        }
                    }
                    Ok(Exchange::Stopped) => break None,
                    Err(reason) => break Some(reason),
                }
            }
        }
    };

    // Output of lines parsed while draining on disconnect still counts
    send_batch(&mut batch);
    let hidden = errors.hidden;
    if hidden > 0 {
        emit.log("warning", format!("{hidden} more parser errors were not shown (at most {ERRORS_PER_SEC} per second)"));
    }

    // A failure seen while being stopped is just the kill, not a crash
    if let Some(error) = failure.filter(|_| !*shutdown.borrow()) {
        kill_child(&child, true);
        let _ = emit.app.emit("parser-exited", ExitEvent { session: emit.session, error });
    }
}

/// Forwards the script's stderr as log lines, throttled so a print() per
/// line at a high data rate can't flood the terminal.
async fn pump_stderr(emit: Emit, mut rx: mpsc::UnboundedReceiver<String>) {
    let mut lines = Throttle::new(STDERR_LINES_PER_SEC);
    let mut second = tokio::time::interval(Duration::from_secs(1));
    let report = |lines: &mut Throttle| {
        let hidden = lines.take_hidden();
        if hidden > 0 {
            emit.log("warning", format!("{hidden} more lines of parser output were not shown"));
        }
    };
    loop {
        tokio::select! {
            _ = second.tick() => report(&mut lines),
            line = rx.recv() => {
                let Some(line) = line else { break };
                report(&mut lines);
                if lines.allow() {
                    emit.log("stderr", line);
                }
            }
        }
    }
    if lines.hidden > 0 {
        emit.log("warning", format!("{} more lines of parser output were not shown", lines.hidden));
    }
}

// ─── Commands ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn parser_detect(custom: Option<String>) -> Result<PythonInfo, ParserError> {
    resolve(custom.as_deref()).await
}

/// Starts the parser for a connection (replacing any previous one)
#[tauri::command]
pub async fn parser_start(
    script: String,
    python: Option<String>,
    app: AppHandle,
    state: State<'_, ParserState>,
) -> Result<StartInfo, ParserError> {
    state.stop(false, true);
    let info = resolve(python.as_deref()).await?;
    let (h, proc, err_rx) = spawn_harness(&info, &script).await?;

    let session = state.sessions.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::channel(QUEUE_CAPACITY);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let dropped = Arc::new(AtomicU64::new(0));
    let child = Arc::new(Mutex::new(Some(proc)));

    tauri::async_runtime::spawn(pump_stderr(Emit { app: app.clone(), session }, err_rx));
    let worker = tauri::async_runtime::spawn(run_session(
        Emit { app, session },
        h,
        rx,
        shutdown_rx,
        dropped.clone(),
        child.clone(),
    ));

    let handle = ParserHandle { session, version: info.version.clone(), tx, shutdown: shutdown_tx, child, dropped, worker };
    match state.inner.lock() {
        Ok(mut g) => *g = Some(handle),
        Err(_) => {
            let _ = handle.shutdown.send(true);
            kill_child(&handle.child, true);
            return Err(ParserError::msg("Parser state is unavailable"));
        }
    }
    Ok(StartInfo { session, python: info })
}

/// Queues finished RX lines for the parser. Never waits: when the queue is
/// full the line is skipped and counted.
#[tauri::command]
pub async fn parser_feed(lines: Vec<FeedLine>, app: AppHandle, state: State<'_, ParserState>) -> Result<(), String> {
    let guard = state.inner.lock().map_err(|e| e.to_string())?;
    let Some(h) = guard.as_ref() else { return Ok(()) };
    for line in lines {
        if h.tx.try_send(line).is_err() && h.dropped.fetch_add(1, Ordering::SeqCst) == 0 {
            let _ = app.emit("parser-log", LogEvent {
                session: h.session,
                kind: "warning",
                text: "Parser is falling behind, skipping messages so the terminal keeps up".into(),
            });
        }
    }
    Ok(())
}

#[derive(Serialize)]
pub struct ActiveSession {
    session: u64,
    version: String,
}

/// The running session, if any — lets a reloaded window pick it up again
#[tauri::command]
pub fn parser_status(state: State<'_, ParserState>) -> Option<ActiveSession> {
    state.inner.lock().ok()?.as_ref().map(|h| ActiveSession { session: h.session, version: h.version.clone() })
}

#[tauri::command]
pub fn parser_stop(state: State<'_, ParserState>) -> StopInfo {
    StopInfo { dropped: state.stop(true, true) }
}

/// Runs the script once on one sample, through the same harness, with no
/// connection needed.
#[tauri::command]
pub async fn parser_test(script: String, python: Option<String>, text: String, data: Vec<u8>) -> TestResult {
    let mut result = TestResult { python: None, out: Vec::new(), error: None, traceback: None, stderr: Vec::new() };
    let info = match resolve(python.as_deref()).await {
        Ok(i) => i,
        Err(e) => {
            result.error = Some(e.message);
            return result;
        }
    };
    result.python = Some(info.clone());

    let (mut h, proc, mut err_rx) = match spawn_harness(&info, &script).await {
        Ok(v) => v,
        Err(e) => {
            result.error = Some(e.message);
            result.traceback = Some(e.traceback).filter(|t| !t.is_empty());
            return result;
        }
    };

    let (_keep, mut never) = watch::channel(false);
    match exchange(&mut h, "test", &text, &data, &mut never, || {}).await {
        Ok(Exchange::Reply(r)) => {
            result.out = r.out;
            result.error = r.error;
            result.traceback = r.traceback.filter(|t| !t.is_empty());
        }
        Ok(Exchange::Stopped) => {}
        Err(e) => result.error = Some(e),
    }

    // Closing stdin ends the harness; then collect everything it printed
    drop(h);
    let Proc { mut child, tree } = proc;
    let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
    Proc { child, tree }.kill(true); // also ends anything the script started
    while let Ok(Some(line)) = tokio::time::timeout(Duration::from_millis(200), err_rx.recv()).await {
        result.stderr.push(line);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn python() -> Option<PythonInfo> {
        let p = resolve(None).await.ok();
        if p.is_none() {
            eprintln!("Python 3 not found — skipping parser harness test");
        }
        p
    }

    async fn run(h: &mut Harness, text: &str, data: &[u8]) -> Reply {
        let (_keep, mut never) = watch::channel(false);
        match exchange(h, "1", text, data, &mut never, || {}).await {
            Ok(Exchange::Reply(r)) => r,
            Ok(Exchange::Stopped) => panic!("stopped"),
            Err(e) => panic!("{e}"),
        }
    }

    #[tokio::test]
    async fn parses_lines_and_survives_errors() {
        let Some(py) = python().await else { return };
        let script = "\
count = 0
def setup():
    global count
    count = 100
def parse(line, raw):
    global count
    count += 1
    print('debug output must not corrupt the protocol')
    if line.startswith('boom'):
        raise ValueError('bad line')
    if line == '':
        return None
    if raw == b'\\xff\\x00':
        return raw.hex()
    return [line.upper(), str(count), '']
";
        let (mut h, proc, mut err) = spawn_harness(&py, script).await.expect("start");

        let r = run(&mut h, "temp:1", b"temp:1").await;
        assert_eq!(r.out, vec!["TEMP:1".to_string(), "101".to_string()]);

        let r = run(&mut h, "boom", b"boom").await;
        assert!(r.out.is_empty());
        let e = r.error.expect("error");
        assert!(e.contains("ValueError: bad line") && e.contains("line 10"), "{e}");
        assert!(r.traceback.unwrap_or_default().contains("bad line"));

        // Still alive after the exception, state kept
        let r = run(&mut h, "x", b"x").await;
        assert_eq!(r.out[1], "103");

        let r = run(&mut h, "", b"").await;
        assert!(r.out.is_empty() && r.error.is_none());

        let r = run(&mut h, "\u{fffd}", &[0xff, 0x00]).await;
        assert_eq!(r.out, vec!["ff00".to_string()]);

        let line = tokio::time::timeout(Duration::from_secs(2), err.recv()).await.ok().flatten();
        assert_eq!(line.as_deref(), Some("debug output must not corrupt the protocol"));
        proc.kill(false);
    }

    #[tokio::test]
    async fn reports_startup_errors() {
        let Some(py) = python().await else { return };

        let e = spawn_harness(&py, "def parse(line, raw)\n    return line\n").await.err().expect("syntax error");
        assert!(e.message.contains("SyntaxError") && e.message.contains("line 1"), "{}", e.message);

        let e = spawn_harness(&py, "x = 1\n").await.err().expect("missing parse");
        assert!(e.message.contains("parse(line, raw)"), "{}", e.message);

        let e = spawn_harness(&py, "def setup():\n    1/0\ndef parse(l, r):\n    pass\n").await.err().expect("setup error");
        assert!(e.message.contains("setup()") && e.message.contains("ZeroDivisionError"), "{}", e.message);
    }

    /// Things a script can do that must not break the JSON protocol
    #[tokio::test]
    async fn protocol_survives_hostile_scripts() {
        let Some(py) = python().await else { return };
        let script = "\
import os, sys
def parse(line, raw):
    if line == 'fd':
        os.write(1, b'junk without a newline')
        return 'after fd'
    if line == 'dunder':
        sys.__stdout__.write('junk\\n'); sys.__stdout__.flush()
        return 'after dunder'
    if line == 'surrogate':
        return b'A\\xff'.decode('utf-8', 'surrogateescape')
    if line == 'gen':
        return (s for s in ['a', 'b'])
    if line == 'many':
        return ['x'] * 100000
    if line == 'long':
        return 'y' * 100000
";
        let (mut h, proc, _err) = spawn_harness(&py, script).await.expect("start");
        assert_eq!(run(&mut h, "fd", b"").await.out, vec!["after fd".to_string()]);
        assert_eq!(run(&mut h, "dunder", b"").await.out, vec!["after dunder".to_string()]);
        let r = run(&mut h, "surrogate", b"").await;
        assert_eq!(r.out.len(), 1);
        assert!(r.out[0].starts_with('A'), "{:?}", r.out);
        assert_eq!(run(&mut h, "gen", b"").await.out, vec!["a".to_string(), "b".to_string()]);
        let r = run(&mut h, "many", b"").await;
        assert!(r.out.len() <= 201 && r.out.last().is_some_and(|l| l.contains("more lines")), "{}", r.out.len());
        let r = run(&mut h, "long", b"").await;
        assert!(r.out[0].len() < 5000 && r.out[0].contains("truncated"), "{}", r.out[0].len());
        proc.kill(false);
    }

    #[tokio::test]
    async fn rejects_wrong_parse_signatures() {
        let Some(py) = python().await else { return };
        let e = spawn_harness(&py, "def parse(line):\n    return line\n").await.err().expect("one-argument parse");
        assert!(e.message.contains("(line, raw)"), "{}", e.message);
        let e = spawn_harness(&py, "async def parse(line, raw):\n    return line\n").await.err().expect("async parse");
        assert!(e.message.contains("async"), "{}", e.message);
    }

    /// A thread the script started must not keep Python alive once ORYX is gone
    #[tokio::test]
    async fn exits_when_input_closes_despite_threads() {
        let Some(py) = python().await else { return };
        let script = "\
import threading, time
def setup():
    threading.Thread(target=time.sleep, args=(60,)).start()
def parse(line, raw):
    return line
";
        let (h, mut proc, _err) = spawn_harness(&py, script).await.expect("start");
        drop(h);
        let exited = tokio::time::timeout(Duration::from_secs(3), proc.child.wait()).await;
        proc.kill(false);
        assert!(exited.is_ok(), "Python kept running after its input closed");
    }

    /// A process the script started must die with the parser
    #[tokio::test]
    async fn kills_processes_the_script_started() {
        let Some(py) = python().await else { return };
        let script = "\
import subprocess, sys
proc = None
def setup():
    global proc
    proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
def parse(line, raw):
    return str(proc.pid)
";
        let (mut h, proc, _err) = spawn_harness(&py, script).await.expect("start");
        let pid: u32 = run(&mut h, "pid", b"").await.out[0].parse().expect("pid");
        let alive = |pid: u32| {
            if cfg!(windows) {
                let out = std::process::Command::new("tasklist")
                    .args(["/FI", &format!("PID eq {pid}"), "/NH"])
                    .output()
                    .expect("tasklist");
                String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
            } else {
                std::process::Command::new("kill").args(["-0", &pid.to_string()]).status().is_ok_and(|s| s.success())
            }
        };
        assert!(alive(pid), "subprocess should be running");
        proc.kill(false);
        let mut gone = false;
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if !alive(pid) {
                gone = true;
                break;
            }
        }
        assert!(gone, "the script's subprocess outlived the parser");
    }

    #[test]
    fn hex_encoding() {
        assert_eq!(to_hex(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
    }
}
