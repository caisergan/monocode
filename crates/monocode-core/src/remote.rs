//! Remote host connections. The renderer receives machine metadata, never the
//! saved bearer credential. Workspace requests never fall back to local calls.
pub mod attachments;
pub mod events;
pub mod host_source;
mod host_tools;
pub mod protocol;
mod snapshots;
mod ssh;
pub mod ssh_askpass;
pub mod worktrees;

pub use events::{parse_sse_frame, HostEvent, HostSessionEvent, SessionWake, SseDecoder};
use ssh::{Job, Tunnel, Tunnels};
pub use ssh::{JobView, Prompt, SshTarget};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock, RwLock,
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Last observed reachability of a saved remote machine.
#[derive(Clone, Debug, PartialEq)]
pub enum CachedHealth {
    /// Machine answered `environment.describe` with this descriptor payload.
    Online(Value),
    /// Machine failed its latest probe (unreachable, timed out, or identity mismatch).
    Offline,
}

/// Cached health probe state for one saved machine.
#[derive(Clone, Debug, PartialEq)]
pub struct MachineHealth {
    pub status: CachedHealth,
    pub checked_at: Instant,
    /// Consecutive failed probes since the last success.
    pub failures: u32,
}

impl MachineHealth {
    /// How long to wait before automatically re-probing this machine.
    /// Online hosts refresh on each 10s settings tick (with a small RTT margin);
    /// offline hosts back off up to 30s so Settings does not continuously spawn
    /// failing SSH tunnels.
    pub fn probe_interval(&self) -> Duration {
        match self.status {
            CachedHealth::Online(_) => Duration::from_secs(8),
            CachedHealth::Offline => {
                if self.failures <= 1 {
                    Duration::from_secs(15)
                } else {
                    Duration::from_secs(30)
                }
            }
        }
    }

    pub fn due_for_probe(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.checked_at) >= self.probe_interval()
    }
}

/// Snapshot of saved machines and their last-known health for instant UI rendering.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CachedSnapshot {
    pub machines: Vec<Machine>,
    pub loaded: bool,
    pub health: HashMap<String, MachineHealth>,
}

#[derive(Default)]
struct ConnectionCache {
    machines: Option<Vec<Machine>>,
    health: HashMap<String, MachineHealth>,
}

/// Avoids double-counting consecutive failures when overlapping callers hit the
/// same cached tunnel error within a short window.
const OFFLINE_FAILURE_DEDUP_WINDOW: Duration = Duration::from_secs(1);

/// Whether a host `environment.describe` payload advertises `capability`.
pub fn descriptor_has_capability(descriptor: &Value, capability: &str) -> bool {
    descriptor
        .get("capabilities")
        .and_then(Value::as_array)
        .is_some_and(|entries| {
            entries
                .iter()
                .any(|entry| entry.as_str() == Some(capability))
        })
}

/// Whether the host supports the authenticated `GET /events` SSE stream.
pub fn supports_events(descriptor: &Value) -> bool {
    descriptor_has_capability(descriptor, protocol::HOST_EVENTS_CAPABILITY)
}

/// Whether the host natively enforces `"read-only"` `runtimeMode`.
pub fn supports_read_only(descriptor: &Value) -> bool {
    descriptor_has_capability(descriptor, protocol::HOST_READ_ONLY_CAPABILITY)
}

/// Whether the host exposes the `monocode_app` MCP bridge.
pub fn supports_mcp(descriptor: &Value) -> bool {
    descriptor_has_capability(descriptor, protocol::HOST_MCP_CAPABILITY)
}

/// Whether the host supports full Wave 3 remote orchestration parity.
pub fn supports_orchestration_v2(descriptor: &Value) -> bool {
    descriptor_has_capability(descriptor, protocol::HOST_ORCHESTRATION_V2_CAPABILITY)
}

/// Whether the host lacks Wave 3 orchestration parity (`sessions.orchestration.v2`)
/// and should be updated for full remote orchestration support.
pub fn needs_orchestration_upgrade(descriptor: &Value) -> bool {
    !supports_orchestration_v2(descriptor)
}

pub struct Connections {
    data_dir: PathBuf,
    store: Mutex<()>,
    cache: Mutex<ConnectionCache>,
    tunnels: Tunnels,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    /// Each machine's last default `environment.describe`, for callers that can
    /// use a recent one instead of another round trip.
    descriptors: Mutex<HashMap<String, (Instant, Value)>>,
    snapshots: Mutex<snapshots::Snapshots>,
    wakes: events::SessionWakeHub,
    shutdown: Arc<AtomicBool>,
}

