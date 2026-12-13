//! Bounded, expiring provider processes. Each parked process belongs to one
//! conversation, account, directory and launch configuration.
use super::*;
use std::sync::{atomic::AtomicUsize, Condvar, OnceLock};

/// How long a single-writer provider waits for a retiring child of the same
/// thread/session to exit before spawning its replacement (`EXIT_GRACE` +
/// `TERM_GRACE` plus a small margin for process-group cleanup).
const RETIRE_WAIT: Duration = Duration::from_secs(5);

fn single_writer(kind: Kind) -> bool {
    matches!(kind, Kind::Codex | Kind::Dsh)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SessionLockKey {
    kind: Kind,
    session: String,
    account: String,
}
impl SessionLockKey {
    fn new(kind: Kind, session: &str, account: &str) -> Option<Self> {
        let session = session.trim();
        (single_writer(kind) && !session.is_empty()).then(|| Self {
            kind,
            session: session.to_owned(),
            account: account.to_owned(),
        })
    }
    fn request(request: &Request) -> Option<Self> {
        Self::new(
            request.kind,
            request.provider_id.as_deref()?,
            &request.settings.account.id,
        )
    }
}

struct RetireState {
    done: Mutex<bool>,
    ready: Condvar,
}
impl RetireState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            done: Mutex::new(false),
            ready: Condvar::new(),
        })
    }
    fn finish(&self) {
        let mut done = self.done.lock().unwrap_or_else(|e| e.into_inner());
        *done = true;
        self.ready.notify_all();
    }
    fn wait_until(&self, deadline: Instant, cancel: Option<&AtomicBool>) -> bool {
        let mut done = self.done.lock().unwrap_or_else(|e| e.into_inner());
        while !*done {
            if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                return false;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let slice = (deadline - now).min(Duration::from_millis(25));
            let (guard, _) = self
                .ready
                .wait_timeout(done, slice)
                .unwrap_or_else(|e| e.into_inner());
            done = guard;
        }
        true
    }
}

fn retiring() -> &'static Mutex<HashMap<SessionLockKey, Vec<Arc<RetireState>>>> {
    static RETIRING: OnceLock<Mutex<HashMap<SessionLockKey, Vec<Arc<RetireState>>>>> =
        OnceLock::new();
    RETIRING.get_or_init(Default::default)
}

struct RetireGuard {
    key: SessionLockKey,
    state: Arc<RetireState>,
}
impl RetireGuard {
    fn register(key: SessionLockKey) -> Self {
        let state = RetireState::new();
        retiring()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(key.clone())
            .or_default()
            .push(state.clone());
        Self { key, state }
    }
}
impl Drop for RetireGuard {
    fn drop(&mut self) {
        self.state.finish();
        let mut map = retiring().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entries) = map.get_mut(&self.key) {
            entries.retain(|entry| !Arc::ptr_eq(entry, &self.state));
            if entries.is_empty() {
                map.remove(&self.key);
            }
        }
    }
}
type WriteRequest = (Vec<u8>, mpsc::Sender<std::io::Result<()>>);
pub(super) struct Input {
    sender: Option<mpsc::Sender<WriteRequest>>,
}
impl Write for Input {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let (reply, result) = mpsc::channel();
        self.sender
            .as_ref()
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Provider input closed")
            })?
            .send((bytes.to_vec(), reply))
            .map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Provider input closed")
            })?;
        result
            .recv_timeout(Duration::from_secs(15))
            .map_err(|error| {
                std::io::Error::new(
                    if error == mpsc::RecvTimeoutError::Timeout {
                        std::io::ErrorKind::TimedOut
                    } else {
                        std::io::ErrorKind::BrokenPipe
                    },
                    "Provider stdin write failed or timed out",
                )
            })??;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
pub(super) struct Wire {
    pub child: std::process::Child,
    pub stdin: Input,
    pub rx: mpsc::Receiver<Result<Vec<u8>, String>>,
    pub tail: Arc<Mutex<Vec<u8>>>,
    reader: Option<thread::JoinHandle<()>>,
    stderr_reader: Option<thread::JoinHandle<()>>,
    writer: Option<thread::JoinHandle<()>>,
    // Single-writer session lock key (Codex / DSH) so retirement can be awaited
    // before another process resumes the same thread or session.
    session_lock: Option<SessionLockKey>,
    retire_guard: Option<RetireGuard>,
    // Held until the child is gone, which may be after `Wire` is dropped.
    _registration: Option<process::Registration>,
    _account: Option<crate::accounts::Tracked>,
}
#[cfg(unix)]
fn spawn_process(command: &mut Command) -> std::io::Result<std::process::Child> {
    const ATTEMPTS: u32 = 5;
    for attempt in 1..ATTEMPTS {
        match command.spawn() {
            Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => {
                thread::sleep(Duration::from_millis(25 * attempt as u64));
            }
            settled => return settled,
        }
    }
    command.spawn()
}

#[cfg(not(unix))]
fn spawn_process(command: &mut Command) -> std::io::Result<std::process::Child> {
    command.spawn()
}

