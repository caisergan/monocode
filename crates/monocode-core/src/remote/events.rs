//! Authenticated host `GET /events` SSE stream parser, reader, and per-session
//! wake notifier. Older hosts that do not advertise `sessions.events` return
//! 403/404 and callers fall back to polling.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex, OnceLock, Weak,
};
use std::time::{Duration, Instant};

/// Upper bound on one buffered SSE frame before discarding malformed data.
const MAX_SSE_BUFFER_BYTES: usize = 256 * 1024;
/// Host sends `: ping\n\n` every 25s; treat silence beyond 65s as a dead link.
const IDLE_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(65);
const SSE_READ_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_secs(3)
};
const RECONNECT_BACKOFF_MS: &[u64] = if cfg!(test) {
    &[20, 40, 80, 150]
} else {
    &[250, 500, 1_000, 2_000, 5_000, 10_000]
};

/// Payload of a host `event: session` SSE frame.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSessionEvent {
    pub session_id: String,
    #[serde(default)]
    pub project_id: String,
    pub status: String,
    #[serde(default)]
    pub version: u64,
    #[serde(default)]
    pub has_pending_approval: bool,
    #[serde(default)]
    pub has_pending_question: bool,
}

/// Live notification emitted by the host's `GET /events` SSE endpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostEvent {
    Session(HostSessionEvent),
    AppPending {
        session_id: String,
    },
    Orchestration {
        lead_session_id: String,
        project_id: String,
    },
}

/// Parses one complete SSE frame (text between blank-line delimiters) into a
/// typed `HostEvent`. Comment frames (`: connected`, `: ping`), unknown event
/// types, and malformed payloads return `None`.
pub fn parse_sse_frame(raw_frame: &str) -> Option<HostEvent> {
    let mut event_name: Option<String> = None;
    let mut data_lines: Vec<&str> = Vec::new();
    for line in raw_frame.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let Some((field, rest)) = line.split_once(':') else {
            continue;
        };
        // Per WHATWG SSE spec, strip a single leading space after ':'.
        let value = rest.strip_prefix(' ').unwrap_or(rest);
        match field {
            "event" => event_name = Some(value.to_owned()),
            "data" => data_lines.push(value),
            _ => {}
        }
    }
    if data_lines.is_empty() {
        return None;
    }
    let data = data_lines.join("\n");
    match event_name.as_deref() {
        Some("session") => {
            let parsed: HostSessionEvent = serde_json::from_str(&data).ok()?;
            if parsed.session_id.is_empty() {
                return None;
            }
            Some(HostEvent::Session(parsed))
        }
        Some("app_pending") => {
            let value: Value = serde_json::from_str(&data).ok()?;
            let session_id = value
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())?
                .to_owned();
            Some(HostEvent::AppPending { session_id })
        }
        Some("orchestration") => {
            let value: Value = serde_json::from_str(&data).ok()?;
            let lead_session_id = value
                .get("leadSessionId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())?
                .to_owned();
            let project_id = value
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            Some(HostEvent::Orchestration {
                lead_session_id,
                project_id,
            })
        }
        _ => None,
    }
}

/// Incremental SSE byte-stream decoder that handles arbitrary TCP chunk splits,
/// both `\n\n` and `\r\n\r\n` frame boundaries, and multi-byte UTF-8 sequences.
#[derive(Default)]
pub struct SseDecoder {
    buffer: Vec<u8>,
}

impl SseDecoder {
    pub fn new() -> Self {
        Self { buffer: Vec::new() }
    }

    /// Feeds raw bytes from the HTTP response body and returns every complete
    /// `HostEvent` parsed from the accumulated frames.
    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<HostEvent> {
        // Normalize CRLF -> LF byte-by-byte; ASCII '\r'/'\n' never appear inside
        // multi-byte UTF-8 sequences.
        for &byte in bytes {
            if byte == b'\r' {
                continue;
            }
            self.buffer.push(byte);
        }
        let mut events = Vec::new();
        while let Some(pos) = find_frame_delimiter(&self.buffer) {
            let frame_bytes: Vec<u8> = self.buffer.drain(..pos).collect();
            // Consume the `\n\n` delimiter itself.
            self.buffer.drain(..2);
            let frame = String::from_utf8_lossy(&frame_bytes);
            if let Some(event) = parse_sse_frame(&frame) {
                events.push(event);
            }
        }
        if self.buffer.len() > MAX_SSE_BUFFER_BYTES {
            self.buffer.clear();
        }
        events
    }