impl Connections {
    /// Uses the same connection store as the Tauri desktop.
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        Self {
            data_dir: data_dir.as_ref().to_owned(),
            store: Mutex::new(()),
            cache: Mutex::new(ConnectionCache::default()),
            tunnels: Tunnels::default(),
            jobs: Mutex::new(HashMap::new()),
            descriptors: Mutex::new(HashMap::new()),
            snapshots: Mutex::new(snapshots::Snapshots::default()),
            wakes: events::SessionWakeHub::default(),
            shutdown: Arc::new(AtomicBool::new(false)),
        }
    }

    fn lock_snapshots(&self) -> std::sync::MutexGuard<'_, snapshots::Snapshots> {
        self.snapshots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Keeps a session's latest transcript so its next load asks the host only
    /// for what changed. The newer of the kept and given copies wins.
    pub fn remember_snapshot(&self, machine_id: &str, session_id: &str, snapshot: Arc<Value>) {
        if snapshot.is_object() {
            self.lock_snapshots()
                .insert(machine_id, session_id, snapshot);
        }
    }

    pub(crate) fn remembered_snapshot(
        &self,
        machine_id: &str,
        session_id: &str,
    ) -> Option<Arc<Value>> {
        self.lock_snapshots().get(machine_id, session_id)
    }

    /// The kept transcript when it was stored within `max_age`, for a caller
    /// that needs the host's current settings rather than any base.
    pub fn recent_snapshot(
        &self,
        machine_id: &str,
        session_id: &str,
        max_age: Duration,
    ) -> Option<Arc<Value>> {
        self.lock_snapshots()
            .get_within(machine_id, session_id, max_age)
    }

    pub fn forget_snapshot(&self, machine_id: &str, session_id: &str) {
        self.lock_snapshots().remove(machine_id, session_id);
    }

    /// The machine's descriptor when one was read within `max_age`, otherwise
    /// a fresh `environment.describe`.
    pub fn describe(&self, machine_id: &str, max_age: Duration) -> Result<Value, String> {
        if let Some((read, descriptor)) = self
            .descriptors
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(machine_id)
        {
            if read.elapsed() < max_age {
                return Ok(descriptor.clone());
            }
        }
        self.request(machine_id, "environment.describe", json!({}))
    }

    fn lock_cache(&self) -> std::sync::MutexGuard<'_, ConnectionCache> {
        self.cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn update_cached_machines(&self, machines: Vec<Machine>) {
        let mut cache = self.lock_cache();
        cache
            .health
            .retain(|id, _| machines.iter().any(|machine| &machine.id == id));
        cache.machines = Some(machines);
    }

    fn record_online(&self, machine_id: &str, descriptor: Value) {
        let mut cache = self.lock_cache();
        if cache
            .machines
            .as_ref()
            .is_some_and(|all| !all.iter().any(|m| m.id == machine_id))
        {
            return;
        }
        cache.health.insert(
            machine_id.to_owned(),
            MachineHealth {
                status: CachedHealth::Online(descriptor),
                checked_at: Instant::now(),
                failures: 0,
            },
        );
    }

    pub(crate) fn record_offline(&self, machine_id: &str) {
        self.descriptors
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(machine_id);
        let mut cache = self.lock_cache();
        if cache
            .machines
            .as_ref()
            .is_some_and(|all| !all.iter().any(|m| m.id == machine_id))
        {
            return;
        }
        let now = Instant::now();
        let failures = match cache.health.get(machine_id) {
            Some(prev) if matches!(prev.status, CachedHealth::Offline) => {
                if now.saturating_duration_since(prev.checked_at) < OFFLINE_FAILURE_DEDUP_WINDOW {
                    prev.failures.max(1)
                } else {
                    prev.failures.saturating_add(1)
                }
            }
            _ => 1,
        };
        cache.health.insert(
            machine_id.to_owned(),
            MachineHealth {
                status: CachedHealth::Offline,
                checked_at: now,
                failures,
            },
        );
    }

    pub(crate) fn mark_events_unsupported(&self, machine_id: &str) {
        let strip = |descriptor: &mut Value| {
            if let Some(entries) = descriptor
                .get_mut("capabilities")
                .and_then(Value::as_array_mut)
            {
                entries.retain(|entry| entry.as_str() != Some(protocol::HOST_EVENTS_CAPABILITY));
            }
        };
        if let Some((_, descriptor)) = self
            .descriptors
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get_mut(machine_id)
        {
            strip(descriptor);
        }
        let mut cache = self.lock_cache();
        if let Some(MachineHealth {
            status: CachedHealth::Online(descriptor),
            ..
        }) = cache.health.get_mut(machine_id)
        {
            strip(descriptor);
        }
    }

    /// Returns the cached machine list and last-known health immediately.
    /// On the first call before any store read, seeds from local `remote-machines.json`
    /// without making any network calls.
    pub fn cached_snapshot(&self) -> CachedSnapshot {
        {
            let cache = self.lock_cache();
            if let Some(machines) = &cache.machines {
                return CachedSnapshot {
                    machines: machines.clone(),
                    loaded: true,
                    health: cache.health.clone(),
                };
            }
        }
        match self.list() {
            Ok(machines) => {
                let cache = self.lock_cache();
                CachedSnapshot {
                    machines,
                    loaded: true,
                    health: cache.health.clone(),
                }
            }
            Err(_) => CachedSnapshot::default(),
        }
    }

    /// Returns the last-known per-machine health map without disk or network I/O.
    pub fn cached_health(&self) -> HashMap<String, MachineHealth> {
        self.lock_cache().health.clone()
    }

    /// Returns the most recently cached `environment.describe` payload for
    /// `machine_id`, without making any network calls. Returns `None` if the
    /// machine is currently recorded offline.
    pub fn cached_descriptor(&self, machine_id: &str) -> Option<Value> {
        let health_entry = {
            let cache = self.lock_cache();
            match cache.health.get(machine_id) {
                Some(MachineHealth {
                    status: CachedHealth::Offline,
                    ..
                }) => return None,
                Some(MachineHealth {
                    status: CachedHealth::Online(descriptor),
                    checked_at,
                    ..
                }) => Some((*checked_at, descriptor.clone())),
                None => None,
            }
        };
        let default_entry = self
            .descriptors
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(machine_id)
            .cloned();
        match (health_entry, default_entry) {
            (Some((health_at, health_desc)), Some((desc_at, desc))) => {
                if desc_at > health_at {
                    Some(desc)
                } else {
                    Some(health_desc)
                }
            }
            (Some((_, health_desc)), None) => Some(health_desc),
            (None, Some((_, desc))) => Some(desc),
            (None, None) => None,
        }
    }

    fn store_path(&self) -> PathBuf {
        self.data_dir.join("remote-machines.json")
    }

    pub fn machine_for_environment(&self, environment_id: &str) -> Result<Machine, String> {
        self.list()?
            .into_iter()
            .find(|machine| machine.environment_id == environment_id)
            .ok_or_else(|| "Machine is no longer connected".into())
    }

    /// A user's Retry: the next request to this machine dials SSH again
    /// instead of returning the failure remembered for a few seconds.
    pub fn retry_machine(&self, machine_id: &str) {
        self.tunnels.forget_failure(machine_id);
    }

    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::Relaxed);
        if let Ok(jobs) = self.jobs.lock() {
            for job in jobs.values() {
                job.cancel();
            }
        }
        self.tunnels.clear();
    }
    fn job(&self, id: &str) -> Result<Arc<Job>, String> {
        self.jobs
            .lock()
            .map_err(|_| "Connection setup is unavailable")?
            .get(id)
            .cloned()
            .ok_or_else(|| "Connection setup has expired".into())
    }
}

impl std::fmt::Debug for Connections {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connections")
            .field("data_dir", &self.data_dir)
            .finish_non_exhaustive()
    }
}

impl Drop for Connections {
    fn drop(&mut self) {
        self.shutdown();
    }
}

static DEFAULT_CONNECTIONS: OnceLock<RwLock<Option<Arc<Connections>>>> = OnceLock::new();

/// Installs the shared transport used by path-based workspace services.
pub fn set_default_connections(connections: Arc<Connections>) {
    let slot = DEFAULT_CONNECTIONS.get_or_init(|| RwLock::new(None));
    *slot
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(connections);
}

pub fn default_connections() -> Result<Arc<Connections>, String> {
    DEFAULT_CONNECTIONS
        .get_or_init(|| RwLock::new(None))
        .read()
        .map_err(|_| "Remote connections are unavailable")?
        .clone()
        .ok_or_else(|| "Remote connections are unavailable".into())
}

pub const REMOTE_PATH_PREFIX: &str = "remote://";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemotePath {
    pub environment_id: String,
    pub host_path: String,
}

/// Qualifies a host path without losing Windows drive letters or UNC roots.
pub fn remote_path(environment_id: &str, host_path: &str) -> String {
    let path = host_path.replace('\\', "/");
    let path = if path.starts_with("//") {
        &path[1..]
    } else {
        path.trim_start_matches('/')
    };
    format!("{REMOTE_PATH_PREFIX}{environment_id}/{path}")
}