impl Wire {
    pub fn spawn(command: &mut Command, request: &Request) -> Result<Self, String> {
        let mut child = spawn_process(command).map_err(|e| {
            // A missing working folder fails exactly like a missing binary.
            if let Some(folder) = command.get_current_dir().filter(|dir| !dir.is_dir()) {
                return format!(
                    "Cannot start {} in {}: the folder does not exist",
                    request.kind.label(),
                    folder.display()
                );
            }
            format!(
                "Cannot start {} at {}: {e}",
                request.kind.label(),
                request.binary.display()
            )
        })?;
        let registration = process::register(child.id());
        let account = crate::accounts::track(child.id(), request.kind, &request.settings.account);
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        // Tauri's JSON-RPC transport has a 15s write deadline. A wedged child
        // must not leave a worker stuck forever in a full stdin pipe.
        let (writes, requests) = mpsc::channel::<WriteRequest>();
        let writer = thread::spawn(move || {
            while let Ok((bytes, reply)) = requests.recv() {
                let result = stdin.write_all(&bytes).and_then(|_| stdin.flush());
                let failed = result.is_err();
                let _ = reply.send(result);
                if failed {
                    break;
                }
            }
        });
        let (tx, rx) = mpsc::sync_channel(16);
        let reader = thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut bytes = Vec::new();
                // Match the Tauri transport: history and tool snapshots can be
                // large, so read each complete JSON line without a size cap.
                match reader.read_until(b'\n', &mut bytes) {
                    Ok(0) => break,
                    Ok(_) => {
                        if tx.send(Ok(bytes)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e.to_string()));
                        break;
                    }
                }
            }
        });
        let tail = Arc::new(Mutex::new(Vec::new()));
        let stderr_tail = tail.clone();
        let stderr_reader = thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut chunk = [0; 4096];
            while let Ok(n) = reader.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let mut tail = stderr_tail.lock().unwrap();
                tail.extend_from_slice(&chunk[..n]);
                let excess = tail.len().saturating_sub(8192);
                tail.drain(..excess);
            }
        });
        Ok(Self {
            child,
            stdin: Input {
                sender: Some(writes),
            },
            rx,
            tail,
            reader: Some(reader),
            stderr_reader: Some(stderr_reader),
            writer: Some(writer),
            session_lock: SessionLockKey::request(request),
            retire_guard: None,
            _registration: Some(registration),
            _account: Some(account),
        })
    }

    pub fn bind_session(&mut self, kind: Kind, session: &str, account: &str) {
        if let Some(key) = SessionLockKey::new(kind, session, account) {
            self.session_lock = Some(key);
        }
    }
}
impl Drop for Wire {
    /// Close stdin and let the provider exit on its own before any signal, on
    /// a background thread: `process::retire_pid` explains why a hard kill can
    /// sign Claude out. Pool locks and turn completion never wait on this.
    #[cfg(unix)]
    fn drop(&mut self) {
        let retire_guard = self
            .retire_guard
            .take()
            .or_else(|| self.session_lock.take().map(RetireGuard::register));
        self.stdin.sender.take();
        // Disconnect before joining so a bounded stdout sender cannot deadlock.
        let (_, empty) = mpsc::channel();
        drop(std::mem::replace(&mut self.rx, empty));
        let pid = self.child.id();
        let threads = [
            self.writer.take(),
            self.reader.take(),
            self.stderr_reader.take(),
        ];
        let held = (
            self._registration.take(),
            self._account.take(),
            retire_guard,
        );
        thread::spawn(move || {
            process::retire_pid(pid, || {
                for t in threads.into_iter().flatten() {
                    let _ = t.join();
                }
            });
            drop(held);
        });
    }
    #[cfg(not(unix))]
    fn drop(&mut self) {
        let _retire_guard = self
            .retire_guard
            .take()
            .or_else(|| self.session_lock.take().map(RetireGuard::register));
        process::terminate(&mut self.child);
        self.stdin.sender.take();
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
        // Disconnect before joining so a bounded stdout sender cannot deadlock.
        let (_, empty) = mpsc::channel();
        drop(std::mem::replace(&mut self.rx, empty));
        if let Some(t) = self.reader.take() {
            let _ = t.join();
        }
        if let Some(t) = self.stderr_reader.take() {
            let _ = t.join();
        }
    }
}
pub(super) struct Parked {
    pub wire: Wire,
    pub protocol: Protocol,
    pub key: String,
    at: Instant,
    owner: Option<i64>,
}
static LIMIT: AtomicUsize = AtomicUsize::new(0);
fn selected_sessions() -> &'static Mutex<std::collections::HashSet<i64>> {
    static SELECTED: OnceLock<Mutex<std::collections::HashSet<i64>>> = OnceLock::new();
    SELECTED.get_or_init(Default::default)
}
/// Snapshot the conversations currently shown, including split panes.
pub fn keep(ids: Vec<i64>) {
    let next = ids.into_iter().collect();
    let mut selected = selected_sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if *selected == next {
        return;
    }
    *selected = next;
    drop(selected);
    // Selection runs on the UI thread; child reaping belongs to a worker.
    thread::spawn(enforce_idle_limit);
}
fn idle_pool() -> &'static Mutex<Vec<Parked>> {
    static POOL: OnceLock<Mutex<Vec<Parked>>> = OnceLock::new();
    POOL.get_or_init(Default::default)
}
#[derive(Clone, PartialEq, Eq, Hash)]
struct Binding {
    kind: Kind,
    session: Option<String>,
    account: String,
    cwd: PathBuf,
}
impl Binding {
    fn request(request: &Request) -> Self {
        Self {
            kind: request.kind,
            session: request.provider_id.clone(),
            account: request.settings.account.id.clone(),
            cwd: request.cwd.clone(),
        }
    }
}
fn epochs() -> &'static Mutex<HashMap<Binding, u64>> {
    static EPOCHS: OnceLock<Mutex<HashMap<Binding, u64>>> = OnceLock::new();
    EPOCHS.get_or_init(Default::default)
}
pub fn configure(limit: usize) {
    LIMIT.store(limit.min(5), Ordering::Relaxed);
    thread::spawn(enforce_idle_limit);
}