    pub fn push_str(&mut self, chunk: &str) -> Vec<HostEvent> {
        self.push_bytes(chunk.as_bytes())
    }
}

fn find_frame_delimiter(bytes: &[u8]) -> Option<usize> {
    bytes.windows(2).position(|pair| pair == b"\n\n")
}

/// Per-session wakeup handle so incoming host SSE events immediately unblock
/// active remote turn observers instead of sleeping out a 750 ms poll timer.
#[derive(Default)]
pub struct SessionWake {
    generation: Mutex<u64>,
    cvar: Condvar,
}

impl SessionWake {
    pub fn generation(&self) -> u64 {
        *self
            .generation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn notify(&self) {
        let mut gen = self
            .generation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *gen = gen.wrapping_add(1);
        self.cvar.notify_all();
    }

    /// Waits up to `timeout` for `generation` to advance past `seen`. Returns
    /// `true` if woken by a generation advance, `false` on timeout.
    pub fn wait_timeout(&self, seen: u64, timeout: Duration) -> bool {
        let guard = self
            .generation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *guard != seen {
            return true;
        }
        let (guard, _) = self
            .cvar
            .wait_timeout(guard, timeout)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard != seen
    }
}

#[derive(Default)]
pub(crate) struct SessionWakeHub {
    entries: Mutex<HashMap<(String, String), Weak<SessionWake>>>,
}

impl SessionWakeHub {
    pub(crate) fn get_or_create(&self, machine_id: &str, session_id: &str) -> Arc<SessionWake> {
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        map.retain(|_, weak| weak.strong_count() > 0);
        let key = (machine_id.to_owned(), session_id.to_owned());
        if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
            return existing;
        }
        let wake = Arc::new(SessionWake::default());
        map.insert(key, Arc::downgrade(&wake));
        wake
    }

    pub(crate) fn notify(&self, machine_id: &str, session_id: &str) {
        let wake = {
            let map = self
                .entries
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            map.get(&(machine_id.to_owned(), session_id.to_owned()))
                .and_then(Weak::upgrade)
        };
        if let Some(wake) = wake {
            wake.notify();
        }
    }
}

/// Dedicated agent for long-lived SSE streams: no overall request timeout,
/// bounded connect timeout, and a short read timeout so cancellation and
/// heartbeat checks remain responsive.
fn sse_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .redirects(0)
            .max_idle_connections(0)
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(SSE_READ_TIMEOUT)
            .build()
    })
}

enum StreamStop {
    Cancelled,
    Unauthorized(String),
    Fatal(String),
    Retry { connection_refused: bool },
}