pub fn parse_remote_path(path: &str) -> Option<RemotePath> {
    let path = path.strip_prefix(REMOTE_PATH_PREFIX)?.replace('\\', "/");
    let (environment_id, host_path) = path.split_once('/')?;
    if environment_id.is_empty() {
        return None;
    }
    let bytes = host_path.as_bytes();
    let drive = bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/');
    Some(RemotePath {
        environment_id: environment_id.into(),
        host_path: if drive {
            host_path.into()
        } else {
            format!("/{host_path}")
        },
    })
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredMachine {
    id: String,
    name: String,
    endpoint: String,
    environment_id: String,
    token: String,
    #[serde(default)]
    ssh: Option<SshTarget>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub endpoint: String,
    pub environment_id: String,
    pub ssh: Option<SshTarget>,
}

impl StoredMachine {
    fn public(&self) -> Machine {
        Machine {
            id: self.id.clone(),
            name: self.name.clone(),
            endpoint: self.endpoint.clone(),
            environment_id: self.environment_id.clone(),
            ssh: self.ssh.clone(),
        }
    }
}

fn endpoint(value: &str) -> Result<String, String> {
    let url = url::Url::parse(value.trim()).map_err(|_| "Enter a valid host URL")?;
    let host = url.host_str().ok_or("Host URL has no hostname")?;
    let loopback = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback)) {
        return Err("Use HTTPS, or an HTTP loopback address forwarded through SSH".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("Host URL must contain only the scheme, hostname, and port".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn read(path: &Path) -> Result<Vec<StoredMachine>, String> {
    match std::fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "Remote connection store is invalid".into())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn write(path: &Path, machines: &[StoredMachine]) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing connection directory")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!("remote-machines-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<(), String> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
        file.write_all(&serde_json::to_vec(machines).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        std::fs::rename(&temporary, path).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

/// Hosts split large session syncs into pieces below this cap
/// (`host/sync-transfer.ts`), so it bounds memory without limiting transcripts.
const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// `environment.describe` is an in-memory metadata response on the host; keep
/// its timeout bounded so a half-open tunnel does not stall health probes for 30s.
const DESCRIBE_RPC_TIMEOUT: Duration = Duration::from_secs(8);

fn rpc(
    endpoint: &str,
    token: &str,
    environment_id: Option<&str>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let timeout = if method == "environment.describe" {
        DESCRIBE_RPC_TIMEOUT
    } else {
        DEFAULT_RPC_TIMEOUT
    };
    rpc_with_timeout(endpoint, token, environment_id, method, params, timeout)
}

/// One pool for every host: through an SSH tunnel each new connection opens a
/// new SSH channel, which costs a round trip before the request is sent.
fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .redirects(0)
            .timeout_connect(Duration::from_secs(5))
            .max_idle_connections_per_host(8)
            .build()
    })
}

const INCOMPLETE: &str = "The host request did not complete. Retry to confirm its result.";

fn rpc_with_timeout(
    endpoint: &str,
    token: &str,
    environment_id: Option<&str>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let payload = json!({ "version": 1, "environmentId": environment_id, "method": method, "params": params })
        .to_string();
    // A pooled connection the host closed while idle is dropped or retried
    // by ureq itself before the request is written.
    let response = agent()
        .post(&format!("{endpoint}/rpc"))
        .timeout(timeout)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(&payload);
    let response = match response {
        Ok(response) => response,
        Err(ureq::Error::Status(_, response)) => response,
        Err(ureq::Error::Transport(error)) if connection_refused(&error) => {
            return Err(
                "Machine is unreachable. Check the host and SSH tunnel, then reconnect.".into(),
            )
        }
        Err(_) => return Err(INCOMPLETE.into()),
    };
    let status = response.status();
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("Host response is too large".into());
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid host response")?;
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return Err(format!("Host rejected request: {error}"));
    }
    if status != 200 {
        return Err(format!("Host returned HTTP {status}"));
    }
    value
        .get("result")
        .cloned()
        .ok_or_else(|| "Invalid host response".into())
}

/// Whether the host answers a small request on a new connection within a few
/// seconds, which tells a slow request from a dead SSH link.
fn tunnel_answers(endpoint: &str, token: &str, environment_id: &str) -> bool {
    let payload = json!({ "version": 1, "environmentId": environment_id,
        "method": "environment.describe", "params": {"supportedProviders": protocol::supported_providers()} });
    ureq::AgentBuilder::new()
        .redirects(0)
        .max_idle_connections(0)
        .timeout_connect(Duration::from_secs(2))
        .timeout(Duration::from_secs(3))
        .build()
        .post(&format!("{endpoint}/rpc"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string())
        // Any HTTP answer, even an error, proves the link carries requests.
        .map_or_else(|error| matches!(error, ureq::Error::Status(..)), |_| true)
}

// Only a refused connection proves the local forwarding listener is gone.
// A slow request or an interrupted response says nothing about SSH health.
fn connection_refused(error: &ureq::Transport) -> bool {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(error) = source {
        if error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::ConnectionRefused)
        {
            return true;
        }
        source = error.source();
    }
    false
}

impl Connections {
    pub fn list(&self) -> Result<Vec<Machine>, String> {
        let machines: Vec<Machine> = {
            let _guard = self
                .store
                .lock()
                .map_err(|_| "Connection store is locked")?;
            read(&self.store_path())?
                .iter()
                .map(StoredMachine::public)
                .collect()
        };
        self.update_cached_machines(machines.clone());
        Ok(machines)
    }