/// The desktop registry applies one idle-child budget across every provider.
/// Serialize eviction decisions, but never hold either pool while reaping.
pub(super) fn enforce_idle_limit() {
    static EVICT: OnceLock<Mutex<()>> = OnceLock::new();
    let _evict = EVICT.get_or_init(Default::default).lock().unwrap();
    let mut entries: Vec<_> = idle_pool()
        .lock()
        .unwrap()
        .iter()
        .map(|entry| (entry.wire.child.id(), entry.at, entry.owner))
        .collect();
    entries.extend(opencode::idle_entries());
    entries.sort_by_key(|(_, at, _)| *at);
    let limit = LIMIT.load(Ordering::Relaxed);
    let excess = entries.len().saturating_sub(limit);
    let selected = selected_sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let retire: std::collections::HashSet<_> = entries
        .into_iter()
        .filter(|(_, _, owner)| limit == 0 || owner.is_none_or(|owner| !selected.contains(&owner)))
        .take(excess)
        .map(|(pid, _, _)| pid)
        .collect();
    if retire.is_empty() {
        return;
    }
    let retired = {
        let mut pool = idle_pool().lock().unwrap();
        let mut retired = Vec::new();
        let mut index = 0;
        while index < pool.len() {
            if retire.contains(&pool[index].wire.child.id()) {
                retired.push(pool.remove(index));
            } else {
                index += 1;
            }
        }
        retired
    };
    drop(retired);
    opencode::retire_idle(&retire);
}
pub(super) fn key(request: &Request) -> String {
    let mut settings = request.settings.clone();
    settings.turns.clear();
    settings.attachments.clear();
    settings.revision = 0;
    settings.handoff = None;
    settings.pending_provider_switch = None;
    settings.usage_limit = None;
    // `/operator` and `/orchestrator` are one-shot composer toggles that
    // promote into the persistent `*_enabled` flags on submission. Keeping the
    // transient toggle in the warm-process key would force a cold restart on
    // the very next turn even though the launch configuration is unchanged.
    settings.operator_enabled |=
        settings.operator || settings.orchestrator || settings.orchestrator_enabled;
    settings.orchestrator_enabled |= settings.orchestrator;
    settings.operator = false;
    settings.orchestrator = false;
    json!([
        process::owner(),
        request.kind.id(),
        request.binary,
        request.cwd,
        request.provider_id,
        request.model,
        settings,
        request.settings.environment,
        request
            .settings
            .mono
            .as_ref()
            .map(|mono| (&mono.root, &mono.mono.id)),
        request.settings.disable_claude_hooks,
        crate::accounts::claude_entrypoint(),
        (request.kind == Kind::Antigravity)
            .then(super::antigravity_auto_compact)
            .flatten()
    ])
    .to_string()
}
pub(super) fn take(key: &str) -> Option<Parked> {
    if LIMIT.load(Ordering::Relaxed) == 0 {
        return None;
    }
    let mut parked = {
        let mut pool = idle_pool().lock().unwrap();
        let ix = pool.iter().position(|p| p.key == key)?;
        pool.remove(ix)
    };
    if parked.at.elapsed() >= Duration::from_secs(180)
        || parked.wire.child.try_wait().ok().flatten().is_some()
    {
        return None;
    }
    process::mark_idle(parked.wire.child.id(), false);
    if parked.protocol.request.kind == Kind::Hermes {
        // Hermes sends every event of the session to an attached child: the
        // tail of a turn Stop cancelled, a turn another surface ran. What
        // piled up while this one sat idle is not the next reply; only the
        // settings it changed are kept.
        loop {
            match parked.wire.rx.try_recv() {
                Ok(Ok(bytes)) => {
                    if let Ok(frame) = serde_json::from_slice::<Value>(&bytes) {
                        parked.protocol.acp_idle_frame(&frame);
                    }
                }
                // Its pipe closed while it waited: start another.
                Ok(Err(_)) | Err(mpsc::TryRecvError::Disconnected) => return None,
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
    } else if parked.protocol.request.kind.is_pi() {
        // Discard any unread notifications or late tail frames buffered on
        // stdout while the Pi/OMP child sat idle so they cannot settle or
        // corrupt the next turn.
        loop {
            match parked.wire.rx.try_recv() {
                Ok(Ok(_)) => {}
                Ok(Err(_)) | Err(mpsc::TryRecvError::Disconnected) => return None,
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
    }
    Some(parked)
}
pub(super) fn put(mut wire: Wire, mut protocol: Protocol) {
    if LIMIT.load(Ordering::Relaxed) == 0 || protocol.request.provider_id.is_none() {
        return;
    }
    if let Some(id) = protocol.request.provider_id.as_deref() {
        wire.bind_session(
            protocol.request.kind,
            id,
            &protocol.request.settings.account.id,
        );
    }
    // Stopped while its session was still opening: it has none to prompt.
    if protocol.request.kind.is_acp() && protocol.acp_unopened() {
        return;
    }
    // Never park a Pi/OMP child that is still compacting; its late
    // compaction_end/agent_settled frames would poison the next turn.
    if protocol.request.kind.is_pi() && protocol.pi_compacting() {
        return;
    }
    let key = key(&protocol.request);
    protocol.emitted.clear();
    // A steer the ended turn never answered failed with it.
    protocol.steering.clear();
    protocol.tools.clear();
    protocol.active_compaction = None;
    protocol.claude_tools.clear();
    protocol.request.prompt.clear();
    protocol.request.settings.attachments.clear();
    protocol.request.settings.turns.clear();
    process::mark_idle(wire.child.id(), true);
    let mut pool = idle_pool().lock().unwrap();
    pool.push(Parked {
        wire,
        protocol,
        key,
        at: Instant::now(),
        owner: process::owner(),
    });
    drop(pool);
    enforce_idle_limit();
    static WATCH: OnceLock<()> = OnceLock::new();
    WATCH.get_or_init(|| {
        thread::spawn(|| loop {
            thread::sleep(Duration::from_secs(1));
            let expired = {
                let mut pool = idle_pool().lock().unwrap();
                let limit = LIMIT.load(Ordering::Relaxed);
                let mut expired = Vec::new();
                let mut ix = 0;
                while ix < pool.len() {
                    if limit == 0
                        || pool[ix].at.elapsed() >= Duration::from_secs(180)
                        || pool[ix].wire.child.try_wait().ok().flatten().is_some()
                    {
                        expired.push(pool.remove(ix));
                    } else {
                        ix += 1;
                    }
                }
                expired
            };
            drop(expired);
            enforce_idle_limit();
        });
    });
}

/// Stop settles after the provider interrupt is written/acknowledged. Keep the
/// old pipe muted until its terminal frame before making it reusable; otherwise
/// that frame could complete a new user prompt on the same process.
pub(super) fn settle_cancelled(mut wire: Wire, mut protocol: Protocol) {
    if LIMIT.load(Ordering::Relaxed) == 0
        || (protocol.request.kind == Kind::Codex && protocol.active_turn.is_none())
        || (protocol.request.kind == Kind::Claude && !protocol.claude_prompt_sent)
    {
        return;
    }
    let owner = process::owner();
    let binding = Binding::request(&protocol.request);
    let epoch = *epochs().lock().unwrap().entry(binding.clone()).or_default();
    if let Some(id) = protocol.request.provider_id.as_deref() {
        wire.bind_session(
            protocol.request.kind,
            id,
            &protocol.request.settings.account.id,
        );
    }
    if wire.retire_guard.is_none() {
        if let Some(key) = wire.session_lock.clone() {
            wire.retire_guard = Some(RetireGuard::register(key));
        }
    }
    process::mark_idle(wire.child.id(), true);
    thread::spawn(move || {
        let settle = move || {
            let started = Instant::now();
            // This is the existing idle-child retention period after Stop,
            // not a deadline on an active provider conversation.
            while started.elapsed() < Duration::from_secs(180)
                && LIMIT.load(Ordering::Relaxed) > 0
                && epochs()
                    .lock()
                    .unwrap()
                    .get(&binding)
                    .copied()
                    .unwrap_or_default()
                    == epoch
            {
                match wire.rx.recv_timeout(Duration::from_millis(25)) {
                    Ok(Ok(bytes)) => {
                        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
                            continue;
                        };
                        let kind = protocol.request.kind;
                        let turn = value["params"]["turnId"]
                            .as_str()
                            .or_else(|| value["params"]["turn"]["id"].as_str());
                        let thread = value["params"]["threadId"].as_str();
                        let codex_terminal = kind == Kind::Codex
                            && matches!(
                                value["method"].as_str(),
                                Some("turn/completed" | "turn/aborted")
                            )
                            && turn.is_none_or(|id| Some(id) == protocol.active_turn.as_deref())
                            && thread.is_none_or(|id| {
                                Some(id) == protocol.request.provider_id.as_deref()
                            });
                        let claude_terminal =
                            kind == Kind::Claude && super::claude_turn_result(&value);
                        if codex_terminal || claude_terminal {
                            // Discard already-buffered trailing frames too.
                            while wire.rx.try_recv().is_ok() {}
                            protocol.done = true;
                            park_cancelled(wire, protocol, &binding, epoch);
                            return;
                        }
                        if kind == Kind::Codex
                            && matches!(
                                value["method"].as_str(),
                                Some("turn/completed" | "turn/aborted")
                            )
                        {
                            continue;
                        }
                        // A stopped tool may still ask for input while it
                        // unwinds. Resolve it without resurfacing a UI card.
                        if let Ok(events) = protocol.frame(value, &mut wire.stdin) {
                            for event in events {
                                let id = match event {
                                    Event::Approval(approval) => Some(approval.id),
                                    Event::Question(question) => Some(question.id),
                                    _ => None,
                                };
                                if let Some(id) = id {
                                    let _ = protocol.respond(
                                        Control {
                                            id,
                                            decision: Decision::Deny,
                                        },
                                        &mut wire.stdin,
                                    );
                                }
                            }
                        }
                        if protocol.request.kind.is_pi() {
                            let _ = protocol.pi_tick(&mut wire.stdin);
                        }
                        if protocol.done {
                            while wire.rx.try_recv().is_ok() {}
                            park_cancelled(wire, protocol, &binding, epoch);
                            return;
                        }
                    }
                    Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if !matches!(wire.child.try_wait(), Ok(None)) {
                            return;
                        }
                        if protocol.request.kind.is_pi() {
                            let _ = protocol.pi_tick(&mut wire.stdin);
                            if protocol.done {
                                park_cancelled(wire, protocol, &binding, epoch);
                                return;
                            }
                        }
                    }
                }
            }
        };
        if let Some(owner) = owner {
            process::owned_by(owner, settle)
        } else {
            settle()
        }
    });
}

fn park_cancelled(mut wire: Wire, protocol: Protocol, binding: &Binding, epoch: u64) {
    // Hold the invalidation lock through insertion: a cold replacement or a
    // forgotten binding must not race an old retirement back into the pool.
    let epochs = epochs().lock().unwrap();
    if epochs.get(binding).copied().unwrap_or_default() == epoch {
        let settling = wire.retire_guard.take();
        put(wire, protocol);
        drop(settling);
    }
}

pub fn discard_worktree(path: &Path) {
    let root = path.to_string_lossy();
    for (binding, epoch) in epochs().lock().unwrap().iter_mut() {
        if crate::files::is_equal_or_inside(&binding.cwd.to_string_lossy(), &root) {
            *epoch += 1;
        }
    }
    let retired = {
        let mut pool = idle_pool().lock().unwrap();
        let mut retired = Vec::new();
        let mut ix = 0;
        while ix < pool.len() {
            if crate::files::is_equal_or_inside(
                &pool[ix].protocol.request.cwd.to_string_lossy(),
                &root,
            ) {
                retired.push(pool.remove(ix));
            } else {
                ix += 1;
            }
        }
        retired
    };
    drop(retired);
}

pub(super) fn forget_session(kind: Kind, session: &str, account: &str, cwd: &Path) {
    let binding = Binding {
        kind,
        session: Some(session.into()),
        account: account.into(),
        cwd: cwd.into(),
    };
    *epochs().lock().unwrap().entry(binding.clone()).or_default() += 1;
    let mut retired = {
        let mut pool = idle_pool().lock().unwrap();
        let mut retired = Vec::new();
        let mut ix = 0;
        while ix < pool.len() {
            if Binding::request(&pool[ix].protocol.request) == binding {
                retired.push(pool.remove(ix));
            } else {
                ix += 1;
            }
        }
        retired
    };
    // Register single-writer retirement guards before handing drop off to a
    // background thread so a concurrent resume sees them immediately.
    for entry in &mut retired {
        if entry.wire.retire_guard.is_none() {
            if let Some(key) = entry.wire.session_lock.clone() {
                entry.wire.retire_guard = Some(RetireGuard::register(key));
            }
        }
    }
    if !retired.is_empty() {
        thread::spawn(move || drop(retired));
    }
}

fn matches_discard(old: &Request, request: &Request) -> bool {
    if old.kind != request.kind
        || old.provider_id != request.provider_id
        || old.settings.account.id != request.settings.account.id
    {
        return false;
    }
    // Single-writer locks (Codex, DSH) follow the thread/session id and account
    // even if the chat moved to another folder or worktree.
    (single_writer(request.kind) && request.provider_id.is_some()) || old.cwd == request.cwd
}

/// A rewind or cold restart changes provider context independently of the next
/// launch options. Evict every warm configuration for that binding, including
/// an older model or permission mode which the exact launch-key lookup misses.
pub(super) fn discard_session(request: &Request) {
    let binding = Binding::request(request);
    {
        let mut map = epochs().lock().unwrap();
        *map.entry(binding.clone()).or_default() += 1;
        if single_writer(request.kind) && request.provider_id.is_some() {
            for (entry, epoch) in map.iter_mut() {
                if entry != &binding
                    && entry.kind == request.kind
                    && entry.session == request.provider_id
                    && entry.account == request.settings.account.id
                {
                    *epoch += 1;
                }
            }
        }
    }
    let retired = {
        let mut pool = idle_pool().lock().unwrap();
        let mut retired = Vec::new();
        let mut ix = 0;
        while ix < pool.len() {
            if matches_discard(&pool[ix].protocol.request, request) {
                retired.push(pool.remove(ix));
            } else {
                ix += 1;
            }
        }
        retired
    };
    drop(retired);
}

/// Wait for any retiring child that still holds this single-writer session's
/// exclusive lock (from eviction, TTL expiry, Stop draining, rewind, or a
/// prior discard). Respects cancellation immediately.
pub(super) fn wait_retired(request: &Request, cancel: Option<&AtomicBool>) {
    let Some(key) = SessionLockKey::request(request) else {
        return;
    };
    let deadline = Instant::now() + RETIRE_WAIT;
    loop {
        let pending: Vec<Arc<RetireState>> = retiring()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
            .unwrap_or_default();
        if pending.is_empty() {
            return;
        }
        for state in pending {
            if !state.wait_until(deadline, cancel) {
                return;
            }
        }
    }
}

pub(super) fn discard_and_wait(request: &Request, cancel: Option<&AtomicBool>) {
    discard_session(request);
    wait_retired(request, cancel);
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn parked_keys_separate_mono_identity_and_private_storage_from_regular_sessions() {
        let mut request = Request {
            kind: Kind::Codex,
            binary: PathBuf::from("codex"),
            cwd: PathBuf::from("/project"),
            prompt: "hello".into(),
            provider_id: Some("saved-thread".into()),
            model: None,
            settings: Settings::default(),
        };
        let regular = key(&request);
        request.settings.mono = Some(crate::agent::MonoContext {
            mono: crate::mono::Mono {
                id: "first-mono".into(),
                ..Default::default()
            },
            root: PathBuf::from("/desktop/monos"),
            executable: PathBuf::from("monocode"),
        });
        let first = key(&request);
        assert_ne!(regular, first);
        request.settings.mono.as_mut().unwrap().mono.id = "other-mono".into();
        assert_ne!(first, key(&request));
        request.settings.mono.as_mut().unwrap().mono.id = "first-mono".into();
        request.settings.mono.as_mut().unwrap().root = PathBuf::from("/isolated/monos");
        assert_ne!(first, key(&request));
    }

    #[test]
    fn parked_keys_separate_antigravity_auto_compact_overrides() {
        let _guard = super::lock_antigravity_auto_compact_test();
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                super::set_antigravity_auto_compact(None);
            }
        }
        let _reset = Reset;

        let agy = Request {
            kind: Kind::Antigravity,
            binary: PathBuf::from("agy"),
            cwd: PathBuf::from("/project"),
            prompt: "hello".into(),
            provider_id: Some("saved-thread".into()),
            model: None,
            settings: Settings::default(),
        };
        let codex = Request {
            kind: Kind::Codex,
            binary: PathBuf::from("codex"),
            ..agy.clone()
        };

        super::set_antigravity_auto_compact(None);
        let agy_default = key(&agy);
        let codex_default = key(&codex);

        super::set_antigravity_auto_compact(Some("85%".into()));
        let agy_85 = key(&agy);
        assert_ne!(agy_default, agy_85);
        assert_eq!(codex_default, key(&codex));

        super::set_antigravity_auto_compact(Some("95%".into()));
        assert_ne!(agy_85, key(&agy));
    }

    #[test]
    fn reuses_only_the_same_conversation_and_launch_configuration() {
        const CHILD: &str = "MONOCODE_PARKED_REUSE_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            // The idle limit and pool are process-wide. Other provider tests
            // must not park competing children while this test checks reuse.
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "provider::parked::tests::reuses_only_the_same_conversation_and_launch_configuration",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("provider");
        let trace = dir.path().join("starts");
        std::fs::write(
            &binary,
            format!(
                r#"#!/usr/bin/env python3
import json,os,sys
with open({:?},'a') as f: f.write(str(os.getpid())+'\n')
def send(v): print(json.dumps(v),flush=True)
for line in sys.stdin:
 v=json.loads(line)
 if v.get('id')==1: send({{'id':1,'result':{{}}}})
 elif v.get('id')==2: send({{'id':2,'result':{{'thread':{{'id':'settings-thread'}}}}}})
 elif v.get('id')==3:
  send({{'method':'item/agentMessage/delta','params':{{'itemId':'answer','delta':'ok'}}}})
  send({{'method':'turn/completed','params':{{'turn':{{'status':'completed'}}}}}})
"#,
                trace.to_str().unwrap()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        configure(1);
        let mut request = Request {
            kind: Kind::Codex,
            binary,
            cwd: dir.path().into(),
            prompt: "hello".into(),
            provider_id: None,
            model: None,
            settings: Settings::default(),
        };
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| Ok(()),
        )
        .unwrap();
        request.provider_id = Some("settings-thread".into());
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 1);
        request.model = Some("different-model".into());
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 2);
        let original = key(&request);
        request.settings.account.id = "isolated-account".into();
        assert_ne!(original, key(&request));
        request.settings.account = Default::default();
        request.cwd = dir.path().join("other");
        assert_ne!(original, key(&request));
        configure(0);
        idle_pool().lock().unwrap().clear();
    }

    #[test]
    fn parked_pi_waits_for_post_agent_end_compaction_and_drains_stale_frames_on_reuse() {
        const CHILD: &str = "MONOCODE_PARKED_PI_REUSE_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "provider::parked::tests::parked_pi_waits_for_post_agent_end_compaction_and_drains_stale_frames_on_reuse",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("fake-pi");
        let trace = dir.path().join("starts");
        std::fs::write(
            &binary,
            format!(
                r#"#!/usr/bin/env python3
import json, os, sys, threading, time
with open({:?}, 'a') as f:
    f.write(str(os.getpid()) + '\n')
lock = threading.Lock()
def send(v):
    with lock:
        print(json.dumps(v), flush=True)
prompts = 0
for line in sys.stdin:
    v = json.loads(line)
    t = v.get('type')
    rid = v.get('id')
    if t == 'get_state':
        send({{'type': 'response', 'id': rid, 'command': 'get_state', 'success': True, 'data': {{'sessionId': 'pi-warm', 'model': {{'provider': 'openai', 'id': 'gpt', 'contextWindow': 200000}}}}}})
    elif t == 'get_commands':
        send({{'type': 'response', 'id': rid, 'command': 'get_commands', 'success': True, 'data': {{'commands': []}}}})
    elif t == 'get_session_stats':
        send({{'type': 'response', 'id': rid, 'command': 'get_session_stats', 'success': True, 'data': {{'contextUsage': {{'tokens': 1200, 'contextWindow': 200000}}}}}})
        if prompts == 1:
            def emit_stale():
                time.sleep(0.02)
                send({{'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'willRetry': False}})
                send({{'type': 'agent_settled', 'aborted': False}})
            threading.Thread(target=emit_stale, daemon=True).start()
    elif t == 'prompt':
        prompts += 1
        send({{'type': 'response', 'id': rid, 'command': 'prompt', 'success': True, 'data': {{'disposition': 'started'}}}})
        if prompts == 1:
            send({{'type': 'agent_start'}})
            send({{'type': 'message_start', 'message': {{'role': 'assistant'}}}})
            send({{'type': 'message_end', 'message': {{'role': 'assistant', 'stopReason': 'stop', 'content': [{{'type': 'text', 'text': 'Turn 1 ok'}}]}}}})
            send({{'type': 'agent_end', 'messages': [], 'willRetry': False}})
            time.sleep(0.03)
            send({{'type': 'compaction_start', 'reason': 'threshold'}})
            time.sleep(0.03)
            send({{'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'willRetry': False}})
            send({{'type': 'agent_settled', 'aborted': False}})
        else:
            send({{'type': 'agent_start'}})
            send({{'type': 'message_start', 'message': {{'role': 'assistant'}}}})
            send({{'type': 'message_end', 'message': {{'role': 'assistant', 'stopReason': 'stop', 'content': [{{'type': 'text', 'text': 'Turn 2 ok'}}]}}}})
            send({{'type': 'agent_end', 'messages': [], 'willRetry': False}})
            send({{'type': 'agent_settled', 'aborted': False}})
"#,
                trace.to_str().unwrap()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        configure(1);
        let mut request = Request {
            kind: Kind::Pi,
            binary,
            cwd: dir.path().into(),
            prompt: "first".into(),
            provider_id: None,
            model: None,
            settings: Settings::default(),
        };

        let mut turn1_text = String::new();
        let mut turn1_compactions = Vec::new();
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |events| {
                for event in events {
                    match event {
                        Event::Text(text) => turn1_text.push_str(&text),
                        Event::Tool(tool) if tool.name == "contextCompaction" => {
                            turn1_compactions.push(tool.state);
                        }
                        _ => {}
                    }
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(turn1_text, "Turn 1 ok");
        assert_eq!(
            turn1_compactions,
            vec![ToolState::Running, ToolState::Completed]
        );

        // Let the parked child flush its stale idle frames into wire.rx before Turn 2.
        thread::sleep(Duration::from_millis(80));

        request.provider_id = Some("pi-warm".into());
        request.prompt = "second".into();
        let mut turn2_text = String::new();
        let mut turn2_compactions = Vec::new();
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |events| {
                for event in events {
                    match event {
                        Event::Text(text) => turn2_text.push_str(&text),
                        Event::Tool(tool) if tool.name == "contextCompaction" => {
                            turn2_compactions.push(tool.state);
                        }
                        _ => {}
                    }
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(turn2_text, "Turn 2 ok");
        assert!(turn2_compactions.is_empty());
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 1);

        // Refuse to park a Pi child that is still compacting.
        let mut compacting_protocol = Protocol::new(request.clone());
        compacting_protocol
            .frame(
                json!({"type":"compaction_start","reason":"threshold"}),
                &mut Vec::new(),
            )
            .unwrap();
        assert!(compacting_protocol.pi_compacting());
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let wire = Wire::spawn(&mut cmd, &request).unwrap();
        idle_pool().lock().unwrap().clear();
        put(wire, compacting_protocol);
        assert!(take(&key(&request)).is_none());

        configure(0);
        idle_pool().lock().unwrap().clear();
    }

    #[test]
    fn parked_keys_normalize_one_shot_operator_and_orchestrator_toggles() {
        let mut request = Request {
            kind: Kind::Codex,
            binary: PathBuf::from("codex"),
            cwd: PathBuf::from("/project"),
            prompt: "hello".into(),
            provider_id: Some("thread-1".into()),
            model: Some("gpt-6".into()),
            settings: Settings::default(),
        };
        let plain = key(&request);

        // First `/orchestrator` turn (`orchestrator=true, orchestrator_enabled=true`)
        // must share a warm key with subsequent turns (`orchestrator=false, orchestrator_enabled=true`).
        request.settings.orchestrator = true;
        request.settings.orchestrator_enabled = true;
        request.settings.operator_enabled = true;
        let first_orchestrator = key(&request);
        assert_ne!(plain, first_orchestrator);

        request.settings.orchestrator = false;
        assert_eq!(first_orchestrator, key(&request));

        // Transient `/operator` toggle behaves identically.
        request.settings = Settings::default();
        request.settings.operator = true;
        request.settings.operator_enabled = true;
        let first_operator = key(&request);
        assert_ne!(plain, first_operator);
        request.settings.operator = false;
        assert_eq!(first_operator, key(&request));

        // Usage limit metadata never invalidates a warm process.
        request.settings.usage_limit = Some(crate::usage::Limit::default());
        assert_eq!(first_operator, key(&request));
        request.settings.usage_limit = None;

        // `/plan` still changes the launch configuration (MCP approval / sandbox).
        request.settings.plan = true;
        assert_ne!(first_operator, key(&request));
    }

    #[test]
    fn codex_single_writer_reuses_across_orchestrator_toggle_and_waits_for_retiring_children() {
        const CHILD: &str = "MONOCODE_CODEX_SINGLE_WRITER_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "provider::parked::tests::codex_single_writer_reuses_across_orchestrator_toggle_and_waits_for_retiring_children",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("fake-codex-flock");
        let trace = dir.path().join("starts");
        let lock_path = dir.path().join("locked-thread.lock");
        // Emulates Codex's exclusive OS file lock per thread plus a realistic
        // 250ms shutdown delay after stdin closes (MCP / rollout teardown).
        std::fs::write(
            &binary,
            format!(
                r#"#!/usr/bin/env python3
import fcntl, json, os, sys, time
trace = {:?}
lock_path = {:?}
with open(trace, 'a') as f:
    f.write(str(os.getpid()) + '\n')
lock_fd = None
turn_seq = 0
def acquire_lock():
    global lock_fd
    if lock_fd is not None:
        return True
    fd = open(lock_path, 'a+')
    try:
        fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock_fd = fd
        return True
    except BlockingIOError:
        fd.close()
        return False
def send(v):
    print(json.dumps(v), flush=True)
for line in sys.stdin:
    v = json.loads(line)
    rid = v.get('id')
    method = v.get('method')
    if method == 'initialize':
        send({{'id': rid, 'result': {{}}}})
    elif method in ('thread/start', 'thread/resume'):
        if not acquire_lock():
            send({{'id': rid, 'error': {{'code': -32600, 'message': 'thread locked-thread already has an active writer'}}}})
        else:
            send({{'id': rid, 'result': {{'thread': {{'id': 'locked-thread', 'turns': [{{'id': 'turn-1', 'status': 'completed', 'items': [{{'type': 'userMessage'}}]}}]}}}}}})
    elif method == 'turn/start':
        turn_seq += 1
        tid = f'turn-{{turn_seq}}'
        send({{'id': rid, 'result': {{'turn': {{'id': tid}}}}}})
        send({{'method': 'turn/started', 'params': {{'turn': {{'id': tid}}}}}})
        send({{'method': 'item/agentMessage/delta', 'params': {{'itemId': 'msg', 'delta': 'ok'}}}})
        send({{'method': 'turn/completed', 'params': {{'turn': {{'id': tid, 'status': 'completed'}}}}}})
    elif method == 'thread/revert':
        send({{'id': rid, 'result': {{}}}})
# Hold the lock briefly on stdin EOF to reproduce the async Wire::drop race.
time.sleep(0.25)
if lock_fd is not None:
    lock_fd.close()
"#,
                trace.to_str().unwrap(),
                lock_path.to_str().unwrap(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        configure(1);
        let settings = Settings {
            orchestrator: true,
            orchestrator_enabled: true,
            operator_enabled: true,
            ..Default::default()
        };
        let mut request = Request {
            kind: Kind::Codex,
            binary,
            cwd: dir.path().into(),
            prompt: "turn 1".into(),
            provider_id: None,
            model: Some("model-a".into()),
            settings,
        };

        // Turn 1: starts the thread with `/orchestrator` toggled on and parks.
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 1);

        // Turn 2: `/orchestrator` one-shot flag reset to false while
        // `orchestrator_enabled` stays true -> warm hit on the exact same PID.
        request.provider_id = Some("locked-thread".into());
        request.settings.orchestrator = false;
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 1);

        // Turn 3: model change forces cold restart. Must wait for PID 1's 250ms
        // EOF shutdown to release the flock instead of colliding with it.
        request.model = Some("model-b".into());
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 2);

        // Rewind immediately after Turn 3 parks: must wait for PID 2 to release
        // the flock, run revert, and then Turn 4 immediately after rewind must
        // wait for the rewind child (PID 3) to release the flock too.
        let rewound = rewind_last_turn(request.clone(), Some("turn-1")).unwrap();
        assert_eq!(rewound, "locked-thread");
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 3);

        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&trace).unwrap().lines().count(), 4);

        configure(0);
        idle_pool().lock().unwrap().clear();
    }

    #[test]
    fn codex_cold_restart_waits_for_cancelled_child_draining_in_background() {
        const CHILD: &str = "MONOCODE_CODEX_CANCEL_SETTLE_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "provider::parked::tests::codex_cold_restart_waits_for_cancelled_child_draining_in_background",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("fake-codex-cancel-flock");
        let lock_path = dir.path().join("cancel-thread.lock");
        // On interrupt, acknowledges `turn/interrupt` without sending
        // `turn/completed`, so the child moves into `settle_cancelled` while
        // still holding the thread's flock, then takes 200ms to exit on EOF.
        std::fs::write(
            &binary,
            format!(
                r#"#!/usr/bin/env python3
import fcntl, json, sys, time
lock_path = {:?}
lock_fd = None
def acquire_lock():
    global lock_fd
    if lock_fd is not None:
        return True
    fd = open(lock_path, 'a+')
    try:
        fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock_fd = fd
        return True
    except BlockingIOError:
        fd.close()
        return False
def send(v):
    print(json.dumps(v), flush=True)
for line in sys.stdin:
    v = json.loads(line)
    rid = v.get('id')
    method = v.get('method')
    if method == 'initialize':
        send({{'id': rid, 'result': {{}}}})
    elif method in ('thread/start', 'thread/resume'):
        if not acquire_lock():
            send({{'id': rid, 'error': {{'code': -32600, 'message': 'thread cancel-thread already has an active writer'}}}})
        else:
            send({{'id': rid, 'result': {{'thread': {{'id': 'cancel-thread'}}}}}})
    elif method == 'turn/start':
        send({{'id': rid, 'result': {{'turn': {{'id': 'turn-1'}}}}}})
        send({{'method': 'turn/started', 'params': {{'turn': {{'id': 'turn-1'}}}}}})
        prompt = v['params']['input'][0]['text']
        if prompt == 'complete':
            send({{'method': 'item/agentMessage/delta', 'params': {{'itemId': 'msg', 'delta': 'done'}}}})
            send({{'method': 'turn/completed', 'params': {{'turn': {{'id': 'turn-1', 'status': 'completed'}}}}}})
        else:
            send({{'method': 'item/agentMessage/delta', 'params': {{'itemId': 'msg', 'delta': 'working'}}}})
    elif method == 'turn/interrupt':
        send({{'id': rid, 'result': {{}}}})
time.sleep(0.2)
if lock_fd is not None:
    lock_fd.close()
"#,
                lock_path.to_str().unwrap(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        configure(1);
        let cancel = Arc::new(AtomicBool::new(false));
        let trigger = cancel.clone();
        let mut request = Request {
            kind: Kind::Codex,
            binary,
            cwd: dir.path().into(),
            prompt: "hang".into(),
            provider_id: None,
            model: None,
            settings: Settings::default(),
        };

        // Turn 1 cancels after receiving partial text, sending the child to
        // `settle_cancelled` while it still holds the flock.
        let err = run(request.clone(), cancel, move |events| {
            if events.iter().any(|e| matches!(e, Event::Text(_))) {
                trigger.store(true, Ordering::Relaxed);
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(err, "Stopped");

        // Immediately send Turn 2 while Turn 1's child is still in
        // `settle_cancelled`: must wait for it to drain and release the flock.
        request.provider_id = Some("cancel-thread".into());
        request.prompt = "complete".into();
        let mut text = String::new();
        run(
            request.clone(),
            Arc::new(AtomicBool::new(false)),
            |events| {
                for event in events {
                    if let Event::Text(delta) = event {
                        text.push_str(&delta);
                    }
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(text, "done");

        configure(0);
        idle_pool().lock().unwrap().clear();
    }
}