fn sleep_cancelable(duration: Duration, cancel: &AtomicBool, shutdown: &AtomicBool) -> bool {
    let deadline = Instant::now() + duration;
    let step = Duration::from_millis(25);
    while Instant::now() < deadline {
        if cancel.load(Ordering::Relaxed) || shutdown.load(Ordering::Relaxed) {
            return true;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(remaining.min(step));
    }
    cancel.load(Ordering::Relaxed) || shutdown.load(Ordering::Relaxed)
}

fn stream_once(
    endpoint: &str,
    token: &str,
    cancel: &AtomicBool,
    shutdown: &AtomicBool,
    on_event: &mut impl FnMut(HostEvent),
) -> StreamStop {
    if cancel.load(Ordering::Relaxed) || shutdown.load(Ordering::Relaxed) {
        return StreamStop::Cancelled;
    }
    let response = sse_agent()
        .get(&format!("{endpoint}/events"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "text/event-stream")
        .set("Cache-Control", "no-cache")
        .call();
    let response = match response {
        Ok(response) => response,
        Err(ureq::Error::Status(status, _)) => {
            return match status {
                400 | 403 | 404 | 405 => StreamStop::Fatal(format!(
                    "Host does not support event stream (HTTP {status})"
                )),
                401 => StreamStop::Unauthorized("Device credential is invalid or revoked".into()),
                _ => StreamStop::Retry {
                    connection_refused: false,
                },
            };
        }
        Err(ureq::Error::Transport(error)) => {
            return StreamStop::Retry {
                connection_refused: super::connection_refused(&error),
            };
        }
    };
    if response.status() != 200 {
        return StreamStop::Retry {
            connection_refused: false,
        };
    }

    let mut reader = response.into_reader();
    let mut decoder = SseDecoder::new();
    let mut buf = [0u8; 4096];
    let mut last_activity = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) || shutdown.load(Ordering::Relaxed) {
            return StreamStop::Cancelled;
        }
        match reader.read(&mut buf) {
            Ok(0) => {
                return StreamStop::Retry {
                    connection_refused: false,
                };
            }
            Ok(n) => {
                last_activity = Instant::now();
                for event in decoder.push_bytes(&buf[..n]) {
                    on_event(event);
                    if cancel.load(Ordering::Relaxed) || shutdown.load(Ordering::Relaxed) {
                        return StreamStop::Cancelled;
                    }
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                if cancel.load(Ordering::Relaxed) || shutdown.load(Ordering::Relaxed) {
                    return StreamStop::Cancelled;
                }
                if last_activity.elapsed() > IDLE_HEARTBEAT_TIMEOUT {
                    return StreamStop::Retry {
                        connection_refused: false,
                    };
                }
            }
            Err(_) => {
                return StreamStop::Retry {
                    connection_refused: false,
                };
            }
        }
    }
}

impl super::Connections {
    /// Returns a wakeup handle for `(machine_id, session_id)` that advances
    /// whenever an incoming host SSE event touches that session.
    pub fn session_wake(&self, machine_id: &str, session_id: &str) -> Arc<SessionWake> {
        self.wakes.get_or_create(machine_id, session_id)
    }

    /// Wakes any active observer waiting on `(machine_id, session_id)`.
    pub fn notify_session_wake(&self, machine_id: &str, session_id: &str) {
        self.wakes.notify(machine_id, session_id);
    }

    /// Streams live `GET /events` SSE events from `machine_id` until `cancel`
    /// is set, `Connections::shutdown` runs, the machine is disconnected, or
    /// the host rejects `/events` as unsupported/unauthorized. Transient drops
    /// automatically reconnect with bounded exponential backoff.
    pub fn stream_events(
        &self,
        machine_id: &str,
        cancel: Arc<AtomicBool>,
        mut on_event: impl FnMut(HostEvent),
    ) -> Result<(), String> {
        let mut backoff_index = 0usize;
        loop {
            if cancel.load(Ordering::Relaxed) || self.shutdown.load(Ordering::Relaxed) {
                return Ok(());
            }
            let machine = {
                let _guard = self
                    .store
                    .lock()
                    .map_err(|_| "Connection store is locked")?;
                super::read(&self.store_path())?
                    .into_iter()
                    .find(|m| m.id == machine_id)
                    .ok_or("Machine is no longer connected")?
            };
            let tunnel_lease = if let Some(target) = &machine.ssh {
                match self.tunnels.endpoint(&machine.id, target) {
                    Ok(lease) => Some(lease),
                    Err(_) => {
                        let delay = Duration::from_millis(
                            RECONNECT_BACKOFF_MS[backoff_index.min(RECONNECT_BACKOFF_MS.len() - 1)],
                        );
                        backoff_index = (backoff_index + 1).min(RECONNECT_BACKOFF_MS.len() - 1);
                        if sleep_cancelable(delay, &cancel, &self.shutdown) {
                            return Ok(());
                        }
                        continue;
                    }
                }
            } else {
                None
            };
            let endpoint = tunnel_lease
                .as_ref()
                .map(|lease| lease.endpoint.as_str())
                .unwrap_or(&machine.endpoint);
            let started = Instant::now();
            match stream_once(
                endpoint,
                &machine.token,
                &cancel,
                &self.shutdown,
                &mut on_event,
            ) {
                StreamStop::Cancelled => return Ok(()),
                StreamStop::Unauthorized(error) => {
                    self.record_offline(machine_id);
                    return Err(error);
                }
                StreamStop::Fatal(error) => {
                    self.mark_events_unsupported(machine_id);
                    return Err(error);
                }
                StreamStop::Retry { connection_refused } => {
                    if let Some(lease) = &tunnel_lease {
                        if connection_refused
                            || !super::tunnel_answers(
                                endpoint,
                                &machine.token,
                                &machine.environment_id,
                            )
                        {
                            self.tunnels.invalidate(&machine.id, lease);
                        }
                    }
                    // If the stream stayed alive for at least 5 seconds before
                    // dropping, reset backoff to reconnect promptly.
                    if started.elapsed() >= Duration::from_secs(5) {
                        backoff_index = 0;
                    }
                    let delay = Duration::from_millis(
                        RECONNECT_BACKOFF_MS[backoff_index.min(RECONNECT_BACKOFF_MS.len() - 1)],
                    );
                    backoff_index = (backoff_index + 1).min(RECONNECT_BACKOFF_MS.len() - 1);
                    if sleep_cancelable(delay, &cancel, &self.shutdown) {
                        return Ok(());
                    }
                }
            }
        }
    }
}