    pub fn connect(&self, name: String, url: String, token: String) -> Result<Machine, String> {
        let endpoint = endpoint(&url)?;
        let token = token.trim().to_string();
        if token.len() != 43
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("Enter the device token issued by monocode-host pair".into());
        }
        let descriptor = rpc(
            &endpoint,
            &token,
            None,
            "environment.describe",
            json!({"supportedProviders":protocol::supported_providers()}),
        )?;
        if descriptor.get("protocolVersion").and_then(Value::as_u64) != Some(1) {
            return Err("This host uses an incompatible protocol version".into());
        }
        let environment_id = descriptor
            .get("environmentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("Host identity is missing")?
            .to_string();
        let name = if name.trim().is_empty() {
            descriptor
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("Remote machine")
                .to_string()
        } else {
            name.trim().chars().take(100).collect()
        };
        let (machine, public_machines) = {
            let _guard = self
                .store
                .lock()
                .map_err(|_| "Connection store is locked")?;
            let path = self.store_path();
            let mut machines = read(&path)?;
            let existing = machines.iter().find(|m| m.environment_id == environment_id);
            let id = existing
                .map(|m| m.id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            let machine = StoredMachine {
                id: id.clone(),
                name,
                endpoint,
                environment_id,
                token,
                ssh: existing.and_then(|m| m.ssh.clone()),
            };
            machines.retain(|m| m.id != id);
            machines.push(machine.clone());
            write(&path, &machines)?;
            let public_machines = machines.iter().map(StoredMachine::public).collect();
            (machine.public(), public_machines)
        };
        self.update_cached_machines(public_machines);
        if descriptor
            .get("providers")
            .and_then(Value::as_array)
            .is_some()
        {
            self.descriptors
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(machine.id.clone(), (Instant::now(), descriptor.clone()));
            self.record_online(&machine.id, descriptor);
        }
        Ok(machine)
    }

    pub fn disconnect(&self, machine_id: &str) -> Result<(), String> {
        let public_machines = {
            let _guard = self
                .store
                .lock()
                .map_err(|_| "Connection store is locked")?;
            let path = self.store_path();
            let mut machines = read(&path)?;
            machines.retain(|m| m.id != machine_id);
            write(&path, &machines)?;
            machines.iter().map(StoredMachine::public).collect()
        };
        self.update_cached_machines(public_machines);
        self.tunnels.remove(machine_id);
        self.forget_machine_state(machine_id);
        Ok(())
    }

    fn forget_machine_state(&self, machine_id: &str) {
        self.descriptors
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(machine_id);
        self.lock_snapshots().clear_machine(machine_id);
    }

    /// Probes one machine's health via `environment.describe` and updates the
    /// in-memory health cache.
    pub fn probe_health(&self, machine_id: &str, providers: &[&str]) -> Result<Value, String> {
        self.request(
            machine_id,
            "environment.describe",
            json!({ "supportedProviders": providers }),
        )
    }

    pub fn request(
        &self,
        machine_id: &str,
        method: &str,
        mut params: Value,
    ) -> Result<Value, String> {
        // Only a describe for the default providers is reused by `describe`;
        // other lists filter `providers` differently.
        let default_describe =
            method == "environment.describe" && params.get("supportedProviders").is_none();
        if method == "environment.describe" {
            let values = params
                .as_object_mut()
                .ok_or("Invalid host descriptor parameters")?;
            values
                .entry("supportedProviders")
                .or_insert_with(|| json!(protocol::supported_providers()));
        }
        if !supported_remote_method(method) {
            return Err("Unsupported remote operation".into());
        }
        let machine = {
            let _guard = self
                .store
                .lock()
                .map_err(|_| "Connection store is locked")?;
            read(&self.store_path())?
                .into_iter()
                .find(|m| m.id == machine_id)
                .ok_or("Machine is no longer connected")?
        };
        let outcome = (|| -> Result<Value, String> {
            let tunnel_lease = if let Some(target) = &machine.ssh {
                Some(self.tunnels.endpoint(&machine.id, target)?)
            } else {
                None
            };
            let endpoint = tunnel_lease
                .as_ref()
                .map(|lease| lease.endpoint.as_str())
                .unwrap_or(&machine.endpoint);
            let response = rpc(
                endpoint,
                &machine.token,
                Some(&machine.environment_id),
                method,
                params,
            );
            if let (Err(error), Some(lease)) = (&response, &tunnel_lease) {
                // A refused connection means the forwarding listener is gone. A
                // request that never completed may mean the SSH link died while
                // ssh still listens (after sleep or a network change); ssh only
                // notices after its keepalives fail, so ask on a new connection.
                if error.starts_with("Machine is unreachable")
                    || (error == INCOMPLETE
                        && !tunnel_answers(endpoint, &machine.token, &machine.environment_id))
                {
                    self.tunnels.invalidate(&machine.id, lease);
                }
            }
            let result = response?;
            if method == "environment.describe"
                && result.get("environmentId").and_then(Value::as_str)
                    != Some(machine.environment_id.as_str())
            {
                return Err(
                    "Host identity changed. Add this machine again before continuing.".into(),
                );
            }
            Ok(result)
        })();
        if method == "environment.describe" {
            match &outcome {
                Ok(result) if result.get("providers").and_then(Value::as_array).is_some() => {
                    if default_describe {
                        self.descriptors
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .insert(machine.id.clone(), (Instant::now(), result.clone()));
                    }
                    self.record_online(&machine.id, result.clone());
                }
                Ok(_) => {}
                Err(_) => self.record_offline(&machine.id),
            }
        }
        outcome
    }
}

fn supported_remote_method(method: &str) -> bool {
    matches!(
        method,
        "environment.describe"
            | "projects.list"
            | "projects.browse"
            | "projects.open"
            | "models.list"
            | "sessions.list"
            | "sessions.update"
            | "sessions.delete"
            | "sessions.sync"
            | "sessions.syncChunk"
            | "agentSessions.list"
            | "agentSessions.import"
            | "commands.dispatch"
            // An agent's `monocode-host app` calls, relayed to this desktop.
            | "app.pending"
            | "app.reply"
            // Host-owned orchestration roster and controls (`sessions.orchestration`).
            | "orchestration.roster"
            | "orchestration.enable"
            | "orchestration.stopAgent"
            | "orchestration.closeAgent"
            | "orchestration.stopAll"
            | "attachments.upload"
            | "attachments.read"
            | "devices.revokeSelf"
            | "git.diff"
            | "git.branches"
            | "git.switch"
            | "git.createBranch"
            | "git.worktrees"
            | "git.worktreeCreate"
            | "files.read"
            | "files.list"
            | "files.index"
            | "workspace.run"
            | "files.search"
            | "files.searchContent"
            | "files.create"
            | "files.write"
            | "git.index"
            | "git.fileDiff"
            | "git.action"
            // Pairing a phone with the host, for use without this desktop.
            | "phones.invite"
            | "phones.inviteStatus"
            | "phones.reach"
            | "phones.serve"
    )
}

/// Builds the host from the fork's source branch for this machine, uploads
/// it and returns the script that installs it.
fn upload_source_build(
    data: &Path,
    target: &SshTarget,
    platform: ssh::HostPlatform,
    job: &Arc<Job>,
    askpass: &ssh_askpass::Askpass,
) -> Result<String, String> {
    let windows = platform == ssh::HostPlatform::Windows;
    let probe = ssh::run_script(
        target,
        platform,
        if windows {
            host_source::WINDOWS_MACHINE_PROBE
        } else {
            host_source::MACHINE_PROBE
        }
        .into(),
        job,
        askpass,
    )?;
    let package = host_source::build(data, &host_source::parse_machine(&probe)?, job)?;
    job.message("Uploading MonoCode Host to the machine…");
    if windows {
        ssh::upload_package_windows(target, &package.file, package.bytes, job, askpass)?;
        return Ok(ssh::uploaded_package_script_windows(
            target.remote_port,
            &package.version,
            &package.file,
            &package.sha256,
        ));
    }
    ssh::upload_package(target, &package.file, package.bytes, job, askpass)?;
    Ok(ssh::uploaded_package_script(
        target.remote_port,
        &package.version,
        &package.file,
        &package.sha256,
        package.reuse_node.as_deref(),
    ))
}

impl Connections {
    fn start_ssh_job(
        self: &Arc<Self>,
        target: SshTarget,
        name: String,
        existing: Option<StoredMachine>,
        upgrade: bool,
    ) -> Result<String, String> {
        let job = Job::new();
        let id = job.view().id;
        {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "Connection setup is unavailable")?;
            if jobs.values().any(|job| !job.view().done) {
                return Err(
                    "Another SSH connection is being set up. Finish or cancel it first.".into(),
                );
            }
            jobs.retain(|_, job| !job.view().done);
            jobs.insert(id.clone(), job.clone());
        }
        let state = self.clone();
        std::thread::spawn(move || {
            let prepared = (|| -> Result<(StoredMachine, Tunnel, Value), String> {
                let askpass = job.askpass()?;
                let mut target = target;
                let mut machine = if let Some(mut existing) = existing {
                    if upgrade {
                        let platform = ssh::detect_platform(&target, &job, &askpass)?;
                        let script = upload_source_build(
                            &state.data_dir,
                            &target,
                            platform,
                            &job,
                            &askpass,
                        )?;
                        job.message("Updating MonoCode Host on the machine…");
                        let output = ssh::run_script(&target, platform, script, &job, &askpass)?;
                        let info: Value = serde_json::from_str(output.lines().last().unwrap_or(""))
                            .map_err(|_| "Host update returned an invalid response")?;
                        target.remote_port = info
                            .get("port")
                            .and_then(Value::as_u64)
                            .and_then(|v| u16::try_from(v).ok())
                            .filter(|p| *p > 0)
                            .ok_or("Host did not report a valid port")?;
                        existing.ssh = Some(target.clone());
                    } else {
                        job.message("Reconnecting to the machine…");
                    }
                    existing
                } else {
                    let platform = ssh::detect_platform(&target, &job, &askpass)?;
                    job.message("Installing or starting MonoCode Host…");
                    let output = ssh::run_script(
                        &target,
                        platform,
                        ssh::bootstrap_script(platform),
                        &job,
                        &askpass,
                    )?;
                    let info: Value = serde_json::from_str(output.lines().last().unwrap_or(""))
                        .map_err(|_| "Host setup returned an invalid response")?;
                    target.remote_port = info
                        .get("port")
                        .and_then(Value::as_u64)
                        .and_then(|v| u16::try_from(v).ok())
                        .filter(|p| *p > 0)
                        .ok_or("Host did not report a valid port")?;
                    job.message("Pairing this desktop with the host…");
                    let pair = ssh::run_script(
                        &target,
                        platform,
                        ssh::pairing_script(platform, &ssh::device_name()),
                        &job,
                        &askpass,
                    )?;
                    let pair: Value = serde_json::from_str(pair.lines().last().unwrap_or(""))
                        .map_err(|_| "Host pairing returned an invalid response")?;
                    let token = pair
                        .get("token")
                        .and_then(Value::as_str)
                        .filter(|s| {
                            s.len() == 43
                                && s.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                        })
                        .ok_or("Host returned an invalid device credential")?
                        .to_string();
                    let environment_id = pair
                        .get("environmentId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or("Host identity is missing")?
                        .to_string();
                    StoredMachine {
                        id: uuid::Uuid::new_v4().to_string(),
                        name,
                        endpoint: format!("ssh://{}", target.target),
                        environment_id,
                        token,
                        ssh: Some(target.clone()),
                    }
                };
                job.message("Opening the secure connection…");
                let tunnel = Tunnel::start(&target, Some(&job), Some(&askpass))?;
                let descriptor = rpc(
                    &format!("http://127.0.0.1:{}", tunnel.port),
                    &machine.token,
                    Some(&machine.environment_id),
                    "environment.describe",
                    json!({"supportedProviders":protocol::supported_providers()}),
                )?;
                if descriptor.get("protocolVersion").and_then(Value::as_u64) != Some(1) {
                    return Err("This host uses an incompatible protocol version".into());
                }
                if descriptor.get("environmentId").and_then(Value::as_str)
                    != Some(&machine.environment_id)
                {
                    return Err(
                        "Host identity changed. Remove this connection and add the machine again."
                            .into(),
                    );
                }
                if upgrade {
                    let capabilities = descriptor.get("capabilities").and_then(Value::as_array);
                    let supports = |name: &str| {
                        capabilities.is_some_and(|entries| {
                            entries.iter().any(|entry| entry.as_str() == Some(name))
                        })
                    };
                    if !supports("git.index")
                        || !supports("files.list")
                        || !supports("files.create")
                        || !supports("files.searchContent")
                    {
                        return Err("The installed host package still lacks Explorer and Changes. Install a newer MonoCode release with updated host packages.".into());
                    }
                }
                if machine.name.trim().is_empty() {
                    machine.name = descriptor
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(&target.target)
                        .chars()
                        .take(100)
                        .collect();
                }
                Ok((machine, tunnel, descriptor))
            })();
            job.complete(|| {
                let (mut machine, tunnel, descriptor) = prepared?;
                let (public_machine, public_machines) = {
                    let _guard = state
                        .store
                        .lock()
                        .map_err(|_| "Connection store is locked")?;
                    let path = state.store_path();
                    let mut machines = read(&path)?;
                    if let Some(old) = machines
                        .iter()
                        .find(|m| m.environment_id == machine.environment_id)
                    {
                        machine.id = old.id.clone();
                    }
                    machines.retain(|m| m.id != machine.id);
                    machines.push(machine.clone());
                    write(&path, &machines)?;
                    let public_machines = machines.iter().map(StoredMachine::public).collect();
                    (machine.public(), public_machines)
                };
                state.tunnels.insert(machine.id.clone(), tunnel);
                state.update_cached_machines(public_machines);
                if descriptor
                    .get("providers")
                    .and_then(Value::as_array)
                    .is_some()
                {
                    state
                        .descriptors
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .insert(
                            public_machine.id.clone(),
                            (Instant::now(), descriptor.clone()),
                        );
                    state.record_online(&public_machine.id, descriptor);
                }
                Ok(public_machine)
            });
        });
        Ok(id)
    }

    pub fn ssh_begin(
        self: &Arc<Self>,
        target: String,
        name: String,
        port: Option<u16>,
    ) -> Result<String, String> {
        let target = ssh::validate_target(&target, port)?;
        self.start_ssh_job(
            SshTarget {
                target,
                port,
                remote_port: 3774,
            },
            name.trim().chars().take(100).collect(),
            None,
            false,
        )
    }

    pub fn ssh_reconnect(
        self: &Arc<Self>,
        machine_id: &str,
        upgrade: bool,
    ) -> Result<String, String> {
        let machine = {
            let _guard = self
                .store
                .lock()
                .map_err(|_| "Connection store is locked")?;
            read(&self.store_path())?
                .into_iter()
                .find(|m| m.id == machine_id)
                .ok_or("Machine is no longer connected")?
        };
        let target = machine
            .ssh
            .clone()
            .ok_or("This connection does not use SSH")?;
        self.start_ssh_job(target, machine.name.clone(), Some(machine), upgrade)
    }

    pub fn ssh_poll(&self, job_id: &str) -> Result<JobView, String> {
        Ok(self.job(job_id)?.view())
    }

    pub fn ssh_answer(&self, job_id: &str, prompt_id: &str, answer: String) -> Result<(), String> {
        self.job(job_id)?.answer(prompt_id, answer)
    }

    pub fn ssh_cancel(&self, job_id: &str) -> Result<(), String> {
        self.job(job_id)?.cancel();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct ReceivedRequest {
        headers: String,
        payload: Value,
    }

    fn host_fixture(
        responses: Vec<Value>,
    ) -> (
        String,
        std::sync::mpsc::Receiver<ReceivedRequest>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (sender, receiver) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            for response in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut headers = String::new();
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap();
                        }
                    }
                    headers.push_str(&line);
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let _ = sender.send(ReceivedRequest {
                    headers,
                    payload: serde_json::from_slice(&body).unwrap(),
                });
                let body = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
            }
        });
        (endpoint, receiver, server)
    }

    #[test]
    fn existing_store_remains_compatible_and_credentials_are_private() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote-machines.json");
        std::fs::write(&path, r#"[{"id":"old","name":"server","endpoint":"https://host.example","environmentId":"env","token":"private"}]"#).unwrap();
        let connections = Connections::new(dir.path());
        let machine = connections.machine_for_environment("env").unwrap();
        assert_eq!(machine.id, "old");
        assert_eq!(machine.ssh, None);
        assert!(!serde_json::to_string(&machine).unwrap().contains("private"));
        assert!(!format!("{connections:?}").contains("private"));
        connections.disconnect("old").unwrap();
        assert!(connections.list().unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "[]");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn connecting_same_host_keeps_identity_and_scopes_authenticated_requests() {
        let descriptor =
            json!({ "result": { "protocolVersion": 1, "environmentId": "env", "name": "Server" }});
        let (url, requests, server) = host_fixture(vec![
            descriptor.clone(),
            descriptor,
            json!({ "result": { "projects": [] } }),
            json!({ "result": { "protocolVersion": 1, "environmentId": "replacement" } }),
        ]);
        let dir = tempfile::tempdir().unwrap();
        let connections = Connections::new(dir.path());
        let token = "a".repeat(43);
        let first = connections
            .connect("".into(), url.clone(), token.clone())
            .unwrap();
        assert_eq!(first.name, "Server");
        let second = connections
            .connect(" New name ".into(), url, token.clone())
            .unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(second.name, "New name");
        assert_eq!(connections.list().unwrap().len(), 1);
        assert_eq!(
            connections
                .request(&first.id, "projects.list", json!({}))
                .unwrap(),
            json!({ "projects": [] })
        );
        let error = connections
            .request(&first.id, "environment.describe", json!({}))
            .unwrap_err();
        assert!(error.starts_with("Host identity changed"));
        server.join().unwrap();
        let requests: Vec<_> = requests.iter().collect();
        assert_eq!(requests.len(), 4);
        for request in &requests {
            assert!(request.headers.starts_with("POST /rpc HTTP/1.1"));
            assert!(request
                .headers
                .contains(&format!("Authorization: Bearer {token}")));
            assert_eq!(request.payload["version"], 1);
        }
        assert_eq!(requests[0].payload["environmentId"], Value::Null);
        assert_eq!(requests[2].payload["environmentId"], "env");
        assert_eq!(requests[2].payload["method"], "projects.list");
        assert!(requests[3].payload["params"]["supportedProviders"]
            .as_array()
            .unwrap()
            .contains(&json!("devin")));
    }

    #[test]
    fn incompatible_pairing_does_not_create_a_machine() {
        let (url, _, server) = host_fixture(vec![
            json!({ "result": { "protocolVersion": 2, "environmentId": "env" } }),
        ]);
        let dir = tempfile::tempdir().unwrap();
        let connections = Connections::new(dir.path());
        assert!(connections
            .connect("".into(), url, "a".repeat(43))
            .unwrap_err()
            .contains("incompatible"));
        server.join().unwrap();
        assert!(connections.list().unwrap().is_empty());
        assert!(!dir.path().join("remote-machines.json").exists());
    }

    #[test]
    fn invalid_store_and_unknown_remote_operations_never_fall_back() {
        let dir = tempfile::tempdir().unwrap();
        let connections = Connections::new(dir.path());
        assert_eq!(
            connections
                .request("missing", "git.arbitrary", json!({}))
                .unwrap_err(),
            "Unsupported remote operation"
        );
        assert_eq!(
            connections
                .request("missing", "files.read", json!({ "path": "/tmp/private" }))
                .unwrap_err(),
            "Machine is no longer connected"
        );
        std::fs::write(connections.store_path(), "invalid").unwrap();
        assert!(connections.list().is_err());
        assert!(connections.disconnect("missing").is_err());
        assert_eq!(
            std::fs::read_to_string(connections.store_path()).unwrap(),
            "invalid"
        );
    }

    #[test]
    fn remote_paths_round_trip_unix_drives_and_unc_roots() {
        for (host, normalized, qualified) in [
            (
                "/home/user/repo",
                "/home/user/repo",
                "remote://env/home/user/repo",
            ),
            (
                r"C:\Users\Nick\repo",
                "C:/Users/Nick/repo",
                "remote://env/C:/Users/Nick/repo",
            ),
            (
                r"\\server\share\repo",
                "//server/share/repo",
                "remote://env//server/share/repo",
            ),
            ("/", "/", "remote://env/"),
            ("C:", "C:", "remote://env/C:"),
        ] {
            assert_eq!(remote_path("env", host), qualified);
            let parsed = parse_remote_path(qualified).unwrap();
            assert_eq!(parsed.environment_id, "env");
            assert_eq!(parsed.host_path, normalized);
        }
        assert!(parse_remote_path("/local/repo").is_none());
        assert!(parse_remote_path("remote://env").is_none());
        assert!(parse_remote_path("remote:///repo").is_none());
    }

    #[test]
    fn a_slow_host_does_not_look_like_a_dead_tunnel() {
        use std::{net::TcpListener, thread, time::Duration};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            thread::sleep(Duration::from_millis(200));
        });
        let error = ureq::get(&url)
            .timeout(Duration::from_millis(50))
            .call()
            .unwrap_err();
        let ureq::Error::Transport(error) = error else {
            panic!("Expected a timeout")
        };
        assert!(!connection_refused(&error));
        server.join().unwrap();
        // A freed ephemeral port can be claimed by another parallel fixture.
        // Exercise ureq's actual wrapped I/O source without that port race.
        let error = ureq::Error::from(std::io::Error::from(std::io::ErrorKind::ConnectionRefused));
        let ureq::Error::Transport(error) = error else {
            panic!("Expected a refused connection")
        };
        assert!(connection_refused(&error));
    }

    /// Updates a real SSH machine's host from the source branch, as "Update
    /// Host" does, on Unix or Windows. It restarts that host:
    /// MONOCODE_E2E_SSH=<target> MONOCODE_E2E_DATA=<scratch dir> to run.
    #[test]
    #[ignore = "restarts the host on MONOCODE_E2E_SSH"]
    fn updates_a_real_host_from_the_source_branch() {
        let target = SshTarget {
            target: std::env::var("MONOCODE_E2E_SSH").expect("MONOCODE_E2E_SSH"),
            port: None,
            remote_port: 3774,
        };
        let data = std::env::var("MONOCODE_E2E_DATA").expect("MONOCODE_E2E_DATA");
        let job = Job::new();
        let askpass = job.askpass().unwrap();
        let platform = ssh::detect_platform(&target, &job, &askpass).unwrap();
        let started = std::time::Instant::now();
        let script =
            upload_source_build(Path::new(&data), &target, platform, &job, &askpass).unwrap();
        eprintln!(
            "{platform:?}: built and uploaded in {:?}",
            started.elapsed()
        );
        let output = ssh::run_script(&target, platform, script, &job, &askpass).unwrap();
        eprintln!("installed: {}", output.lines().last().unwrap_or(""));
    }

    #[test]
    fn desktop_forwards_supported_host_operations() {
        for method in [
            "git.branches",
            "git.switch",
            "git.createBranch",
            "git.worktrees",
            "git.worktreeCreate",
            "attachments.upload",
            "attachments.read",
            "phones.invite",
            "phones.inviteStatus",
            "phones.serve",
            "app.pending",
            "app.reply",
            "orchestration.roster",
            "orchestration.enable",
            "orchestration.stopAgent",
            "orchestration.closeAgent",
            "orchestration.stopAll",
            "agentSessions.list",
            "agentSessions.import",
        ] {
            assert!(supported_remote_method(method), "{method}");
        }
        assert!(!supported_remote_method("git.arbitrary"));
    }
    #[test]
    fn endpoints_require_an_encrypted_route_and_no_embedded_secrets() {
        assert_eq!(
            endpoint("http://127.0.0.1:3774/").unwrap(),
            "http://127.0.0.1:3774"
        );
        assert!(endpoint("http://[::1]:3774").is_ok());
        assert!(endpoint("https://host.example").is_ok());
        for url in [
            "http://192.168.1.5:3774",
            "file:///tmp/socket",
            "https://user:secret@host.example",
            "https://host.example/rpc",
            "https://host.example?token=secret",
            "https://host.example#secret",
        ] {
            assert!(endpoint(url).is_err(), "{url}");
        }
    }
    #[test]
    fn public_machine_metadata_never_contains_the_token() {
        let stored = StoredMachine {
            id: "id".into(),
            name: "server".into(),
            endpoint: "https://host.example".into(),
            environment_id: "env".into(),
            token: "secret".into(),
            ssh: None,
        };
        let value = serde_json::to_string(&stored.public()).unwrap();
        assert!(!value.contains("secret"));
        assert!(!value.contains("token"));
    }

    #[test]
    fn cached_snapshot_seeds_from_store_tracks_health_and_prunes_on_disconnect() {
        let descriptor = json!({
            "protocolVersion": 1,
            "environmentId": "env-a",
            "name": "Alpha",
            "providers": ["codex"],
            "capabilities": ["workspace.run", "git.worktreeCreate", "phones.direct"],
        });
        let (url, _, server) = host_fixture(vec![
            json!({ "result": descriptor }),
            json!({ "result": descriptor }),
        ]);
        let dir = tempfile::tempdir().unwrap();
        let connections = Connections::new(dir.path());
        let token = "a".repeat(43);

        // Connecting populates both the cached machine list and online health immediately.
        let machine = connections.connect("".into(), url, token).unwrap();
        let snapshot = connections.cached_snapshot();
        assert!(snapshot.loaded);
        assert_eq!(snapshot.machines, vec![machine.clone()]);
        assert_eq!(
            snapshot.health.get(&machine.id).map(|h| &h.status),
            Some(&CachedHealth::Online(descriptor.clone()))
        );
        assert_eq!(
            snapshot.health[&machine.id].probe_interval(),
            Duration::from_secs(8)
        );

        // A fresh Connections instance seeds saved machines from disk on first cached_snapshot().
        let cold = Connections::new(dir.path());
        let seeded = cold.cached_snapshot();
        assert!(seeded.loaded);
        assert_eq!(seeded.machines, vec![machine.clone()]);
        assert!(seeded.health.is_empty());

        // Probing updates the in-memory health cache with the fresh descriptor.
        let probed = cold.probe_health(&machine.id, &["codex"]).unwrap();
        assert_eq!(probed, descriptor);
        server.join().unwrap();
        let after_online = cold.cached_snapshot();
        assert_eq!(
            after_online.health.get(&machine.id).map(|h| &h.status),
            Some(&CachedHealth::Online(descriptor))
        );
        assert_eq!(after_online.health[&machine.id].failures, 0);

        // Once the server is gone, probing records Offline with backoff.
        assert!(cold.probe_health(&machine.id, &["codex"]).is_err());
        let after_offline = cold.cached_snapshot();
        let health = &after_offline.health[&machine.id];
        assert_eq!(health.status, CachedHealth::Offline);
        assert_eq!(health.failures, 1);
        assert_eq!(health.probe_interval(), Duration::from_secs(15));

        // Disconnecting removes the machine and prunes its cached health.
        cold.disconnect(&machine.id).unwrap();
        let after_disconnect = cold.cached_snapshot();
        assert!(after_disconnect.loaded);
        assert!(after_disconnect.machines.is_empty());
        assert!(after_disconnect.health.is_empty());
    }

    #[test]
    fn machine_health_backoff_caps_at_thirty_seconds() {
        let now = Instant::now();
        let online = MachineHealth {
            status: CachedHealth::Online(json!({})),
            checked_at: now,
            failures: 0,
        };
        assert_eq!(online.probe_interval(), Duration::from_secs(8));
        assert!(!online.due_for_probe(now + Duration::from_secs(7)));
        assert!(online.due_for_probe(now + Duration::from_secs(8)));

        let first_offline = MachineHealth {
            status: CachedHealth::Offline,
            checked_at: now,
            failures: 1,
        };
        assert_eq!(first_offline.probe_interval(), Duration::from_secs(15));
        assert!(!first_offline.due_for_probe(now + Duration::from_secs(14)));
        assert!(first_offline.due_for_probe(now + Duration::from_secs(15)));

        let repeated_offline = MachineHealth {
            status: CachedHealth::Offline,
            checked_at: now,
            failures: 5,
        };
        assert_eq!(repeated_offline.probe_interval(), Duration::from_secs(30));
        assert!(!repeated_offline.due_for_probe(now + Duration::from_secs(29)));
        assert!(repeated_offline.due_for_probe(now + Duration::from_secs(30)));
    }

    #[test]
    fn capability_helpers_detect_events_read_only_mcp_and_orchestration_v2() {
        let legacy = json!({
            "protocolVersion": 1,
            "environmentId": "env-old",
            "capabilities": ["sessions", "sessions.orchestration"]
        });
        assert!(!supports_events(&legacy));
        assert!(!supports_read_only(&legacy));
        assert!(!supports_mcp(&legacy));
        assert!(!supports_orchestration_v2(&legacy));
        assert!(needs_orchestration_upgrade(&legacy));

        let modern = json!({
            "protocolVersion": 1,
            "environmentId": "env-new",
            "capabilities": [
                "sessions",
                "sessions.orchestration",
                "sessions.events",
                "sessions.readOnly",
                "sessions.mcp",
                "sessions.orchestration.v2"
            ]
        });
        assert!(supports_events(&modern));
        assert!(supports_read_only(&modern));
        assert!(supports_mcp(&modern));
        assert!(supports_orchestration_v2(&modern));
        assert!(!needs_orchestration_upgrade(&modern));

        assert!(needs_orchestration_upgrade(&json!({})));
    }

    #[test]
    fn sse_frame_parser_and_decoder_handle_comments_events_chunk_splits_and_malformed_lines() {
        // Comments / heartbeats produce no events.
        assert_eq!(parse_sse_frame(": connected"), None);
        assert_eq!(parse_sse_frame(": ping"), None);
        assert_eq!(parse_sse_frame("event: unknown\ndata: {\"a\":1}"), None);
        assert_eq!(parse_sse_frame("event: session\ndata: not-json"), None);
        assert_eq!(parse_sse_frame("malformed line without colon"), None);
        assert_eq!(
            parse_sse_frame("event: app_pending\ndata: {\"sessionId\":\"\"}"),
            None
        );

        assert_eq!(
            parse_sse_frame(
                "event: session\ndata: {\"sessionId\":\"s1\",\"projectId\":\"p1\",\"status\":\"running\",\"version\":7,\"hasPendingApproval\":true,\"hasPendingQuestion\":false}"
            ),
            Some(HostEvent::Session(HostSessionEvent {
                session_id: "s1".into(),
                project_id: "p1".into(),
                status: "running".into(),
                version: 7,
                has_pending_approval: true,
                has_pending_question: false,
            }))
        );
        assert_eq!(
            parse_sse_frame("event: app_pending\ndata: {\"sessionId\":\"s1\"}"),
            Some(HostEvent::AppPending {
                session_id: "s1".into()
            })
        );
        assert_eq!(
            parse_sse_frame(
                "event: orchestration\ndata: {\"leadSessionId\":\"lead-1\",\"projectId\":\"p1\"}"
            ),
            Some(HostEvent::Orchestration {
                lead_session_id: "lead-1".into(),
                project_id: "p1".into()
            })
        );

        // Incremental decoder handles CRLF, arbitrary byte splits, comments, and malformed frames.
        let mut decoder = SseDecoder::new();
        let stream = concat!(
            ": connected\r\n\r\n",
            ": ping\n\n",
            "event: session\r\n",
            "data: {\"sessionId\":\"s2\",\"projectId\":\"p2\",\"status\":\"idle\",\"version\":3,\"hasPendingApproval\":false,\"hasPendingQuestion\":true}\r\n\r\n",
            "event: session\ndata: {broken\n\n",
            "event: app_pending\ndata: {\"sessionId\":\"s2\"}\n\n",
            "event: orchestration\ndata: {\"leadSessionId\":\"l2\",\"projectId\":\"p2\"}\n\n",
        );
        let mut collected = Vec::new();
        for chunk in stream.as_bytes().chunks(7) {
            collected.extend(decoder.push_bytes(chunk));
        }
        assert_eq!(
            collected,
            vec![
                HostEvent::Session(HostSessionEvent {
                    session_id: "s2".into(),
                    project_id: "p2".into(),
                    status: "idle".into(),
                    version: 3,
                    has_pending_approval: false,
                    has_pending_question: true,
                }),
                HostEvent::AppPending {
                    session_id: "s2".into()
                },
                HostEvent::Orchestration {
                    lead_session_id: "l2".into(),
                    project_id: "p2".into()
                },
            ]
        );
    }

    #[test]
    fn stream_events_authenticates_reconnects_and_cancels_cleanly() {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let token = "b".repeat(43);
        let expected_auth = format!("Authorization: Bearer {token}");
        let server_done = Arc::new(AtomicBool::new(false));
        let server_done_flag = server_done.clone();
        let server = std::thread::spawn(move || {
            let mut request_count = 0usize;
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                let mut headers = String::new();
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            length = v.trim().parse().unwrap();
                        }
                    }
                    headers.push_str(&line);
                }
                assert!(headers.contains(&expected_auth));
                assert!(!headers.to_ascii_lowercase().contains("origin:"));
                if request_line.starts_with("POST /rpc") {
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).unwrap();
                    let resp = json!({
                        "result": {
                            "protocolVersion": 1,
                            "environmentId": "env-sse",
                            "name": "SSE Host",
                            "providers": ["codex"],
                            "capabilities": ["sessions", "sessions.events", "sessions.orchestration.v2"]
                        }
                    })
                    .to_string();
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                        resp.len(),
                        resp
                    )
                    .unwrap();
                    continue;
                }
                assert!(request_line.starts_with("GET /events"));
                request_count += 1;
                if request_count == 1 {
                    // First SSE connection sends chunked connected + session event, then drops to test reconnect.
                    let frame1 = ": connected\n\n";
                    let frame2 = "event: session\ndata: {\"sessionId\":\"s1\",\"projectId\":\"p1\",\"status\":\"running\",\"version\":1,\"hasPendingApproval\":false,\"hasPendingQuestion\":false}\n\n";
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                        frame1.len(),
                        frame1,
                        frame2.len(),
                        frame2
                    )
                    .unwrap();
                } else {
                    // Second SSE connection sends orchestration event and stays open until client cancels.
                    let frame = "event: orchestration\ndata: {\"leadSessionId\":\"lead-1\",\"projectId\":\"p1\"}\n\n";
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n",
                        frame.len(),
                        frame
                    )
                    .unwrap();
                    let _ = stream.flush();
                    while !server_done_flag.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let connections = Connections::new(dir.path());
        let machine = connections.connect("".into(), url, token).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_on_second = cancel.clone();
        let mut received = Vec::new();
        connections
            .stream_events(&machine.id, cancel, |event| {
                received.push(event);
                if received.len() >= 2 {
                    cancel_on_second.store(true, Ordering::Relaxed);
                }
            })
            .unwrap();
        server_done.store(true, Ordering::Relaxed);
        server.join().unwrap();

        assert_eq!(received.len(), 2);
        assert!(matches!(received[0], HostEvent::Session(ref s) if s.session_id == "s1"));
        assert_eq!(
            received[1],
            HostEvent::Orchestration {
                lead_session_id: "lead-1".into(),
                project_id: "p1".into()
            }
        );
    }

    #[test]
    fn stream_events_returns_error_immediately_for_older_hosts_without_events_endpoint() {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let token = "c".repeat(43);
        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            length = v.trim().parse().unwrap();
                        }
                    }
                }
                if idx == 0 {
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).unwrap();
                    let resp = json!({
                        "result": {
                            "protocolVersion": 1,
                            "environmentId": "env-old",
                            "name": "Old Host",
                            "providers": ["codex"],
                            "capabilities": ["sessions"]
                        }
                    })
                    .to_string();
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                        resp.len(),
                        resp
                    )
                    .unwrap();
                } else {
                    let resp = r#"{"error":"Unsupported request origin or route"}"#;
                    write!(
                        stream,
                        "HTTP/1.1 403 Forbidden\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                        resp.len(),
                        resp
                    )
                    .unwrap();
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let connections = Connections::new(dir.path());
        let machine = connections.connect("".into(), url, token).unwrap();
        let err = connections
            .stream_events(&machine.id, Arc::new(AtomicBool::new(false)), |_| {})
            .unwrap_err();
        assert!(err.contains("does not support event stream"));
        server.join().unwrap();
    }

    #[test]
    fn stream_events_401_clears_cached_descriptor_and_records_offline() {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let token = "d".repeat(43);
        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            length = v.trim().parse().unwrap();
                        }
                    }
                }
                if idx == 0 {
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).unwrap();
                    let resp = json!({
                        "result": {
                            "protocolVersion": 1,
                            "environmentId": "env-revoked",
                            "name": "Revoked Host",
                            "providers": ["codex"],
                            "capabilities": ["sessions", "sessions.events"]
                        }
                    })
                    .to_string();
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                        resp.len(),
                        resp
                    )
                    .unwrap();
                } else {
                    let resp = r#"{"error":"Unauthorized"}"#;
                    write!(
                        stream,
                        "HTTP/1.1 401 Unauthorized\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                        resp.len(),
                        resp
                    )
                    .unwrap();
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let connections = Connections::new(dir.path());
        let machine = connections.connect("".into(), url, token).unwrap();
        assert!(connections
            .cached_descriptor(&machine.id)
            .as_ref()
            .is_some_and(supports_events));
        let err = connections
            .stream_events(&machine.id, Arc::new(AtomicBool::new(false)), |_| {})
            .unwrap_err();
        assert!(err.contains("invalid or revoked"), "{err}");
        assert!(
            connections.cached_descriptor(&machine.id).is_none(),
            "stale descriptor must be cleared after 401"
        );
        assert_eq!(
            connections
                .cached_snapshot()
                .health
                .get(&machine.id)
                .map(|h| &h.status),
            Some(&CachedHealth::Offline),
            "machine must be recorded offline after 401"
        );
        server.join().unwrap();
    }
}
