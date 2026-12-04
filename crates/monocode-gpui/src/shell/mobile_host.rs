//! A paired phone browses and drives this workspace. The core host pairs and
//! serves devices; the shell answers their requests from its own state, through
//! the same paths as the sidebar, composer and Changes panel.
use super::*;
use crate::{
    accounts::Tone,
    mobile::{catalog as mobile_catalog, project, transcript as turns},
    notifications::delivery,
    pickers,
};
use gpui::{EntityId, Task};
use monocode_core::{
    agent::{AccessMode, Settings, TurnInfo},
    mobile::{Event, Invite, MobileHost, Push, Request, Status, WatchStart, notify, watch},
    transcript::Row,
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

/// How often the workspace a phone polls is refreshed while access is on.
const PUBLISH_INTERVAL: Duration = Duration::from_secs(3);
/// At most this often while a reply streams: about 20 frames a second.
const PUSH_INTERVAL: Duration = Duration::from_millis(50);
/// Turns a conversation opens on when the phone does not say.
const DEFAULT_TAIL: usize = 3;
const MAX_PAGE: usize = 100;
const READ_TURNS: usize = 30;
/// Under the host's 25 second wait; the phone asks again with the same ID.
const GIT_ACTION_WAIT: Duration = Duration::from_secs(20);
const MAX_RECEIPTS: usize = 1000;
const MAX_GIT_JOBS: usize = 100;
const MAX_ATTACHMENTS: usize = 10;
const MAX_MESSAGE: usize = 100_000;

#[derive(Default)]
pub(super) struct Mobile {
    host: Option<MobileHost>,
    /// The visible pairing code, until it expires, is used or is closed.
    pub(super) invite: Option<Invite>,
    /// Commands by device-scoped ID, so a phone's retry never runs one twice.
    receipts: HashMap<String, Receipt>,
    receipt_order: VecDeque<String>,
    /// Git actions can outlast a request; the phone asks again until done.
    git_jobs: HashMap<String, GitJob>,
    git_order: VecDeque<String>,
    watches: HashMap<String, Watch>,
    push_scheduled: bool,
    publishing: bool,
    /// Persisted session IDs, which stay stable for paired phones.
    ids: HashMap<i64, String>,
    /// Sessions whose current turn a phone started: their approvals,
    /// questions and finish are sent to it.
    started: HashSet<i64>,
    /// Child-agent `(session_id, request_id)` pairs already pushed to phones so
    /// each blocked approval/question pushes once while pending.
    announced_agent_requests: HashSet<(i64, String)>,
    /// The last message of each Mono conversation not open here, by its
    /// session, with the update time it was read at: read again only once
    /// the conversation has changed.
    mono_previews: HashMap<i64, MonoPreview>,
}

#[derive(Clone)]
struct MonoPreview {
    updated_at: u64,
    text: Value,
}

struct CatalogEntry {
    id: i64,
    project: String,
    summary: Session,
    live: Option<mobile_catalog::LiveSession>,
    remote_mark: Option<(bool, bool)>,
}

struct AgentCatalogEntry {
    id: i64,
    project: String,
    summary: Session,
    live: Option<mobile_catalog::LiveSession>,
    remote_mark: Option<(bool, bool)>,
    lead_id: i64,
    name: String,
    lead_title: Option<String>,
}

struct CatalogOrchestration {
    enabled: bool,
    live: bool,
    driver: &'static str,
    is_chats: bool,
    tasks: Vec<CatalogOrchestrationTask>,
}

struct CatalogOrchestrationTask {
    session: Option<i64>,
    name: String,
    title: String,
    harness: String,
    model: Option<String>,
    branch: Option<String>,
    is_chats: bool,
    status: String,
    outcome: Option<String>,
    waiting: Option<&'static str>,
    updated_at: Option<u64>,
}

enum Receipt {
    Pending(String),
    Done(String, Result<Value, String>),
}
struct GitJob {
    signature: String,
    result: Arc<Mutex<Option<Result<Value, String>>>>,
}

#[derive(Clone, PartialEq)]
enum Target {
    Session(i64),
    Mono(String),
}

/// A conversation read from disk, reused until the session opens on desktop.
struct Saved {
    id: i64,
    settings: Settings,
    rows: Vec<Row>,
    harness: String,
    cwd: String,
    /// The store cursor for turns above `rows`: a long Mono loads only its
    /// newest page.
    history: Option<i64>,
    /// The Mono's name, so its saved turns are drawn as Mono turns, as they
    /// are once its chat opens, and keep their heights when it does.
    mono: Option<String>,
    /// The cards of the sessions the Mono started, as they stood on reading.
    launches: HashMap<i64, Value>,
    /// Remote host busy/waiting state for unopened remote sessions.
    remote_mark: Option<(bool, bool)>,
}

/// How an older page's turns are drawn, as the conversation's own are.
struct PageLook {
    mono: Option<String>,
    launches: HashMap<i64, Value>,
    cwd: String,
    harness: String,
    model: Option<String>,
}

/// A read's answer, or the store page it still needs.
enum Read {
    Done(Value),
    /// The turns before the loaded rows, from the page at this cursor.
    Page(i64),
}

struct Watch {
    target: Target,
    tail: usize,
    /// The first turn the watch carries; the window grows from here.
    from: Option<String>,
    incremental: bool,
    baseline: Option<watch::Baseline>,
    saved: Option<Arc<Saved>>,
    loading: bool,
    observed: Option<EntityId>,
    observed_agents: Vec<EntityId>,
    _observers: Vec<Subscription>,
}

/// What a session's turns are built from, live or saved.
struct Snapshot<'a> {
    usage_limit: Value,
    rows: &'a [Row],
    turns: &'a HashMap<usize, TurnInfo>,
    cwd: &'a str,
    harness: &'a str,
    model: Option<String>,
    busy: bool,
    waiting: Option<&'static str>,
    mono: Option<String>,
    pending: Vec<turns::Pending>,
    /// A Mono's launched sessions, as the phone's cards show them.
    launches: &'a HashMap<i64, Value>,
    /// The question the agent waits on, as the phone's card shows it; null
    /// for none, as always for a saved conversation.
    question: Value,
    /// The store cursor for turns above `rows`, which the phone pages in
    /// through `conversation.older`.
    history: Option<i64>,
}
impl Snapshot<'_> {
    fn source(&self) -> turns::Source<'_> {
        turns::Source {
            rows: self.rows,
            turns: self.turns,
            cwd: self.cwd,
            harness: self.harness,
            model_name: self.model.as_deref().map(|model| {
                pickers::cached_model_name(Kind::from_id(self.harness), Some(model)).to_string()
            }),
            busy: self.busy,
            waiting: self.waiting,
            mono: self.mono.as_deref(),
            pending: &self.pending,
            launches: self.launches,
        }
    }
}

/// `encodeURIComponent`, as paired phones already know projects by it.
/// A visual document's component tree, as its first render draws it.
fn visual_tree(body: &str) -> Result<Value, String> {
    use monocode_core::visual::{VisualDocument, VisualRuntime};
    let visual: VisualDocument = serde_json::from_str(body).map_err(|e| e.to_string())?;
    visual.validate()?;
    let tree = VisualRuntime::new(&visual.source)?.render()?;
    serde_json::to_value(tree).map_err(|e| e.to_string())
}

const CHATS_PROJECT: &str = "~";

fn is_chats_project(path: &str) -> bool {
    path == CHATS_PROJECT
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME", "USERPROFILE"];
    for key in keys {
        if let Some(home) = std::env::var_os(key)
            && !home.is_empty()
        {
            return Some(PathBuf::from(home));
        }
    }
    if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH"))
        && !drive.is_empty()
        && !path.is_empty()
    {
        return Some(PathBuf::from(format!("{drive}{path}")));
    }
    #[cfg(unix)]
    {
        let uid = unsafe { libc::getuid() };
        let mut buf = vec![0u8; 4096];
        let mut pwd = unsafe { std::mem::zeroed::<libc::passwd>() };
        let mut result = std::ptr::null_mut::<libc::passwd>();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
                &mut result,
            )
        };
        if rc == 0 && !result.is_null() && !pwd.pw_dir.is_null() {
            let home = unsafe { std::ffi::CStr::from_ptr(pwd.pw_dir) }
                .to_string_lossy()
                .into_owned();
            if !home.is_empty() {
                return Some(PathBuf::from(home));
            }
        }
    }
    None
}

fn expand_home_with(path: &Path, home: Option<&Path>) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path.to_path_buf();
    };
    if text == "~" {
        return home
            .map(Path::to_path_buf)
            .unwrap_or_else(|| path.to_path_buf());
    }
    let rest = text
        .strip_prefix("~/")
        .or_else(|| cfg!(windows).then(|| text.strip_prefix("~\\")).flatten());
    if let Some(rest) = rest
        && let Some(home) = home
    {
        return home.join(rest);
    }
    path.to_path_buf()
}

fn expand_home(path: &Path) -> PathBuf {
    expand_home_with(path, home_dir().as_deref())
}

fn validate_mobile_start_workspace(cwd: &str, params: &Value) -> Result<(), String> {
    if is_chats_project(cwd)
        && (params["workspaceMode"] == "worktree"
            || params.get("worktreePath").is_some_and(|v| !v.is_null()))
    {
        return Err("Chats do not support git worktrees".into());
    }
    Ok(())
}

fn run_mobile_project_request(method: &str, cwd: &str, params: &Value) -> Result<Value, String> {
    run_mobile_project_request_with_home(method, cwd, params, home_dir().as_deref())
}

fn run_mobile_project_request_with_home(
    method: &str,
    cwd: &str,
    params: &Value,
    home: Option<&Path>,
) -> Result<Value, String> {
    let worktree = params["worktreePath"].as_str();
    let path = string(params, "path").unwrap_or_default();
    if is_chats_project(cwd) {
        return match method {
            "project.worktrees" => Ok(json!({ "worktrees": [] })),
            "project.changes" => Ok(json!({ "branch": "", "files": [] })),
            "project.git" => Err("Chats do not have a git repository".into()),
            "project.files" | "project.file" | "project.search" => {
                if worktree.is_some() {
                    return Err("Chats do not support git worktrees".into());
                }
                let Some(home) = home else {
                    return Err("Home directory is unavailable".into());
                };
                let root = expand_home_with(Path::new(cwd), Some(home));
                match method {
                    "project.files" => project::files(&root, &path),
                    "project.file" => project::file(&root, &path),
                    "project.search" => {
                        project::search(&root, params["query"].as_str().unwrap_or_default())
                    }
                    _ => unreachable!(),
                }
            }
            _ => Err("Unsupported mobile operation".into()),
        };
    }
    let cwd = PathBuf::from(cwd);
    match method {
        "project.worktrees" => project::worktrees(&cwd),
        "project.changes" => project::changes(&project::resolve_root(&cwd, worktree)?, worktree),
        "project.files" => project::files(&project::resolve_root(&cwd, worktree)?, &path),
        "project.file" => project::file(&project::resolve_root(&cwd, worktree)?, &path),
        "project.search" => project::search(
            &project::resolve_root(&cwd, worktree)?,
            params["query"].as_str().unwrap_or_default(),
        ),
        "project.git" => project::git(&project::resolve_root(&cwd, worktree)?),
        _ => Err("Unsupported mobile operation".into()),
    }
}

fn project_id(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
fn hex(color: u32) -> String {
    format!("#{:06x}", color & 0xff_ffff)
}
fn string(params: &Value, key: &str) -> Option<String> {
    params[key].as_str().map(str::to_owned)
}

impl Shell {
    pub(super) fn init_mobile_host(&mut self, cx: &mut Context<Self>) {
        // GPUI's deterministic executor cannot be woken by the link's threads.
        if cx.is_test() {
            return;
        }
        let Some(path) = locked(&self.store)
            .ok()
            .and_then(|store| store.data_dir().map(|dir| dir.join("mobile-access.json")))
        else {
            return;
        };
        let (host, events) = match MobileHost::open(path) {
            Ok(opened) => opened,
            Err(error) => {
                self.error = Some(format!("Mobile access: {error}"));
                return;
            }
        };
        self.mobile.host = Some(host);
        // Close the link and release the router mapping with the app.
        cx.on_app_quit(|this, _| {
            this.shutdown_mobile_host();
            async {}
        })
        .detach();
        cx.spawn(async move |this, cx| {
            while let Ok(event) = events.recv().await {
                if this
                    .update_in(cx, |this, window, cx| {
                        this.handle_mobile_event(event, window, cx)
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        cx.spawn(async move |this, cx| {
            loop {
                if this
                    .update(cx, |this, cx| this.publish_mobile_catalog(cx))
                    .is_err()
                {
                    break;
                }
                cx.background_executor().timer(PUBLISH_INTERVAL).await;
            }
        })
        .detach();
    }

    pub(super) fn shutdown_mobile_host(&mut self) {
        if let Some(host) = &self.mobile.host {
            host.shutdown();
        }
    }

    pub(super) fn mobile_status(&self) -> Option<Status> {
        self.mobile.host.as_ref().map(MobileHost::status)
    }

    pub(super) fn mobile_configure(
        &mut self,
        enabled: bool,
        open_router: bool,
        remote_address: String,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.mobile.host.clone() else {
            return;
        };
        if !enabled {
            self.mobile.invite = None;
            self.mobile.watches.clear();
        }
        // Binding the port and reading the keyring can block.
        let work = cx
            .background_executor()
            .spawn(async move { host.configure(enabled, open_router, &remote_address) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                if let Err(error) = result {
                    this.error = Some(format!("Mobile access: {error}"));
                }
                this.publish_mobile_catalog(cx);
                this.sync_settings(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn mobile_invite(&mut self, cx: &mut Context<Self>) {
        let Some(host) = self.mobile.host.clone() else {
            return;
        };
        let work = cx.background_executor().spawn(async move { host.invite() });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(invite) => this.mobile.invite = Some(invite),
                    Err(error) => this.error = Some(format!("Mobile access: {error}")),
                }
                this.sync_settings(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn mobile_cancel_invite(&mut self, cx: &mut Context<Self>) {
        if let Some(host) = &self.mobile.host {
            host.cancel_invite();
        }
        self.mobile.invite = None;
        self.sync_settings(cx);
    }

    pub(super) fn mobile_revoke(&mut self, device_id: &str, cx: &mut Context<Self>) {
        if let Some(host) = &self.mobile.host
            && let Err(error) = host.revoke(device_id)
        {
            self.error = Some(format!("Mobile access: {error}"));
        }
        self.sync_settings(cx);
    }

    fn handle_mobile_event(&mut self, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Event::Request(request) => self.handle_mobile_request(request, window, cx),
            Event::Watch(start) => self.start_mobile_watch(start, cx),
            Event::WatchStop(id) => {
                self.mobile.watches.remove(&id);
            }
        }
    }

    // MARK: catalog

    /// Projects on the rail and those Monos work in, plus Desktop's projectless
    /// Chats space (`"~"`).
    fn mobile_projects(&self, cx: &App) -> Vec<String> {
        let mut paths: Vec<String> = Vec::new();
        let monos = self
            .monos
            .as_ref()
            .map(|m| {
                m.read(cx)
                    .roster
                    .monos
                    .iter()
                    .flat_map(|mono| mono.projects.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for path in self.workspace.projects.iter().cloned().chain(monos) {
            if !path.is_empty()
                && !is_chats_project(&path)
                && !paths.iter().any(|p| {
                    monocode_core::files::path_key(p) == monocode_core::files::path_key(&path)
                })
            {
                paths.push(path);
            }
        }
        paths.push(CHATS_PROJECT.to_owned());
        paths
    }

    fn mobile_project_path(&self, id: &str, cx: &App) -> Result<String, String> {
        self.mobile_projects(cx)
            .into_iter()
            .find(|path| project_id(path) == id)
            .ok_or_else(|| "Project is no longer available".into())
    }

    fn resolve_mobile_git_project(&self, id: &str, cx: &App) -> Result<String, String> {
        let cwd = self.mobile_project_path(id, cx)?;
        if is_chats_project(&cwd) {
            return Err("Chats do not have a git repository".into());
        }
        Ok(cwd)
    }

    fn resolve_mono_add_project(&self, id: &str, cx: &App) -> Result<String, String> {
        let path = self.mobile_project_path(id, cx)?;
        if is_chats_project(&path) {
            return Err("Chats cannot be added as a Mono project".into());
        }
        Ok(path)
    }

    fn mobile_project_entry(&self, path: &str, cx: &App) -> Value {
        let appearance = self.appearance(path);
        let (kind, model, access) = self.mobile_defaults(path, cx);
        let chats = is_chats_project(path);
        let mut project = json!({
            "id": project_id(path),
            "path": path,
            "name": if chats { "Chats".to_owned() } else { appearance.label(path) },
            "machine": "Desktop",
            "branch": "",
            "color": hex(appearance.color(path)),
            "additions": 0,
            "deletions": 0,
            "defaultHarness": kind.id(),
            "defaultModelName": pickers::cached_model_name(kind, model.as_deref()).to_string(),
            "defaultRuntimeMode": access.id(),
        });
        if chats {
            project["homePath"] = json!(expand_home(Path::new(path)).to_string_lossy().into_owned());
            project["isChats"] = json!(true);
        }
        if let Some(model) = model {
            project["defaultModel"] = json!(mobile_catalog::model_id(kind, Some(&model)));
        }
        if let Some(mascot) = appearance.mascot {
            project["mascot"] = json!(mascot);
        }
        project
    }

    /// What a new session in `cwd` starts with, as a new desktop tab would.
    fn mobile_defaults(&self, cwd: &str, cx: &App) -> (Kind, Option<String>, AccessMode) {
        let choice = self.new_chat_choice(cwd);
        let model = choice
            .model
            .and_then(|model| monocode_core::store::native_model(&model, choice.kind.id()));
        (choice.kind, model, crate::conversation::default_access(cx))
    }

    fn live_mobile_session(&self, id: i64, cx: &App) -> Option<mobile_catalog::LiveSession> {
        self.sessions.get(&id).map(|view| {
            let view = view.read(cx);
            let chats = is_chats_project(&view.summary.cwd);
            mobile_catalog::LiveSession {
                loaded: view.history_loaded(),
                metadata: monocode_core::store::MobileSessionMetadata {
                    model: view.mobile_model().map(str::to_owned),
                    branch: (!chats)
                        .then(|| view.branch_name().map(str::to_owned))
                        .flatten(),
                    worktree_cwd: (!chats)
                        .then(|| view.settings.worktree_cwd.clone())
                        .flatten(),
                    worktree_removed: !chats && view.settings.worktree_removed,
                    access: view.settings.access,
                },
                busy: view.busy,
                waiting: match view.mobile_waiting(cx) {
                    Some(crate::conversation::MobileWaiting::Approval) => Some("approval"),
                    Some(crate::conversation::MobileWaiting::Question) => Some("question"),
                    None => None,
                },
            }
        })
    }

    /// Lead, name, and display title for any child agent (open or closed).
    fn agent_parent_info(&self, session: i64) -> Option<(i64, String, Option<String>)> {
        let open = self
            .orchestration_summaries
            .iter()
            .find_map(|(&lead, summary)| {
                summary
                    .tasks
                    .iter()
                    .find(|t| t.session == Some(session) && t.open())
                    .map(|t| (lead, t.name.clone()))
            });
        let (lead, name) = open.or_else(|| {
            self.orchestration_summaries
                .iter()
                .find_map(|(&lead, summary)| {
                    summary
                        .tasks
                        .iter()
                        .rev()
                        .find(|t| t.session == Some(session))
                        .map(|t| (lead, t.name.clone()))
                })
        })?;
        let lead_title = self
            .session_summaries
            .get(&lead)
            .map(|s| monocode_core::session_title::display_title(&s.title, &s.provider).to_owned())
            .filter(|t| !t.is_empty());
        Some((lead, name, lead_title))
    }

    fn capture_orchestration(
        &self,
        lead: i64,
        saved_settings: Option<&Settings>,
        cx: &App,
    ) -> Option<CatalogOrchestration> {
        let summary = self.orchestration_summaries.get(&lead);
        let explicit_enabled = self
            .sessions
            .get(&lead)
            .map(|v| v.read(cx).settings.orchestrator_enabled)
            .or_else(|| saved_settings.map(|s| s.orchestrator_enabled));
        if summary.is_none() && explicit_enabled != Some(true) {
            return None;
        }
        let enabled = explicit_enabled.unwrap_or_else(|| summary.is_some());
        let lead_is_chats = self
            .sessions
            .get(&lead)
            .map(|v| is_chats_project(&v.read(cx).summary.cwd))
            .or_else(|| {
                self.session_summaries
                    .get(&lead)
                    .map(|s| is_chats_project(&s.cwd))
            })
            .unwrap_or(false);
        let driver = if self.is_host_orchestrated_lead(lead, cx) {
            if self.sessions.get(&lead).is_some_and(|v| {
                let v = v.read(cx);
                !v.remote_state.online && v.remote_state.detached
            }) {
                "offline"
            } else {
                "host"
            }
        } else {
            "desktop"
        };
        let mut tasks = Vec::new();
        if let Some(summary) = summary {
            for task in &summary.tasks {
                let agent_summary = task.session.and_then(|sid| self.session_summaries.get(&sid));
                let agent_view = task.session.and_then(|sid| self.sessions.get(&sid));
                let live_waiting = agent_view.and_then(|v| match v.read(cx).mobile_waiting(cx) {
                    Some(crate::conversation::MobileWaiting::Approval) => Some("approval"),
                    Some(crate::conversation::MobileWaiting::Question) => Some("question"),
                    None => None,
                });
                let remote_mark = task
                    .session
                    .and_then(|sid| self.remote_marks.get(&sid).copied());
                let mut status = if !summary.live
                    && matches!(task.status.as_str(), "running" | "queued")
                {
                    "stopped".to_owned()
                } else {
                    task.status.clone()
                };
                if task.open() {
                    if live_waiting.is_some() {
                        status = "blocked".into();
                    } else if let Some(v) = agent_view {
                        if v.read(cx).busy {
                            status = "running".into();
                        }
                    } else if let Some((running, waiting)) = remote_mark {
                        if waiting {
                            status = "blocked".into();
                        } else if running {
                            status = "running".into();
                        }
                    }
                }
                let waiting = if !task.open() {
                    None
                } else {
                    live_waiting.or_else(|| {
                        (status == "blocked" || remote_mark.is_some_and(|(_, w)| w))
                            .then_some("approval")
                    })
                };
                let harness = if !task.provider.is_empty() {
                    task.provider.clone()
                } else {
                    agent_summary
                        .map(|s| s.provider.clone())
                        .unwrap_or_else(|| "codex".into())
                };
                let title = if !task.title.is_empty() {
                    task.title.clone()
                } else if let Some(s) = agent_summary {
                    monocode_core::session_title::display_title(&s.title, &s.provider).to_owned()
                } else {
                    task.name.clone()
                };
                let model = agent_view
                    .and_then(|v| v.read(cx).mobile_model().map(str::to_owned))
                    .or_else(|| task.model.clone());
                let task_is_chats = lead_is_chats
                    || agent_view.is_some_and(|v| is_chats_project(&v.read(cx).summary.cwd))
                    || agent_summary.is_some_and(|s| is_chats_project(&s.cwd));
                let branch = (!task_is_chats)
                    .then(|| agent_view.and_then(|v| v.read(cx).branch_name().map(str::to_owned)))
                    .flatten();
                let updated_at = agent_summary.map(|s| s.updated_at);
                tasks.push(CatalogOrchestrationTask {
                    session: task.session,
                    name: task.name.clone(),
                    title,
                    harness,
                    model,
                    branch,
                    is_chats: task_is_chats,
                    status,
                    outcome: task.outcome.clone(),
                    waiting,
                    updated_at,
                });
            }
        }
        Some(CatalogOrchestration {
            enabled,
            live: summary.is_some_and(|s| s.live),
            driver,
            is_chats: lead_is_chats,
            tasks,
        })
    }

    fn mobile_catalog_sessions(&self, paths: &[String], cx: &App) -> Vec<CatalogEntry> {
        self.order
            .iter()
            .filter(|id| !self.sidebar_hidden_sessions.contains(id))
            .filter_map(|&id| {
                let metadata = self.session_metadata(id, cx);
                let summary = metadata.summary;
                if summary.archived
                    || !summary.has_messages
                    || self.orchestration_worker(id)
                    || self.agent_parent_info(id).is_some()
                    || self
                        .monos
                        .as_ref()
                        .is_some_and(|m| m.read(cx).hidden_session(id))
                {
                    return None;
                }
                let key = monocode_core::files::path_key(&summary.cwd);
                let project = paths
                    .iter()
                    .find(|path| monocode_core::files::path_key(path) == key)?;
                let live = self.live_mobile_session(id, cx);
                let remote_mark = summary
                    .cwd
                    .starts_with("remote://")
                    .then(|| self.remote_marks.get(&id).copied())
                    .flatten();
                Some(CatalogEntry {
                    id,
                    project: project_id(project),
                    summary: summary.clone(),
                    live,
                    remote_mark,
                })
            })
            .collect()
    }

    /// Child agent sessions kept out of top-level `sessions` and published in
    /// `agentSessions` so old apps stay uncluttered while updated mobile apps
    /// get full agent metadata, search, and navigation.
    fn mobile_agent_catalog_sessions(&self, paths: &[String], cx: &App) -> Vec<AgentCatalogEntry> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for (&lead_id, roster) in &self.orchestration_summaries {
            let lead_title = self
                .session_summaries
                .get(&lead_id)
                .map(|s| {
                    monocode_core::session_title::display_title(&s.title, &s.provider).to_owned()
                })
                .filter(|t| !t.is_empty());
            for task in &roster.tasks {
                let Some(id) = task.session else {
                    continue;
                };
                if !seen.insert(id) || self.sidebar_hidden_sessions.contains(&id) {
                    continue;
                }
                let Some(base_summary) = self.session_summaries.get(&id) else {
                    continue;
                };
                if self
                    .monos
                    .as_ref()
                    .is_some_and(|m| m.read(cx).hidden_session(id))
                {
                    continue;
                }
                let summary = self.session_metadata(id, cx).summary;
                if !task.open() && !summary.has_messages && !base_summary.has_messages {
                    continue;
                }
                let key = monocode_core::files::path_key(&summary.cwd);
                let lead_key = self
                    .session_summaries
                    .get(&lead_id)
                    .map(|s| monocode_core::files::path_key(&s.cwd));
                let Some(project) = paths
                    .iter()
                    .find(|path| {
                        let pkey = monocode_core::files::path_key(path);
                        pkey == key || lead_key.as_deref() == Some(pkey.as_str())
                    })
                else {
                    continue;
                };
                let live = self.live_mobile_session(id, cx);
                let remote_mark = summary
                    .cwd
                    .starts_with("remote://")
                    .then(|| self.remote_marks.get(&id).copied())
                    .flatten();
                out.push(AgentCatalogEntry {
                    id,
                    project: project_id(project),
                    summary: summary.clone(),
                    live,
                    remote_mark,
                    lead_id,
                    name: task.name.clone(),
                    lead_title: lead_title.clone(),
                });
            }
        }
        out
    }

    fn publish_mobile_catalog(&mut self, cx: &mut Context<Self>) {
        let Some(host) = self.mobile.host.clone() else {
            return;
        };
        if self.mobile.publishing || !host.enabled() {
            return;
        }
        let paths = self.mobile_projects(cx);
        let projects: Vec<Value> = paths
            .iter()
            .map(|path| self.mobile_project_entry(path, cx))
            .collect();
        let entries = self.mobile_catalog_sessions(&paths, cx);
        let agent_entries = self.mobile_agent_catalog_sessions(&paths, cx);
        let orchestrations: HashMap<i64, CatalogOrchestration> = entries
            .iter()
            .filter_map(|entry| {
                self.capture_orchestration(entry.id, None, cx)
                    .map(|info| (entry.id, info))
            })
            .collect();
        let monos: Vec<(monocode_core::mono::Mono, Option<Value>)> = self
            .monos
            .as_ref()
            .map(|m| {
                let manager = m.read(cx);
                manager
                    .roster
                    .monos
                    .iter()
                    .map(|mono| {
                        let live = manager.open_chat(&mono.id).map(|chat| {
                            let chat = chat.read(cx);
                            let rows = chat.transcript.read(cx).source_rows();
                            let last = turns::messages(rows).pop();
                            json!({
                                "status": chat.mono_status(),
                                "busy": chat.busy,
                                "harness": chat.summary.provider,
                                "model": mobile_catalog::model_id(Kind::from_id(&chat.summary.provider), chat.mobile_model()),
                                "lastMessage": last.map(|m| m["text"].clone()).unwrap_or(json!("")),
                                "lastActiveAt": chat.summary.updated_at,
                            })
                        });
                        (mono.clone(), live)
                    })
                    .collect()
            })
            .unwrap_or_default();
        // A Mono's conversation not open here still shows its last message
        // on the phone, read from its saved history.
        let saved_monos: Vec<(i64, Option<u64>)> = monos
            .iter()
            .filter(|(_, live)| live.is_none())
            .filter_map(|(mono, _)| mono.session_id)
            .map(|id| (id, self.session_summaries.get(&id).map(|s| s.updated_at)))
            .collect();
        let mut previews = self.mobile.mono_previews.clone();
        let store = self.store.clone();
        let mut ids = self.mobile.ids.clone();
        self.mobile.publishing = true;
        let work = cx.background_executor().spawn(async move {
            let saved = {
                let store = locked(&store)?;
                let all_ids = entries
                    .iter()
                    .map(|entry| entry.id)
                    .chain(agent_entries.iter().flat_map(|agent| [agent.id, agent.lead_id]))
                    .chain(
                        orchestrations
                            .values()
                            .flat_map(|orch| orch.tasks.iter().filter_map(|task| task.session)),
                    )
                    .chain(monos.iter().filter_map(|(mono, _)| mono.session_id));
                for id in all_ids {
                    if let std::collections::hash_map::Entry::Vacant(entry) = ids.entry(id)
                        && let Ok(value) = store.persisted_session_id(id)
                    {
                        entry.insert(value);
                    }
                }
                for (id, updated_at) in &saved_monos {
                    let fresh = previews
                        .get(id)
                        .is_some_and(|p| updated_at.is_some_and(|at| at == p.updated_at));
                    if fresh {
                        continue;
                    }
                    let Ok(history) = store.load(*id) else {
                        continue;
                    };
                    let text = turns::messages(&history.rows)
                        .pop()
                        .map(|m| m["text"].clone())
                        .unwrap_or(json!(""));
                    previews.insert(*id, MonoPreview { updated_at: updated_at.unwrap_or(0), text });
                }
                previews.retain(|id, _| saved_monos.iter().any(|(saved, _)| saved == id));
                store.mobile_session_metadata()?
            };
            let catalog = assemble_mobile_catalog(
                projects,
                entries,
                agent_entries,
                &orchestrations,
                &ids,
                &saved,
                monos,
                &previews,
            );
            Ok::<_, String>((catalog, ids, previews))
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, _| {
                this.mobile.publishing = false;
                if let Ok((catalog, ids, previews)) = result {
                    this.mobile.ids = ids;
                    this.mobile.mono_previews = previews;
                    let _ = host.publish(catalog);
                }
            });
        })
        .detach();
    }

    // MARK: requests

    fn mobile_target(&self, id: &str, cx: &App) -> Result<Target, String> {
        if let Some(mono) = id.strip_prefix("mono:") {
            return self
                .monos
                .as_ref()
                .is_some_and(|m| m.read(cx).roster.get(mono).is_some())
                .then(|| Target::Mono(mono.to_owned()))
                .ok_or_else(|| "Mono is no longer available".into());
        }
        let session = self
            .mobile
            .ids
            .iter()
            .find(|(_, persisted)| *persisted == id)
            .map(|(id, _)| *id)
            .or_else(|| locked(&self.store).ok()?.resolve_existing_session_id(id))
            .filter(|id| self.session_summaries.contains_key(id))
            .ok_or("Session is no longer available")?;
        Ok(Target::Session(session))
    }

    /// The sessions a Mono started, as the cards in its chat show them on the
    /// phone: the phone's IDs for each and the project it runs in, its title
    /// and how it stands. None for a session's own conversation.
    fn mobile_launches(&self, target: &Target, cx: &App) -> HashMap<i64, Value> {
        let Target::Mono(mono) = target else {
            return HashMap::new();
        };
        let Some(mono) = self
            .monos
            .as_ref()
            .and_then(|m| m.read(cx).roster.get(mono).cloned())
        else {
            return HashMap::new();
        };
        let projects = self.mobile_projects(cx);
        crate::monos::cards::launch_views(&mono, self, cx)
            .into_iter()
            .map(|(id, view)| {
                // A worktree's session belongs to the project it was made from.
                let cwd = view.cwd.as_str();
                let project = projects
                    .iter()
                    .find(|path| {
                        monocode_core::files::path_key(path) == monocode_core::files::path_key(cwd)
                    })
                    .or_else(|| {
                        mono.projects.iter().find(|path| {
                            projects.contains(path) && cwd.starts_with(path.as_str())
                        })
                    });
                let name = match project {
                    Some(path) => self.appearance(path).label(path),
                    None => std::path::Path::new(cwd)
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                };
                let phone_id = self.mobile.ids.get(&id).cloned().unwrap_or_else(|| {
                    locked(&self.store)
                        .ok()
                        .and_then(|store| store.persisted_session_id(id).ok())
                        .unwrap_or_else(|| id.to_string())
                });
                let card = json!({
                    "id": phone_id,
                    "projectId": project_id(project.map_or(cwd, String::as_str)),
                    "project": name,
                    "title": monocode_core::session_title::display_title(&view.title, &view.harness),
                    "harness": view.harness,
                    // One the desktop can't find any more reads as done.
                    "state": if view.state == "unavailable" { "done" } else { view.state },
                });
                (id, card)
            })
            .collect()
    }

    fn mobile_session_id(&mut self, id: i64) -> String {
        if let Some(value) = self.mobile.ids.get(&id) {
            return value.clone();
        }
        let value = locked(&self.store)
            .ok()
            .and_then(|store| store.persisted_session_id(id).ok())
            .unwrap_or_else(|| id.to_string());
        self.mobile.ids.insert(id, value.clone());
        value
    }

    fn handle_mobile_request(
        &mut self,
        request: Request,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let method = request.method.clone();
        match method.as_str() {
            "conversation.read" | "conversation.older" => self.mobile_read(request, cx),
            "models.list" => self.mobile_models(request, cx),
            "accounts.usage" => self.mobile_usage(request, cx),
            "mono.document" => self.mobile_document(request, cx),
            "mono.profile" | "mono.update" | "mono.reset" | "mono.delete" | "mono.create" => {
                self.mobile_mono(request, cx)
            }
            "mono.file" | "mono.saveFile" => self.mobile_mono_file(request, cx),
            "project.fileHighlight" => {
                let job = string(&request.params, "job").unwrap_or_default();
                let from = request.params["from"].as_u64().unwrap_or(0) as usize;
                request.reply(Ok(project::file_highlight(&job, from)));
            }
            "project.gitAction" => self.mobile_git_action(request, cx),
            method if method.starts_with("project.") => self.mobile_project(request, cx),
            _ => self.mobile_command(request, window, cx),
        }
    }

    /// Project reads run on the background executor against a checked root.
    fn mobile_project(&mut self, request: Request, cx: &mut Context<Self>) {
        let params = request.params.clone();
        let cwd =
            match self.mobile_project_path(&string(&params, "projectId").unwrap_or_default(), cx) {
                Ok(cwd) => cwd,
                Err(error) => return request.reply(Err(error)),
            };
        let method = request.method.clone();
        let work = cx
            .background_executor()
            .spawn(async move { run_mobile_project_request(&method, &cwd, &params) });
        cx.spawn(async move |_, _| request.reply(work.await))
            .detach();
    }

    /// Staging, committing, pushing and pull requests, as the Changes panel
    /// runs them. A slow action keeps running; the phone asks again with the
    /// same command ID until it is done, and asking again never reruns it.
    fn mobile_git_action(&mut self, request: Request, cx: &mut Context<Self>) {
        let signature = request.params.to_string();
        let result = match self.mobile.git_jobs.get(&request.command_id) {
            Some(job) if job.signature != signature => {
                return request.reply(Err(
                    "Command ID was already used with different input".into()
                ));
            }
            Some(job) => job.result.clone(),
            None => {
                let cwd = match self.resolve_mobile_git_project(
                    &string(&request.params, "projectId").unwrap_or_default(),
                    cx,
                ) {
                    Ok(cwd) => cwd,
                    Err(error) => return request.reply(Err(error)),
                };
                let result = Arc::new(Mutex::new(None));
                let slot = result.clone();
                let params = request.params.clone();
                let chosen = cx
                    .try_global::<crate::settings::Preferences>()
                    .and_then(|p| p.background_text_model());
                cx.background_executor()
                    .spawn(async move {
                        let cwd = PathBuf::from(cwd);
                        let outcome = project::resolve_root(&cwd, params["worktreePath"].as_str())
                            .and_then(|root| project::git_action(&root, &params, chosen));
                        if let Ok(mut slot) = slot.lock() {
                            *slot = Some(outcome);
                        }
                    })
                    .detach();
                if self.mobile.git_jobs.len() >= MAX_GIT_JOBS
                    && let Some(oldest) = self.mobile.git_order.pop_front()
                {
                    self.mobile.git_jobs.remove(&oldest);
                }
                self.mobile.git_order.push_back(request.command_id.clone());
                self.mobile.git_jobs.insert(
                    request.command_id.clone(),
                    GitJob {
                        signature,
                        result: result.clone(),
                    },
                );
                result
            }
        };
        cx.spawn(async move |this, cx| {
            let started = std::time::Instant::now();
            loop {
                let done = result.lock().ok().and_then(|slot| slot.clone());
                if let Some(done) = done {
                    // The Changes panel and badges read the new state too.
                    let _ = this.update(cx, |this, cx| this.sync_git(cx));
                    return request.reply(done);
                }
                if started.elapsed() >= GIT_ACTION_WAIT {
                    return request.reply(Ok(json!({"pending": true})));
                }
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
            }
        })
        .detach();
    }

    fn mobile_orchestration_info(
        &mut self,
        lead: i64,
        saved_settings: Option<&Settings>,
        cx: &App,
    ) -> Value {
        let Some(info) = self.capture_orchestration(lead, saved_settings, cx) else {
            return Value::Null;
        };
        let mut ids = HashMap::new();
        for task in &info.tasks {
            if let Some(sid) = task.session {
                ids.insert(sid, self.mobile_session_id(sid));
            }
        }
        build_orchestration_json(&info, &ids, None, info.is_chats)
    }

    fn mobile_agent_parent_ref(&mut self, session: i64) -> Value {
        let Some((lead_id, name, lead_title)) = self.agent_parent_info(session) else {
            return Value::Null;
        };
        let mut parent = json!({
            "sessionId": self.mobile_session_id(lead_id),
            "name": name,
        });
        if let Some(title) = lead_title {
            parent["title"] = json!(title);
        }
        parent
    }

    /// Pending approvals and questions of all open child agents of `lead`.
    /// Strictly kept out of the lead's own top-level `approval` / `question`.
    fn mobile_agent_requests(&mut self, lead: i64, cx: &App) -> Value {
        let tasks: Vec<(i64, String, String, String)> = self
            .orchestration_summaries
            .get(&lead)
            .into_iter()
            .flat_map(|summary| summary.tasks.iter())
            .filter(|task| task.open())
            .filter_map(|task| {
                let agent_id = task.session?;
                let summary = self.session_summaries.get(&agent_id);
                let title = if !task.title.is_empty() {
                    task.title.clone()
                } else if let Some(summary) = summary {
                    monocode_core::session_title::display_title(&summary.title, &summary.provider)
                        .to_owned()
                } else {
                    task.name.clone()
                };
                // As the roster names it, so the phone draws the right logo
                // for an agent it only knows from its request.
                let harness = if !task.provider.is_empty() {
                    task.provider.clone()
                } else {
                    summary.map(|s| s.provider.clone()).unwrap_or_default()
                };
                Some((agent_id, task.name.clone(), title, harness))
            })
            .collect();
        let mut requests = Vec::new();
        for (agent_id, name, title, harness) in tasks {
            let Some(view) = self.sessions.get(&agent_id).cloned() else {
                continue;
            };
            let chat = view.read(cx);
            let approvals = chat.mobile_all_approvals();
            let questions = chat.mobile_all_questions(cx);
            if approvals.is_empty() && questions.is_empty() {
                continue;
            }
            let wire_id = self.mobile_session_id(agent_id);
            let harness = (!harness.is_empty()).then_some(harness);
            for approval in approvals {
                let mut request = json!({
                    "sessionId": wire_id,
                    "name": name,
                    "title": title,
                    "kind": "approval",
                    "approval": approval,
                });
                if let Some(harness) = &harness {
                    request["harness"] = json!(harness);
                }
                requests.push(request);
            }
            for question in questions {
                let mut request = json!({
                    "sessionId": wire_id,
                    "name": name,
                    "title": title,
                    "kind": "question",
                    "question": question,
                });
                if let Some(harness) = &harness {
                    request["harness"] = json!(harness);
                }
                requests.push(request);
            }
        }
        Value::Array(requests)
    }

    fn mobile_conversation_meta(
        &mut self,
        target: &Target,
        saved: Option<&Saved>,
        cx: &App,
    ) -> watch::WatchMeta {
        match target {
            Target::Mono(mono) => {
                let chat = self.monos.as_ref().and_then(|m| m.read(cx).open_chat(mono));
                let (approval, can_steer) = match chat {
                    Some(view) => {
                        let v = view.read(cx);
                        (v.mobile_approval(), v.mobile_can_steer())
                    }
                    None => (Value::Null, false),
                };
                watch::WatchMeta {
                    approval,
                    orchestration: Value::Null,
                    agent_of: Value::Null,
                    agent_requests: json!([]),
                    can_steer,
                    mode: "default".into(),
                }
            }
            Target::Session(id) => {
                let id = *id;
                let (approval, can_steer, mode) = match self.sessions.get(&id) {
                    Some(view) => {
                        let v = view.read(cx);
                        (
                            v.mobile_approval(),
                            v.mobile_can_steer(),
                            v.mobile_mode().to_owned(),
                        )
                    }
                    None => (
                        Value::Null,
                        false,
                        saved
                            .map(|s| crate::conversation::mobile_mode_for(&s.settings))
                            .unwrap_or("default")
                            .to_owned(),
                    ),
                };
                let orchestration =
                    self.mobile_orchestration_info(id, saved.map(|s| &s.settings), cx);
                let agent_of = self.mobile_agent_parent_ref(id);
                let agent_requests = self.mobile_agent_requests(id, cx);
                watch::WatchMeta {
                    approval,
                    orchestration,
                    agent_of,
                    agent_requests,
                    can_steer,
                    mode,
                }
            }
        }
    }

    /// A conversation as the phone shows it: its latest turns, or a page of
    /// older ones before a turn it already has.
    fn mobile_read(&mut self, request: Request, cx: &mut Context<Self>) {
        let conversation = string(&request.params, "conversationId").unwrap_or_default();
        let target = match self.mobile_target(&conversation, cx) {
            Ok(target) => target,
            Err(error) => return request.reply(Err(error)),
        };
        let older = request.method == "conversation.older";
        let before = string(&request.params, "before").unwrap_or_default();
        let limit = (request.params["limit"]
            .as_u64()
            .unwrap_or(DEFAULT_TAIL as u64) as usize)
            .clamp(1, MAX_PAGE);
        // Before a turn of an older page the phone already holds: the store
        // has the rest.
        if older && let Some((cursor, at)) = page_turn(&before) {
            return self.mobile_older_page(request, &target, cursor, Some(at), limit, cx);
        }
        let page = move |snapshot: &Snapshot, meta: Option<&watch::WatchMeta>| -> Result<Read, String> {
            let source = snapshot.source();
            let ids = turns::turn_ids(&source);
            if older {
                let (start, end, more) = watch::before(&ids, &before, limit)?;
                // At the top of the loaded rows; a long Mono keeps the rest in
                // the store.
                if start == end
                    && let Some(cursor) = snapshot.history
                {
                    return Ok(Read::Page(cursor));
                }
                return Ok(Read::Done(json!({
                    "turns": turns::build(&source, start..end),
                    "older": more || snapshot.history.is_some(),
                })));
            }
            let start = ids.len().saturating_sub(READ_TURNS);
            let mut reply = json!({
                "id": conversation,
                "messages": turns::messages(snapshot.rows),
                "turns": turns::build(&source, start..ids.len()),
                "busy": snapshot.busy,
                "usageLimit": snapshot.usage_limit,
                "older": start > 0 || snapshot.history.is_some(),
                "question": snapshot.question,
            });
            if let Some(meta) = meta {
                reply["approval"] = meta.approval.clone();
                reply["agentRequests"] = meta.agent_requests.clone();
                reply["canSteer"] = json!(meta.can_steer);
                reply["mode"] = json!(meta.mode);
                if !meta.orchestration.is_null() {
                    reply["orchestration"] = meta.orchestration.clone();
                }
                if !meta.agent_of.is_null() {
                    reply["agentOf"] = meta.agent_of.clone();
                }
            }
            Ok(Read::Done(reply))
        };
        let live_meta = (!older).then(|| self.mobile_conversation_meta(&target, None, cx));
        match self.with_live_snapshot(&target, cx, |snapshot| page(snapshot, live_meta.as_ref())) {
            Some(Ok(Read::Done(value))) => request.reply(Ok(value)),
            Some(Ok(Read::Page(cursor))) => {
                self.mobile_older_page(request, &target, cursor, None, limit, cx)
            }
            Some(Err(error)) => request.reply(Err(error)),
            None => {
                let load = self.load_saved(&target, cx);
                cx.spawn(async move |this, cx| {
                    match load.await {
                        Ok(saved) => {
                            let result = this.update(cx, |this, cx| {
                                let meta = (!older).then(|| {
                                    this.mobile_conversation_meta(&target, Some(&saved), cx)
                                });
                                match page(&saved_snapshot(&saved), meta.as_ref()) {
                                    Ok(Read::Done(value)) => request.reply(Ok(value)),
                                    Ok(Read::Page(cursor)) => {
                                        this.mobile_older_page(
                                            request, &target, cursor, None, limit, cx,
                                        );
                                    }
                                    Err(error) => request.reply(Err(error)),
                                }
                            });
                            let _ = result;
                        }
                        Err(error) => request.reply(Err(error)),
                    }
                })
                .detach();
            }
        }
    }

    /// Turns from the store page at `cursor`, above the loaded rows: before
    /// its turn starting at row `before`, or with none its newest. Their IDs
    /// name the page, so the turns the phone has keep theirs.
    fn mobile_older_page(
        &mut self,
        request: Request,
        target: &Target,
        cursor: i64,
        before: Option<usize>,
        limit: usize,
        cx: &mut Context<Self>,
    ) {
        let (session, name) = match target {
            Target::Session(id) => (Some(*id), None),
            Target::Mono(mono) => {
                let found = self.monos.as_ref().and_then(|m| {
                    let mono = m.read(cx).roster.get(mono)?;
                    Some((mono.session_id, mono.label()))
                });
                (found.as_ref().and_then(|f| f.0), found.map(|f| f.1))
            }
        };
        let Some(session) = session else {
            return request.reply(Ok(json!({"turns": [], "older": false})));
        };
        // Drawn as the loaded turns are, from the open chat or the summary.
        let look = self
            .with_live_snapshot(target, cx, |s| PageLook {
                mono: s.mono.clone(),
                launches: s.launches.clone(),
                cwd: s.cwd.to_owned(),
                harness: s.harness.to_owned(),
                model: s.model.clone(),
            })
            .unwrap_or_else(|| {
                let summary = self.session_summaries.get(&session);
                PageLook {
                    mono: name,
                    launches: self.mobile_launches(target, cx),
                    cwd: summary.map(|s| s.cwd.clone()).unwrap_or_default(),
                    harness: summary.map(|s| s.provider.clone()).unwrap_or_default(),
                    model: None,
                }
            });
        let store = self.store.clone();
        let work = cx.background_executor().spawn(async move {
            let store = locked(&store)?;
            older_page(&store, session, cursor, before, limit, look)
        });
        cx.spawn(async move |_, _| request.reply(work.await))
            .detach();
    }

    /// Runs `f` on the open chat's transcript when its history is in memory.
    fn with_live_snapshot<T>(
        &self,
        target: &Target,
        cx: &App,
        f: impl FnOnce(&Snapshot) -> T,
    ) -> Option<T> {
        let (view, mono) = match target {
            Target::Session(id) => (self.sessions.get(id)?.clone(), None),
            Target::Mono(id) => {
                let manager = self.monos.as_ref()?.read(cx);
                let name = manager.roster.get(id).map(|m| m.label());
                (manager.open_chat(id)?, name)
            }
        };
        let chat = view.read(cx);
        if !chat.history_loaded() {
            return None;
        }
        // Built for every streamed frame, so only once there's history to show.
        let launches = self.mobile_launches(target, cx);
        let waiting = match chat.mobile_waiting(cx) {
            Some(crate::conversation::MobileWaiting::Approval) => Some("Waiting for approval"),
            Some(crate::conversation::MobileWaiting::Question) => Some("Waiting for answers"),
            None => None,
        };
        let snapshot = Snapshot {
            usage_limit: chat.mobile_usage_limit(cx),
            rows: chat.transcript.read(cx).source_rows(),
            turns: &chat.settings.turns,
            cwd: &chat.summary.cwd,
            harness: &chat.summary.provider,
            model: chat.mobile_model().map(str::to_owned),
            busy: chat.busy,
            waiting,
            mono,
            pending: chat.mobile_pending(cx),
            launches: &launches,
            question: chat.mobile_question(cx),
            history: chat.transcript.read(cx).older_history_cursor(),
        };
        Some(f(&snapshot))
    }

    fn load_saved(
        &self,
        target: &Target,
        cx: &mut Context<Self>,
    ) -> Task<Result<Arc<Saved>, String>> {
        let (id, mono) = match target {
            Target::Session(id) => (Some(*id), None),
            Target::Mono(mono) => {
                let manager = self.monos.as_ref().map(|m| m.read(cx));
                let found = manager.and_then(|m| m.roster.get(mono));
                (found.and_then(|m| m.session_id), found.map(|m| m.label()))
            }
        };
        let summary = id.and_then(|id| self.session_summaries.get(&id).cloned());
        let remote_mark = id.and_then(|id| self.remote_marks.get(&id).copied());
        let launches = self.mobile_launches(target, cx);
        let store = self.store.clone();
        cx.background_executor().spawn(async move {
            let Some(id) = id else {
                // A Mono that has not talked yet.
                return Ok(Arc::new(Saved {
                    id: 0,
                    settings: Settings::default(),
                    rows: Vec::new(),
                    harness: String::new(),
                    cwd: String::new(),
                    history: None,
                    mono,
                    launches,
                    remote_mark: None,
                }));
            };
            // Never hold the global store mutex across remote host RPCs.
            let (remote, settings, fallback_summary) = {
                let store = locked(&store)?;
                let remote = store.remote_session(id)?;
                let settings = store.agent_settings(id)?.unwrap_or_default();
                let fallback_summary = if summary.is_none() {
                    store
                        .sessions()?
                        .into_iter()
                        .find(|s| s.id == id)
                        .map(|s| (s.provider, s.cwd))
                } else {
                    None
                };
                (remote, settings, fallback_summary)
            };
            let (rows, history, settings) = if let Some(remote) = remote {
                let mut settings = settings;
                let rows = match &remote.session_id {
                    Some(session_id) => {
                        let mut snapshot = remote.fetch_snapshot(session_id)?;
                        monocode_core::remote::attachments::qualify_snapshot(
                            &mut snapshot,
                            &remote.project.environment_id,
                            session_id,
                        );
                        let (history, turns) =
                            monocode_core::store::Store::project_remote_history(&snapshot)?;
                        settings.turns = turns;
                        history.rows
                    }
                    None => Vec::new(),
                };
                (rows, None, settings)
            } else {
                let store = locked(&store)?;
                let rows = store.load(id)?.rows;
                let history = store.history_before(id)?;
                (rows, history, settings)
            };
            let (harness, cwd) = match summary {
                Some(summary) => (summary.provider, summary.cwd),
                None => fallback_summary.ok_or("Session is no longer available")?,
            };
            Ok(Arc::new(Saved {
                id,
                settings,
                rows,
                harness,
                cwd,
                history,
                mono,
                launches,
                remote_mark,
            }))
        })
    }

    // MARK: watches

    fn start_mobile_watch(&mut self, start: WatchStart, cx: &mut Context<Self>) {
        let target = match self.mobile_target(&start.conversation_id, cx) {
            Ok(target) => target,
            Err(error) => return start.accept(Err(error)),
        };
        let id = start.id.clone();
        self.mobile.watches.insert(
            id,
            Watch {
                target,
                tail: (start.tail.unwrap_or(DEFAULT_TAIL as u64) as usize).clamp(1, MAX_PAGE),
                from: start.from.clone(),
                incremental: start.incremental,
                baseline: None,
                saved: None,
                loading: false,
                observed: None,
                observed_agents: Vec::new(),
                _observers: Vec::new(),
            },
        );
        start.accept(Ok(()));
        // The phone waits for its first frame; send it straight away.
        self.push_mobile_watches(cx);
    }

    pub(super) fn schedule_mobile_push(&mut self, cx: &mut Context<Self>) {
        if self.mobile.push_scheduled || self.mobile.watches.is_empty() {
            return;
        }
        self.mobile.push_scheduled = true;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(PUSH_INTERVAL).await;
            let _ = this.update(cx, |this, cx| {
                this.mobile.push_scheduled = false;
                this.push_mobile_watches(cx);
            });
        })
        .detach();
    }

    /// Follows the chat a watch shows (and any open child agents of a watched
    /// lead), so each change becomes a frame.
    fn observe_mobile_watch(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(watch) = self.mobile.watches.get(id) else {
            return;
        };
        let view = match &watch.target {
            Target::Session(session) => self.sessions.get(session).cloned(),
            Target::Mono(mono) => self.monos.as_ref().and_then(|m| m.read(cx).open_chat(mono)),
        };
        let agent_views: Vec<Entity<Conversation>> = match &watch.target {
            Target::Session(lead) => self
                .orchestration_summaries
                .get(lead)
                .into_iter()
                .flat_map(|summary| summary.tasks.iter())
                .filter(|task| task.open())
                .filter_map(|task| self.sessions.get(&task.session?).cloned())
                .collect(),
            Target::Mono(_) => Vec::new(),
        };
        let view_id = view.as_ref().map(|v| v.entity_id());
        let agent_ids: Vec<EntityId> = agent_views.iter().map(|v| v.entity_id()).collect();
        if watch.observed == view_id && watch.observed_agents == agent_ids {
            return;
        }
        let mut observers = Vec::new();
        if let Some(view) = view {
            let transcript = view.read(cx).transcript.clone();
            observers.push(cx.observe(&view, |this, _, cx| this.schedule_mobile_push(cx)));
            observers.push(cx.observe(&transcript, |this, _, cx| this.schedule_mobile_push(cx)));
        }
        for agent in agent_views {
            observers.push(cx.observe(&agent, |this, _, cx| this.schedule_mobile_push(cx)));
        }
        if let Some(watch) = self.mobile.watches.get_mut(id) {
            watch.observed = view_id;
            watch.observed_agents = agent_ids;
            watch._observers = observers;
        }
    }

    fn push_mobile_watches(&mut self, cx: &mut Context<Self>) {
        let Some(host) = self.mobile.host.clone() else {
            return;
        };
        let ids: Vec<String> = self.mobile.watches.keys().cloned().collect();
        let mut again = false;
        for id in ids {
            self.observe_mobile_watch(&id, cx);
            let Some(watch) = self.mobile.watches.get(&id) else {
                continue;
            };
            let target = watch.target.clone();
            let (tail, from, incremental) = (watch.tail, watch.from.clone(), watch.incremental);
            let frame = |snapshot: &Snapshot| {
                let source = snapshot.source();
                let ids = turns::turn_ids(&source);
                let (start, from, older) = watch::window(&ids, from.as_deref(), tail);
                // Turns above the loaded rows are older history too.
                let older = older || snapshot.history.is_some();
                let built = turns::build(&source, start..ids.len());
                (
                    from,
                    older,
                    built,
                    snapshot.busy,
                    snapshot.question.clone(),
                    snapshot.usage_limit.clone(),
                )
            };
            let (built, saved_for_meta) = match self.with_live_snapshot(&target, cx, frame) {
                Some(built) => (built, None),
                None => match watch.saved.clone() {
                    Some(saved) => (frame(&saved_snapshot(&saved)), Some(saved)),
                    None => {
                        self.load_mobile_watch(&id, cx);
                        continue;
                    }
                },
            };
            let meta = self.mobile_conversation_meta(&target, saved_for_meta.as_deref(), cx);
            let Some(watch) = self.mobile.watches.get_mut(&id) else {
                continue;
            };
            let (from, older, built, busy, question, usage_limit) = built;
            watch.from = from;
            let Some((update, baseline)) = watch::update_with_meta(
                watch.baseline.as_ref(),
                busy,
                older,
                &question,
                &built,
                incremental,
                &usage_limit,
                &meta,
            ) else {
                continue;
            };
            match host.push(&id, update) {
                Ok(()) => watch.baseline = Some(baseline),
                // The phone is behind; the next push sends from the old baseline.
                Err(Push::Busy) => again = true,
                Err(Push::Gone) => {
                    self.mobile.watches.remove(&id);
                }
            }
        }
        if again {
            self.schedule_mobile_push(cx);
        }
    }

    /// A watched session that is not open is read from disk once.
    fn load_mobile_watch(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(watch) = self.mobile.watches.get_mut(id) else {
            return;
        };
        if watch.loading {
            return;
        }
        watch.loading = true;
        let target = watch.target.clone();
        let load = self.load_saved(&target, cx);
        let id = id.to_owned();
        cx.spawn(async move |this, cx| {
            let result = load.await;
            let _ = this.update(cx, |this, cx| {
                let Some(watch) = this.mobile.watches.get_mut(&id) else {
                    return;
                };
                watch.loading = false;
                match result {
                    Ok(saved) => {
                        let limited = saved.settings.usage_limit.is_some();
                        let remote_live = saved.cwd.starts_with("remote://")
                            && saved.remote_mark.is_some_and(|(running, waiting)| running || waiting);
                        let target = watch.target.clone();
                        watch.saved = Some(saved);
                        // A limited or live remote conversation needs the desktop
                        // view attached even when first opened from a phone so reset
                        // labels and remote stream deltas advance in real time.
                        if limited || remote_live {
                            let view = match target {
                                Target::Session(session) => this.ensure_session(session, cx),
                                Target::Mono(mono) => this
                                    .monos
                                    .clone()
                                    .and_then(|m| m.update(cx, |m, cx| m.mobile_chat(&mono, cx))),
                            };
                            if let Some(view) = view {
                                view.update(cx, |v, cx| v.load(cx));
                            }
                        }
                        this.push_mobile_watches(cx);
                    }
                    Err(error) => {
                        if let Some(host) = &this.mobile.host {
                            let _ = host.push(&id, json!({"error": error}));
                        }
                        this.mobile.watches.remove(&id);
                    }
                }
            });
        })
        .detach();
    }

    // MARK: commands

    fn mobile_command(&mut self, request: Request, window: &mut Window, cx: &mut Context<Self>) {
        let signature = json!([request.method, request.params]).to_string();
        match self.mobile.receipts.get(&request.command_id) {
            Some(Receipt::Pending(seen) | Receipt::Done(seen, _)) if *seen != signature => {
                return request.reply(Err(
                    "Command ID was already used with different input".into()
                ));
            }
            Some(Receipt::Done(_, result)) => return request.reply(result.clone()),
            Some(Receipt::Pending(_)) => {
                return request.reply(Err("Desktop is still working on this; try again".into()));
            }
            None => {}
        }
        if self.mobile.receipts.len() >= MAX_RECEIPTS
            && let Some(oldest) = self.mobile.receipt_order.pop_front()
        {
            self.mobile.receipts.remove(&oldest);
        }
        self.mobile
            .receipt_order
            .push_back(request.command_id.clone());
        self.mobile.receipts.insert(
            request.command_id.clone(),
            Receipt::Pending(signature.clone()),
        );
        let command = request.command_id.clone();
        let finish = move |this: &mut Shell, request: Request, result: Result<Value, String>| {
            // A failed command may be retried with the same ID.
            match &result {
                Ok(_) => {
                    this.mobile.receipts.insert(
                        command.clone(),
                        Receipt::Done(signature.clone(), result.clone()),
                    );
                }
                Err(_) => {
                    this.mobile.receipts.remove(&command);
                }
            }
            request.reply(result);
        };
        match request.method.as_str() {
            "session.start" => self.mobile_start(request, finish, cx),
            "conversation.send" => self.mobile_send(request, finish, cx),
            "session.approve" | "session.answerQuestion" | "session.keepQuestionOpen" => {
                self.mobile_decide_request(request, finish, cx)
            }
            "session.cancel" => self.mobile_cancel(request, finish, cx),
            "agents.stop" => self.mobile_stop_agent(request, finish, cx),
            "agents.close" => self.mobile_close_agent(request, finish, cx),
            "orchestration.enable" => self.mobile_enable_orchestration(request, finish, cx),
            _ => {
                let result =
                    self.mobile_session_command(&request.method, &request.params, window, cx);
                finish(self, request, result);
            }
        }
    }

    fn mobile_decide_request(
        &mut self,
        request: Request,
        finish: impl FnOnce(&mut Shell, Request, Result<Value, String>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let method = request.method.clone();
        let params = request.params.clone();
        let conversation = string(&params, "conversationId").unwrap_or_default();
        let target = match self.mobile_target(&conversation, cx) {
            Ok(target) => target,
            Err(error) => return finish(self, request, Err(error)),
        };
        let Some(request_id) = params["requestId"].as_u64() else {
            let msg = if method == "session.approve" {
                "This request was already answered"
            } else {
                "This question was already answered"
            };
            return finish(self, request, Err(msg.into()));
        };
        if method == "session.approve"
            && !matches!(params["decision"].as_str(), Some("allow" | "deny" | "session"))
        {
            return finish(
                self,
                request,
                Err("Choose Allow, Allow for session, or Deny".into()),
            );
        }
        let view = match &target {
            Target::Session(id) => self.ensure_session(*id, cx),
            Target::Mono(mono) => self
                .monos
                .clone()
                .and_then(|m| m.update(cx, |m, cx| m.mobile_chat(mono, cx))),
        };
        let Some(view) = view else {
            return finish(self, request, Err("Session is no longer available".into()));
        };
        let apply = move |view: &Entity<Conversation>, cx: &mut App| -> Result<Value, String> {
            let reply = json!({"sessionId": conversation});
            if method == "session.approve" {
                let decision = params["decision"].as_str().unwrap_or_default();
                view.update(cx, |v, cx| v.mobile_approve(request_id, decision, cx))?;
            } else {
                let answer = method == "session.answerQuestion";
                let answered = answer.then(|| &params["reply"]);
                view.update(cx, |v, cx| {
                    v.mobile_answer_question(request_id, answered, cx)
                })?;
            }
            Ok(reply)
        };
        let is_approve = request.method == "session.approve";
        let ready_now = {
            let v = view.read(cx);
            if is_approve {
                v.has_mobile_approval(request_id)
            } else {
                v.has_mobile_question(request_id, cx)
            }
        };
        if ready_now {
            let result = apply(&view, cx);
            self.schedule_mobile_push(cx);
            return finish(self, request, result);
        }
        view.update(cx, |v, cx| v.load(cx));
        cx.spawn(async move |this, cx| {
            let started = std::time::Instant::now();
            while started.elapsed() < Duration::from_secs(3) {
                let done = cx.update(|cx| {
                    let v = view.read(cx);
                    let has_req = if is_approve {
                        v.has_mobile_approval(request_id)
                    } else {
                        v.has_mobile_question(request_id, cx)
                    };
                    has_req || (v.history_loaded() && !v.loading && !v.is_remote())
                });
                if done {
                    break;
                }
                cx.background_executor()
                    .timer(Duration::from_millis(50))
                    .await;
            }
            let _ = this.update(cx, |this, cx| {
                let result = apply(&view, cx);
                this.schedule_mobile_push(cx);
                finish(this, request, result);
            });
        })
        .detach();
    }

    fn mobile_cancel(
        &mut self,
        request: Request,
        finish: impl FnOnce(&mut Shell, Request, Result<Value, String>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let conversation = string(&request.params, "conversationId").unwrap_or_default();
        let target = match self.mobile_target(&conversation, cx) {
            Ok(target) => target,
            Err(error) => return finish(self, request, Err(error)),
        };
        let scope = match request.params.get("scope").filter(|v| !v.is_null()) {
            None => "turn",
            Some(v) => match v.as_str() {
                Some(s @ ("turn" | "all")) => s,
                _ => return finish(self, request, Err("Choose turn or all for scope".into())),
            },
        };
        let reply = json!({"sessionId": conversation});
        match target {
            Target::Mono(mono) => {
                if let Some(chat) = self.monos.as_ref().and_then(|m| m.read(cx).open_chat(&mono)) {
                    chat.update(cx, |v, cx| v.stop_if_busy(cx));
                }
                finish(self, request, Ok(reply));
            }
            Target::Session(id) if scope == "all" => {
                if self.is_host_orchestrated_lead(id, cx) {
                    if let Some(view) = self.sessions.get(&id) {
                        view.update(cx, |v, cx| v.stop_if_busy(cx));
                    }
                    if let Some(summary) = self.orchestration_summaries.get(&id).cloned() {
                        for task in summary.tasks.iter().filter(|t| t.open()) {
                            if let Some(agent_id) = task.session
                                && let Some(view) = self.sessions.get(&agent_id)
                            {
                                view.update(cx, |v, cx| v.stop_if_busy(cx));
                            }
                        }
                    }
                    let store = self.store.clone();
                    let work = cx.background_executor().spawn(async move {
                        let remote = locked(&store)?
                            .remote_session(id)?
                            .ok_or("Remote session is no longer available")?;
                        let session_id = remote
                            .session_id
                            .clone()
                            .ok_or("Remote lead is not attached on its host yet")?;
                        let res = remote.host_request(
                            "orchestration.stopAll",
                            json!({
                                "sessionId": session_id,
                                "projectId": remote.project.project_id,
                            }),
                        )?;
                        Ok::<_, String>(super::orchestration::extract_host_orchestration_info(res))
                    });
                    cx.spawn(async move |this, cx| {
                        let outcome = work.await;
                        let _ = this.update(cx, |this, cx| {
                            let result = outcome.map(|orch| {
                                if let Some(orch) = orch {
                                    this.mirror_host_orchestration(id, &orch, cx);
                                } else {
                                    this.refresh_remote_projects(cx);
                                }
                                this.schedule_mobile_push(cx);
                                reply
                            });
                            finish(this, request, result);
                        });
                    })
                    .detach();
                } else {
                    self.stop_all_orchestration(id, cx);
                    self.schedule_mobile_push(cx);
                    finish(self, request, Ok(reply));
                }
            }
            Target::Session(id) => {
                let open_busy = self.sessions.get(&id).is_some_and(|v| v.read(cx).busy);
                if open_busy {
                    if let Some(view) = self.sessions.get(&id) {
                        view.update(cx, |v, cx| v.stop_if_busy(cx));
                    }
                    self.schedule_mobile_push(cx);
                    return finish(self, request, Ok(reply));
                }
                let is_remote = self
                    .session_summaries
                    .get(&id)
                    .is_some_and(|s| s.cwd.starts_with("remote://"));
                if is_remote {
                    let store = self.store.clone();
                    let work = cx.background_executor().spawn(async move {
                        let remote = locked(&store)?
                            .remote_session(id)?
                            .ok_or("Remote session is no longer available")?;
                        if remote.session_id.is_none() {
                            return Err("Remote session is not attached on its host yet".into());
                        }
                        remote.cancel_on_host(None)?;
                        Ok::<_, String>(())
                    });
                    cx.spawn(async move |this, cx| {
                        let outcome = work.await;
                        let _ = this.update(cx, |this, cx| {
                            let result = outcome.map(|()| {
                                if let Some(mark) = this.remote_marks.get_mut(&id) {
                                    mark.0 = false;
                                }
                                this.schedule_mobile_push(cx);
                                reply
                            });
                            finish(this, request, result);
                        });
                    })
                    .detach();
                } else {
                    if let Some(view) = self.sessions.get(&id) {
                        view.update(cx, |v, cx| v.stop_if_busy(cx));
                    }
                    finish(self, request, Ok(reply));
                }
            }
        }
    }

    fn mobile_stop_agent(
        &mut self,
        request: Request,
        finish: impl FnOnce(&mut Shell, Request, Result<Value, String>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let conversation = string(&request.params, "conversationId").unwrap_or_default();
        let name = string(&request.params, "name")
            .map(|n| n.trim().to_owned())
            .unwrap_or_default();
        if name.is_empty() {
            return finish(self, request, Err("Name the agent to stop".into()));
        }
        let lead = match self.mobile_target(&conversation, cx) {
            Ok(Target::Session(id)) => id,
            Ok(Target::Mono(_)) => {
                return finish(self, request, Err("Only a session lead has agents".into()));
            }
            Err(error) => return finish(self, request, Err(error)),
        };
        let reply = json!({"sessionId": conversation, "name": name, "stopped": true});
        if self.is_host_orchestrated_lead(lead, cx) {
            if let Ok((_, worker_id)) = self.agent_named(lead, &name)
                && let Some(view) = self.sessions.get(&worker_id)
            {
                view.update(cx, |v, cx| v.stop_if_busy(cx));
            }
            let store = self.store.clone();
            let work = cx.background_executor().spawn(async move {
                let remote = locked(&store)?
                    .remote_session(lead)?
                    .ok_or("Remote session is no longer available")?;
                let session_id = remote
                    .session_id
                    .clone()
                    .ok_or("Remote lead is not attached on its host yet")?;
                let res = remote.host_request(
                    "orchestration.stopAgent",
                    json!({
                        "sessionId": session_id,
                        "projectId": remote.project.project_id,
                        "name": name,
                    }),
                )?;
                Ok::<_, String>(super::orchestration::extract_host_orchestration_info(res))
            });
            cx.spawn(async move |this, cx| {
                let outcome = work.await;
                let _ = this.update(cx, |this, cx| {
                    let result = outcome.map(|orch| {
                        if let Some(orch) = orch {
                            this.mirror_host_orchestration(lead, &orch, cx);
                        } else {
                            this.refresh_remote_projects(cx);
                        }
                        this.schedule_mobile_push(cx);
                        reply
                    });
                    finish(this, request, result);
                });
            })
            .detach();
            return;
        }
        let (_, agent_id) = match self.agent_named(lead, &name) {
            Ok(found) => found,
            Err(error) => return finish(self, request, Err(error)),
        };
        let attached_busy = self.sessions.get(&agent_id).is_some_and(|v| v.read(cx).busy);
        if let Some(view) = self.sessions.get(&agent_id).cloned() {
            view.update(cx, |v, cx| v.stop_app_session(cx));
        }
        let is_remote = self
            .session_summaries
            .get(&agent_id)
            .is_some_and(|s| s.cwd.starts_with("remote://"));
        if !attached_busy && is_remote {
            let store = self.store.clone();
            let work = cx.background_executor().spawn(async move {
                let remote = locked(&store)?
                    .remote_session(agent_id)?
                    .ok_or("Remote session is no longer available")?;
                remote.cancel_on_host(None)?;
                Ok::<_, String>(())
            });
            cx.spawn(async move |this, cx| {
                let outcome = work.await;
                let _ = this.update(cx, |this, cx| {
                    let result = outcome.map(|()| {
                        this.schedule_mobile_push(cx);
                        reply
                    });
                    finish(this, request, result);
                });
            })
            .detach();
            return;
        }
        self.schedule_mobile_push(cx);
        finish(self, request, Ok(reply));
    }

    fn mobile_close_agent(
        &mut self,
        request: Request,
        finish: impl FnOnce(&mut Shell, Request, Result<Value, String>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let conversation = string(&request.params, "conversationId").unwrap_or_default();
        let name = string(&request.params, "name")
            .map(|n| n.trim().to_owned())
            .unwrap_or_default();
        if name.is_empty() {
            return finish(self, request, Err("Name the agent to close".into()));
        }
        let lead = match self.mobile_target(&conversation, cx) {
            Ok(Target::Session(id)) => id,
            Ok(Target::Mono(_)) => {
                return finish(self, request, Err("Only a session lead has agents".into()));
            }
            Err(error) => return finish(self, request, Err(error)),
        };
        let reply = json!({"sessionId": conversation, "name": name, "closed": true});
        if self.is_host_orchestrated_lead(lead, cx) {
            let worker = self.agent_named(lead, &name).ok().map(|(_, id)| id);
            if let Some(worker_id) = worker
                && let Some(view) = self.sessions.get(&worker_id)
            {
                view.update(cx, |v, cx| v.stop_if_busy(cx));
            }
            let store = self.store.clone();
            let work = cx.background_executor().spawn(async move {
                let remote = locked(&store)?
                    .remote_session(lead)?
                    .ok_or("Remote session is no longer available")?;
                let session_id = remote
                    .session_id
                    .clone()
                    .ok_or("Remote lead is not attached on its host yet")?;
                let res = remote.host_request(
                    "orchestration.closeAgent",
                    json!({
                        "sessionId": session_id,
                        "projectId": remote.project.project_id,
                        "name": name,
                    }),
                )?;
                Ok::<_, String>(super::orchestration::extract_host_orchestration_info(res))
            });
            cx.spawn(async move |this, cx| {
                let outcome = work.await;
                let _ = this.update_in(cx, |this, window, cx| {
                    let result = outcome.map(|orch| {
                        if let Some(orch) = orch {
                            this.mirror_host_orchestration(lead, &orch, cx);
                        } else {
                            this.refresh_remote_projects(cx);
                        }
                        if let Some(worker_id) = worker {
                            if let Some(summary) = this.session_summaries.get_mut(&worker_id) {
                                summary.archived = true;
                            }
                            if this.workspace.tab_of(worker_id).is_some() {
                                this.close_pane_for_app(worker_id, window, cx);
                            }
                        }
                        this.invalidate_chrome(cx);
                        this.publish_mobile_catalog(cx);
                        this.schedule_mobile_push(cx);
                        reply
                    });
                    finish(this, request, result);
                });
            })
            .detach();
            return;
        }
        let (ix, agent_id) = match self.agent_named(lead, &name) {
            Ok(found) => found,
            Err(error) => return finish(self, request, Err(error)),
        };
        let attached_busy = self.sessions.get(&agent_id).is_some_and(|v| v.read(cx).busy);
        if let Some(view) = self.sessions.get(&agent_id).cloned() {
            view.update(cx, |v, cx| v.stop_app_session(cx));
        }
        let store = self.store.clone();
        let work = cx.background_executor().spawn(async move {
            let remote = locked(&store)?.remote_session(agent_id)?;
            if let Some(remote) = remote {
                if !attached_busy {
                    remote.cancel_on_host(None)?;
                }
                let patch = json!({"archived": true});
                remote.patch_on_host(patch.clone())?;
                locked(&store)?.apply_local_remote_patch(agent_id, &patch)?;
            } else {
                locked(&store)?.set_archived(agent_id, true)?;
            }
            Ok::<_, String>(())
        });
        cx.spawn(async move |this, cx| {
            let outcome = work.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let result = outcome.map(|()| {
                    this.mark_agent_closed_locally(lead, ix, agent_id, Some(window), cx);
                    this.publish_mobile_catalog(cx);
                    this.schedule_mobile_push(cx);
                    reply
                });
                finish(this, request, result);
            });
        })
        .detach();
    }

    fn mobile_enable_orchestration(
        &mut self,
        request: Request,
        finish: impl FnOnce(&mut Shell, Request, Result<Value, String>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let conversation = string(&request.params, "conversationId").unwrap_or_default();
        let enabled = request
            .params
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let lead = match self.mobile_target(&conversation, cx) {
            Ok(Target::Session(id)) => id,
            Ok(Target::Mono(_)) => {
                return finish(
                    self,
                    request,
                    Err("A Mono conversation cannot enable orchestration".into()),
                );
            }
            Err(error) => return finish(self, request, Err(error)),
        };
        if let Some(view) = self.sessions.get(&lead).cloned() {
            view.update(cx, |v, cx| {
                v.settings.orchestrator_enabled = enabled;
                if enabled {
                    v.settings.operator_enabled = true;
                } else {
                    v.settings.orchestrator = false;
                }
                v.save_settings(cx);
                cx.emit(crate::conversation::SessionChanged);
                cx.notify();
            });
        } else {
            let store = self.store.clone();
            let _ = locked(&store).and_then(|s| {
                let mut settings = s.agent_settings(lead)?.unwrap_or_default();
                settings.orchestrator_enabled = enabled;
                if enabled {
                    settings.operator_enabled = true;
                } else {
                    settings.orchestrator = false;
                }
                s.save_agent_settings(lead, &settings)
            });
        }
        if self.is_host_orchestrated_lead(lead, cx) {
            let store = self.store.clone();
            let work = cx.background_executor().spawn(async move {
                let remote = locked(&store)?
                    .remote_session(lead)?
                    .ok_or("Remote session is no longer available")?;
                let Some(session_id) = remote.session_id.clone() else {
                    return Ok::<_, String>(None);
                };
                let res = remote.host_request(
                    "orchestration.enable",
                    json!({
                        "sessionId": session_id,
                        "projectId": remote.project.project_id,
                        "enabled": enabled,
                    }),
                )?;
                Ok(super::orchestration::extract_host_orchestration_info(res))
            });
            cx.spawn(async move |this, cx| {
                let outcome = work.await;
                let _ = this.update(cx, |this, cx| {
                    let result = outcome.map(|orch| {
                        if let Some(orch) = orch {
                            this.mirror_host_orchestration(lead, &orch, cx);
                        }
                        this.publish_mobile_catalog(cx);
                        this.schedule_mobile_push(cx);
                        json!({
                            "sessionId": conversation,
                            "orchestration": this.mobile_orchestration_info(lead, None, cx),
                        })
                    });
                    finish(this, request, result);
                });
            })
            .detach();
            return;
        }
        let saved_settings = locked(&self.store)
            .ok()
            .and_then(|s| s.agent_settings(lead).ok().flatten());
        let orchestration = self.mobile_orchestration_info(lead, saved_settings.as_ref(), cx);
        self.publish_mobile_catalog(cx);
        self.schedule_mobile_push(cx);
        finish(
            self,
            request,
            Ok(json!({
                "sessionId": conversation,
                "orchestration": orchestration,
            })),
        );
    }

    fn mobile_session_command(
        &mut self,
        method: &str,
        params: &Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Value, String> {
        let conversation = string(params, "conversationId").unwrap_or_default();
        let target = self.mobile_target(&conversation, cx)?;
        let reply = json!({"sessionId": conversation});
        match (method, &target) {
            ("session.cancel", Target::Session(id)) => {
                match params.get("scope").filter(|v| !v.is_null()).and_then(Value::as_str) {
                    Some("all") => self.stop_all_orchestration(*id, cx),
                    None | Some("turn") => {
                        if let Some(view) = self.sessions.get(id) {
                            view.update(cx, |v, cx| v.stop_if_busy(cx));
                        }
                    }
                    _ => return Err("Choose turn or all for scope".into()),
                }
                Ok(reply)
            }
            ("session.cancel", Target::Mono(mono)) => {
                if let Some(chat) = self.monos.as_ref().and_then(|m| m.read(cx).open_chat(mono)) {
                    chat.update(cx, |v, cx| v.stop_if_busy(cx));
                }
                Ok(reply)
            }
            ("session.approve", target) => {
                let request_id = params["requestId"]
                    .as_u64()
                    .ok_or("This request was already answered")?;
                let decision = params["decision"]
                    .as_str()
                    .ok_or("Choose Allow, Allow for session, or Deny")?;
                let view = match target {
                    Target::Session(id) => self.ensure_session(*id, cx),
                    Target::Mono(mono) => self
                        .monos
                        .clone()
                        .and_then(|m| m.update(cx, |m, cx| m.mobile_chat(mono, cx))),
                }
                .ok_or("This request was already answered")?;
                view.update(cx, |v, cx| v.mobile_approve(request_id, decision, cx))?;
                self.schedule_mobile_push(cx);
                Ok(reply)
            }
            ("orchestration.enable", Target::Session(id)) => {
                let enabled = params
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let id = *id;
                if let Some(view) = self.sessions.get(&id).cloned() {
                    view.update(cx, |v, cx| {
                        v.settings.orchestrator_enabled = enabled;
                        if enabled {
                            v.settings.operator_enabled = true;
                        } else {
                            v.settings.orchestrator = false;
                        }
                        v.save_settings(cx);
                        cx.emit(crate::conversation::SessionChanged);
                        cx.notify();
                    });
                } else {
                    let store = self.store.clone();
                    let _ = locked(&store).and_then(|s| {
                        let mut settings = s.agent_settings(id)?.unwrap_or_default();
                        settings.orchestrator_enabled = enabled;
                        if enabled {
                            settings.operator_enabled = true;
                        } else {
                            settings.orchestrator = false;
                        }
                        s.save_agent_settings(id, &settings)
                    });
                }
                let saved_settings = locked(&self.store)
                    .ok()
                    .and_then(|s| s.agent_settings(id).ok().flatten());
                let orchestration = self.mobile_orchestration_info(id, saved_settings.as_ref(), cx);
                Ok(json!({"sessionId": conversation, "orchestration": orchestration}))
            }
            ("agents.stop", Target::Session(lead)) => {
                let name = string(params, "name")
                    .map(|n| n.trim().to_owned())
                    .filter(|n| !n.is_empty())
                    .ok_or("Name the agent to stop")?;
                let (_, agent_id) = self.agent_named(*lead, &name)?;
                if let Some(view) = self.sessions.get(&agent_id).cloned() {
                    view.update(cx, |v, cx| v.stop_app_session(cx));
                }
                Ok(json!({"sessionId": conversation, "name": name, "stopped": true}))
            }
            ("agents.close", Target::Session(lead)) => {
                let name = string(params, "name")
                    .map(|n| n.trim().to_owned())
                    .filter(|n| !n.is_empty())
                    .ok_or("Name the agent to close")?;
                let (ix, agent_id) = self.agent_named(*lead, &name)?;
                if let Some(view) = self.sessions.get(&agent_id).cloned() {
                    view.update(cx, |v, cx| v.stop_app_session(cx));
                }
                locked(&self.store)?.set_archived(agent_id, true)?;
                self.mark_agent_closed_locally(*lead, ix, agent_id, Some(window), cx);
                Ok(json!({"sessionId": conversation, "name": name, "closed": true}))
            }
            ("session.resumeUsage" | "session.resumeUsageAtReset", target) => {
                let automatic = if method == "session.resumeUsageAtReset" {
                    Some(
                        params["enabled"]
                            .as_bool()
                            .ok_or("Choose whether to resume at reset")?,
                    )
                } else {
                    None
                };
                let view = match target {
                    Target::Session(id) => self.ensure_session(*id, cx),
                    Target::Mono(mono) => self
                        .monos
                        .clone()
                        .and_then(|m| m.update(cx, |m, cx| m.mobile_chat(mono, cx))),
                }
                .ok_or("This conversation is still opening on desktop; try again")?;
                view.update(cx, |v, cx| {
                    v.mobile_resume_usage(&params["token"], automatic, cx)
                })?;
                Ok(reply)
            }
            ("session.configure", target) => {
                let view = match target {
                    Target::Session(id) => self.ensure_session(*id, cx),
                    Target::Mono(mono) => self
                        .monos
                        .clone()
                        .and_then(|m| m.update(cx, |m, cx| m.mobile_chat(mono, cx))),
                }
                .ok_or("This conversation is still opening on desktop; try again")?;
                let model = match (
                    string(params, "harness").as_deref().and_then(Kind::parse),
                    string(params, "model"),
                ) {
                    (Some(kind), Some(model)) if model.len() <= 256 => {
                        Some((kind, monocode_core::store::native_model(&model, kind.id())))
                    }
                    _ => None,
                };
                let settings = model_settings(params);
                let access = params["runtimeMode"]
                    .as_str()
                    .filter(|mode| {
                        crate::conversation::mobile_access_modes().any(|(id, ..)| id == *mode)
                    })
                    .map(AccessMode::from_id);
                view.update(cx, |v, cx| {
                    v.load(cx);
                    v.mobile_configure(model, &settings, access, cx);
                });
                Ok(reply)
            }
            ("session.rename", Target::Session(id)) => {
                let title = params["title"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                if title.is_empty() || title.chars().count() > 200 {
                    return Err("Enter a title under 200 characters".into());
                }
                let id = *id;
                if let Some(summary) = self.session_summaries.get_mut(&id) {
                    summary.title = title.clone();
                }
                if let Some(view) = self.sessions.get(&id) {
                    view.update(cx, |v, cx| v.rename(title.clone(), cx));
                }
                self.store_write("rename the session", cx, move |s| s.title(id, &title));
                self.invalidate_chrome(cx);
                cx.notify();
                Ok(reply)
            }
            ("session.archive", Target::Session(id)) => {
                let stop_agents = parse_agents_policy(params)?;
                if stop_agents
                    && self
                        .orchestration_summaries
                        .get(id)
                        .is_some_and(|s| s.tasks.iter().any(|t| t.open()))
                {
                    self.stop_all_orchestration(*id, cx);
                }
                if !self.session_metadata(*id, cx).summary.archived {
                    self.toggle_archive(*id, cx);
                }
                Ok(reply)
            }
            ("session.delete", Target::Session(id)) => {
                let stop_agents = parse_agents_policy(params)?;
                if stop_agents
                    && self
                        .orchestration_summaries
                        .get(id)
                        .is_some_and(|s| s.tasks.iter().any(|t| t.open()))
                {
                    self.stop_all_orchestration(*id, cx);
                }
                self.delete_session(*id, window, cx);
                Ok(reply)
            }
            ("session.answerQuestion" | "session.keepQuestionOpen", target) => {
                let view = match target {
                    Target::Session(id) => self.sessions.get(id).cloned(),
                    Target::Mono(mono) => {
                        self.monos.as_ref().and_then(|m| m.read(cx).open_chat(mono))
                    }
                }
                .ok_or("This question was already answered")?;
                let request_id = params["requestId"]
                    .as_u64()
                    .ok_or("This question was already answered")?;
                // Keeping it open sends no reply, only holds a timed question.
                let answer = method == "session.answerQuestion";
                let answered = answer.then(|| &params["reply"]);
                view.update(cx, |v, cx| {
                    v.mobile_answer_question(request_id, answered, cx)
                })?;
                Ok(reply)
            }
            ("session.rename", Target::Mono(_)) => {
                Err("A Mono's conversation can't be renamed".into())
            }
            ("session.archive" | "session.delete", Target::Mono(_)) => {
                Err("This session can't be changed from the phone".into())
            }
            _ => Err("Unsupported mobile command".into()),
        }
    }

    fn mobile_send(
        &mut self,
        request: Request,
        finish: impl FnOnce(&mut Shell, Request, Result<Value, String>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let conversation = string(&request.params, "conversationId").unwrap_or_default();
        let staged = (|| {
            let target = self.mobile_target(&conversation, cx)?;
            let text = message_text(&request.params)?;
            let mode = parse_mobile_mode(&request.params)?;
            Ok::<_, String>((target, text, mode))
        })();
        let (target, text, mode) = match staged {
            Ok(staged) => staged,
            Err(error) => return finish(self, request, Err(error)),
        };
        let stage = self.stage_mobile_attachments(&request.params, cx);
        cx.spawn(async move |this, cx| {
            let attachments = stage.await;
            let _ = this.update(cx, |this, cx| {
                let result = attachments.and_then(|attachments| match &target {
                    Target::Session(id) => {
                        let view = this
                            .ensure_session(*id, cx)
                            .ok_or("Session is no longer available")?;
                        view.update(cx, |v, cx| v.mobile_submit(text, attachments, mode, cx));
                        this.mobile.started.insert(*id);
                        Ok(())
                    }
                    Target::Mono(mono) => this
                        .monos
                        .clone()
                        .ok_or("Mono is no longer available")?
                        .update(cx, |m, cx| {
                            m.mobile_send(
                                mono,
                                text,
                                attachments
                                    .iter()
                                    .map(|p| p.to_string_lossy().into_owned())
                                    .collect(),
                                cx,
                            )
                        }),
                });
                let result = result.map(|()| json!({"sessionId": conversation}));
                this.schedule_mobile_push(cx);
                finish(this, request, result);
            });
        })
        .detach();
    }

    /// A new session from the phone, set up as a new desktop tab would be and
    /// to the phone's model sheet choice, then sent its first message.
    fn mobile_start(
        &mut self,
        request: Request,
        finish: impl FnOnce(&mut Shell, Request, Result<Value, String>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let params = request.params.clone();
        let prepared = (|| {
            let text = message_text(&params)?;
            let cwd =
                self.mobile_project_path(&string(&params, "projectId").unwrap_or_default(), cx)?;
            validate_mobile_start_workspace(&cwd, &params)?;
            let (default_kind, default_model, default_access) = self.mobile_defaults(&cwd, cx);
            let chosen = string(&params, "harness").as_deref().and_then(Kind::parse);
            let kind = chosen.unwrap_or(default_kind);
            let model = start_model(
                &self.workspace.preferences,
                &cwd,
                chosen,
                string(&params, "model"),
                default_model,
            );
            let access = params["runtimeMode"]
                .as_str()
                .filter(|mode| {
                    crate::conversation::mobile_access_modes().any(|(id, ..)| id == *mode)
                })
                .map_or(default_access, AccessMode::from_id);
            let account = self.mobile_account(kind, &cwd, &params, cx)?;
            let mode = parse_mobile_mode(&params)?;
            Ok::<_, String>((text, cwd, kind, model, access, account, mode))
        })();
        let (text, cwd, kind, model, access, account, mode) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => return finish(self, request, Err(error)),
        };
        let effort = crate::conversation::preferred_effort(kind.id(), cx);
        let mut chosen_settings = model_settings(&params);
        let stage = self.stage_mobile_attachments(&params, cx);
        let store = self.store.clone();
        let submit_mode = mode.clone();
        let work = cx.background_executor().spawn(async move {
            let attachments = stage.await?;
            let root = PathBuf::from(&cwd);
            let worktree = match params["worktreePath"].as_str() {
                Some(path) => Some(
                    project::resolve_root(&root, Some(path))?
                        .to_string_lossy()
                        .into_owned(),
                ),
                None => None,
            };
            let store = locked(&store)?;
            let summary = store.create(kind.id(), &cwd)?;
            let mut settings = session_loading::new_session_settings(
                store
                    .desktop_preferences()
                    .and_then(|preferences| preferences.session_defaults(kind.id(), &cwd)),
                model,
            );
            settings.access = access;
            settings.account = account;
            match mode.as_deref() {
                Some("plan") => {
                    settings.plan = true;
                }
                Some("orchestrator") => {
                    settings.orchestrator = true;
                    settings.orchestrator_enabled = true;
                    settings.operator_enabled = true;
                }
                _ => {}
            }
            if let Some(effort) = chosen_settings.remove("effort").or(effort) {
                settings.effort = Some(effort);
            }
            if let Some(fast) = chosen_settings.remove("fast") {
                settings.fast = fast == "true";
            }
            if let Some(thinking) = chosen_settings.remove("thinking") {
                settings.thinking = Some(thinking == "true");
            }
            settings.model_settings.extend(chosen_settings);
            settings.worktree_cwd = worktree;
            // A new worktree off HEAD is made on the first send, as automations do.
            settings.new_worktree = !is_chats_project(&cwd) && params["workspaceMode"] == "worktree";
            store.save_agent_settings(summary.id, &settings)?;
            Ok::<_, String>((summary, settings, attachments))
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                let result = result.map(|(summary, settings, attachments)| {
                    let id = summary.id;
                    this.mobile.started.insert(id);
                    this.add(summary, cx);
                    if let Some(view) = this.sessions.get(&id) {
                        view.update(cx, |v, cx| {
                            v.install_transfer(settings, None, cx);
                            v.mobile_submit(text, attachments, submit_mode, cx);
                        });
                    }
                    this.order.retain(|s| *s != id);
                    this.order.insert(0, id);
                    this.invalidate_chrome(cx);
                    this.persist(cx);
                    cx.notify();
                    json!({"sessionId": this.mobile_session_id(id)})
                });
                this.publish_mobile_catalog(cx);
                finish(this, request, result);
            });
        })
        .detach();
    }

    // MARK: notifications

    /// Sends a session's notice to paired phones: always a Mono's, and
    /// another's while a phone started its current turn, which its finish
    /// ends. Not while the desktop shows that session in front of the user.
    pub(super) fn notify_mobile(
        &mut self,
        summary: &Session,
        category: &str,
        body: &str,
        cx: &mut Context<Self>,
    ) {
        let id = summary.id;
        let lead_id = self.agent_lead(id);
        let keep_lead_alive = self
            .orchestration_summaries
            .get(&id)
            .is_some_and(|s| s.live);
        let from_phone = if category == "agentFinished" {
            if keep_lead_alive {
                self.mobile.started.contains(&id)
            } else {
                self.mobile.started.remove(&id)
            }
        } else {
            self.mobile.started.contains(&id)
                || lead_id.is_some_and(|lead| self.mobile.started.contains(&lead))
        };
        // A Mono's own chat, or one of its habit runs.
        let mono = self.monos.as_ref().and_then(|monos| {
            let mono = monos.read(cx).notification_mono(id)?;
            Some((mono.id.clone(), mono.label(), mono.session_id != Some(id)))
        });
        if self.mobile.host.is_none()
            || (mono.is_none() && !from_phone)
            || (self.window_active && self.notice_session_visible(id, cx))
        {
            return;
        }
        let body = delivery::clip_body(body);
        let notice = match mono {
            Some((mono, name, habit)) => notify::Notice {
                title: name,
                subtitle: None,
                body: if body.is_empty() {
                    "Sent you a message".into()
                } else {
                    body
                },
                // A habit run's question is in its own session, not the
                // Mono's chat: the phone opens it as it does a Mono's
                // sessions, in any project.
                data: if habit && self.session_summaries.contains_key(&id) {
                    let mut data = self.mobile_notice_session(summary, cx);
                    data["monoId"] = json!(mono);
                    data
                } else {
                    json!({"monoId": mono})
                },
            },
            None => {
                let (project, _) = self.mobile_notice_project(summary, cx);
                notify::Notice {
                    title: monocode_core::session_title::display_title(
                        &summary.title,
                        &summary.provider,
                    )
                    .to_owned(),
                    subtitle: Some(project),
                    body: if body.is_empty() {
                        "Finished".into()
                    } else {
                        body
                    },
                    data: self.mobile_notice_session(summary, cx),
                }
            }
        };
        // A Mono's own messages are their own category; its questions and
        // approvals are like any agent's.
        let category = if self
            .monos
            .as_ref()
            .is_some_and(|monos| monos.read(cx).notification_mono(id).is_some())
            && category != "agentInput"
        {
            "monoMessages"
        } else {
            category
        };
        self.send_mobile_notice(category, notice, cx);
    }

    /// The project a session's notice is filed under, by name and path.
    fn mobile_notice_project(&self, summary: &Session, cx: &App) -> (String, String) {
        let key = monocode_core::files::path_key(&summary.cwd);
        let path = self
            .mobile_projects(cx)
            .into_iter()
            .find(|path| monocode_core::files::path_key(path) == key)
            .unwrap_or_else(|| summary.cwd.clone());
        let label = if is_chats_project(&path) {
            "Chats".to_owned()
        } else {
            self.appearance(&path).label(&path)
        };
        (label, path)
    }

    /// Where a tap on a session's notice opens it on the phone.
    fn mobile_notice_session(&mut self, summary: &Session, cx: &App) -> Value {
        let (_, path) = self.mobile_notice_project(summary, cx);
        let mut data = json!({
            "projectId": project_id(&path),
            "sessionId": self.mobile_session_id(summary.id),
        });
        if let Some((lead_id, ..)) = self.agent_parent_info(summary.id) {
            data["leadId"] = json!(self.mobile_session_id(lead_id));
        }
        data
    }

    /// A turn the phone started ended with no finish to tell it of, as when
    /// it was stopped: the session's next turns are the desktop's again,
    /// except for an orchestrator lead that still has live child agents.
    pub(super) fn mobile_turn_ended(&mut self, id: i64) {
        if self
            .orchestration_summaries
            .get(&id)
            .is_some_and(|summary| summary.live)
        {
            return;
        }
        self.mobile.started.remove(&id);
    }

    /// Push newly blocked child-agent approvals and questions to paired phones
    /// (desktop `announcements.reconcile` skips `orchestration_worker` sessions).
    pub(super) fn sync_mobile_agent_notifications(
        &mut self,
        snapshots: &[crate::notifications::approvals::SessionInputs],
        cx: &mut Context<Self>,
    ) {
        let mut active: HashSet<(i64, String)> = HashSet::new();
        let mut to_notify: Vec<(Session, String)> = Vec::new();
        for session in snapshots.iter().filter(|s| s.orchestration_worker) {
            let Ok(id) = session.session_id.parse::<i64>() else {
                continue;
            };
            for input in &session.pending {
                let key = (id, input.request_id.clone());
                active.insert(key.clone());
                if self.mobile.announced_agent_requests.insert(key)
                    && let Some(summary) = self
                        .notification_chat(id, cx)
                        .map(|v| v.read(cx).summary.clone())
                        .or_else(|| self.session_summaries.get(&id).cloned())
                {
                    to_notify.push((summary, input.label.clone()));
                }
            }
        }
        self.mobile
            .announced_agent_requests
            .retain(|key| key.1 == "remote-blocked" || active.contains(key));
        for (summary, label) in to_notify {
            self.notify_mobile(&summary, "agentInput", &label, cx);
        }
    }

    /// Push blocked remote child agents whose chats are not currently open on
    /// desktop when their host-orchestrated lead is owned by a phone.
    pub(super) fn sync_remote_blocked_agent_notifications(
        &mut self,
        lead: i64,
        cx: &mut Context<Self>,
    ) {
        let blocked_agents: Vec<(i64, String)> = self
            .orchestration_summaries
            .get(&lead)
            .into_iter()
            .flat_map(|s| s.tasks.iter())
            .filter(|t| t.open() && t.status == "blocked")
            .filter_map(|t| {
                let agent_id = t.session?;
                if self.sessions.contains_key(&agent_id) {
                    return None;
                }
                Some((agent_id, t.name.clone()))
            })
            .collect();
        let lead_agents: HashSet<i64> = self
            .orchestration_summaries
            .get(&lead)
            .into_iter()
            .flat_map(|s| s.tasks.iter())
            .filter_map(|t| t.session)
            .collect();
        let blocked_set: HashSet<i64> = blocked_agents.iter().map(|(id, _)| *id).collect();
        self.mobile.announced_agent_requests.retain(|(id, key)| {
            !(key == "remote-blocked" && lead_agents.contains(id) && !blocked_set.contains(id))
        });
        for (agent_id, name) in blocked_agents {
            let key = (agent_id, "remote-blocked".to_owned());
            if self.mobile.announced_agent_requests.insert(key)
                && let Some(summary) = self.session_summaries.get(&agent_id).cloned()
            {
                let label = format!("{name} is waiting for approval");
                self.notify_mobile(&summary, "agentInput", &label, cx);
            }
        }
    }

    /// A Mono's report, posted to its chat on its own.
    pub(super) fn notify_mobile_post(&mut self, session: i64, body: &str, cx: &mut Context<Self>) {
        if let Some(view) = self.notification_chat(session, cx) {
            let summary = view.read(cx).summary.clone();
            self.notify_mobile(&summary, "monoMessages", body, cx);
        }
    }

    fn send_mobile_notice(&self, category: &str, notice: notify::Notice, cx: &App) {
        let Some(host) = self.mobile.host.clone() else {
            return;
        };
        let tokens = host.push_tokens(category);
        if tokens.is_empty() {
            return;
        }
        cx.background_executor()
            .spawn(async move {
                match notify::send(&tokens, &notice) {
                    Ok(gone) if !gone.is_empty() => {
                        let _ = host.forget_push_tokens(&gone);
                    }
                    Ok(_) => {}
                    Err(error) => eprintln!("Mobile notification not sent: {error}"),
                }
            })
            .detach();
    }

    /// The account a new session uses: the phone's pick, checked against the
    /// final provider, else the project's selection.
    fn mobile_account(
        &self,
        kind: Kind,
        cwd: &str,
        params: &Value,
        cx: &App,
    ) -> Result<monocode_core::accounts::Profile, String> {
        let Some(center) = crate::accounts::get(cx) else {
            return Ok(Default::default());
        };
        let center = center.read(cx);
        let Some(id) = params.get("providerAccountId").filter(|v| !v.is_null()) else {
            return Ok(center.selected(kind, cwd));
        };
        if !monocode_core::accounts::supports_profiles(kind) {
            return Err("This provider does not support account switching".into());
        }
        match id.as_str() {
            Some(id) if center.book.exists(kind, id) => Ok(center.profile(id)),
            _ => Err(
                "Account is no longer available. Choose another account in the model picker."
                    .into(),
            ),
        }
    }

    /// Files a phone sent with a message, as `{ name, mimeType, data }` in
    /// base64, written where pasted files go and checked as attachments are.
    fn stage_mobile_attachments(
        &self,
        params: &Value,
        cx: &mut Context<Self>,
    ) -> Task<Result<Vec<PathBuf>, String>> {
        let value = params["attachments"].clone();
        let store = self.store.clone();
        cx.background_executor().spawn(async move {
            if value.is_null() {
                return Ok(Vec::new());
            }
            let items = value
                .as_array()
                .filter(|items| items.len() <= MAX_ATTACHMENTS)
                .ok_or(format!("Attach up to {MAX_ATTACHMENTS} files"))?;
            if items.is_empty() {
                return Ok(Vec::new());
            }
            let root = locked(&store)?
                .data_dir()
                .map(Path::to_path_buf)
                .unwrap_or_else(std::env::temp_dir)
                .join("attachments");
            std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
            let mut paths = Vec::new();
            for item in items {
                let name = item["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|name| !name.is_empty() && name.len() <= 255)
                    .ok_or("An attachment is missing its name")?;
                let data = item["data"]
                    .as_str()
                    .ok_or_else(|| format!("{name} has no contents"))?;
                use base64::Engine;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .map_err(|_| format!("{name} could not be read"))?;
                // Only the file name survives; a phone never picks the folder.
                let safe: String = Path::new(name)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "attachment".into())
                    .chars()
                    .map(|c| {
                        if c.is_control() || c == '/' || c == '\\' {
                            '_'
                        } else {
                            c
                        }
                    })
                    .collect();
                let path = root.join(format!("mobile-{}-{safe}", monocode_core::mono::new_id()));
                std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
                paths.push(path);
            }
            monocode_core::composer::validate_attachments(&paths)?;
            Ok(paths)
        })
    }

    // MARK: models and accounts

    /// What the phone's model sheet offers: each provider the desktop picker
    /// shows, their models and settings, the permission modes, the accounts,
    /// and what the conversation or a new session in the project runs with.
    fn mobile_models(&mut self, request: Request, cx: &mut Context<Self>) {
        let params = request.params.clone();
        let current = match string(&params, "conversationId") {
            Some(conversation) => self.mobile_target(&conversation, cx).and_then(|target| {
                let view = match &target {
                    Target::Session(id) => self.sessions.get(id).cloned(),
                    Target::Mono(mono) => {
                        self.monos.as_ref().and_then(|m| m.read(cx).open_chat(mono))
                    }
                };
                match view {
                    Some(view) => {
                        let v = view.read(cx);
                        Ok((
                            v.summary.cwd.clone(),
                            Kind::from_id(&v.summary.provider),
                            v.mobile_model().map(str::to_owned),
                            v.mobile_model_settings(),
                            v.settings.access,
                            Some(v.settings.account.id.clone()),
                        ))
                    }
                    None => match target {
                        Target::Session(id) => {
                            let summary = self
                                .session_summaries
                                .get(&id)
                                .ok_or("Session is no longer available")?;
                            let settings =
                                locked(&self.store)?.agent_settings(id)?.unwrap_or_default();
                            Ok((
                                summary.cwd.clone(),
                                Kind::from_id(&summary.provider),
                                settings.model.clone(),
                                mobile_settings_of(&settings),
                                settings.access,
                                Some(settings.account.id.clone()),
                            ))
                        }
                        // Not open here: what its saved conversation runs with.
                        Target::Mono(mono) => {
                            let id = self
                                .monos
                                .as_ref()
                                .and_then(|m| m.read(cx).roster.get(&mono)?.session_id)
                                .ok_or(
                                    "This conversation is still opening on desktop; try again",
                                )?;
                            let store = locked(&self.store)?;
                            let (cwd, provider) = match self.session_summaries.get(&id) {
                                Some(summary) => (summary.cwd.clone(), summary.provider.clone()),
                                None => store
                                    .sessions()?
                                    .into_iter()
                                    .find(|s| s.id == id)
                                    .map(|s| (s.cwd, s.provider))
                                    .ok_or("Session is no longer available")?,
                            };
                            let settings = store.agent_settings(id)?.unwrap_or_default();
                            Ok((
                                cwd,
                                Kind::from_id(&provider),
                                settings.model.clone(),
                                mobile_settings_of(&settings),
                                settings.access,
                                Some(settings.account.id.clone()),
                            ))
                        }
                    },
                }
            }),
            None => self
                .mobile_project_path(&string(&params, "projectId").unwrap_or_default(), cx)
                .map(|cwd| {
                    let (kind, model, access) = self.mobile_defaults(&cwd, cx);
                    let mut settings = HashMap::new();
                    if let Some(effort) = crate::conversation::preferred_effort(kind.id(), cx) {
                        settings.insert("effort".into(), effort);
                    }
                    (cwd, kind, model, settings, access, None)
                }),
        };
        let (cwd, kind, model, settings, access, account) = match current {
            Ok(current) => current,
            Err(error) => return request.reply(Err(error)),
        };
        let hidden = hidden_providers(&self.workspace.preferences, &cwd);
        let center = crate::accounts::get(cx).map(|c| c.read(cx));
        let account_kinds = [Kind::Claude, Kind::Codex, Kind::Antigravity];
        let accounts: Vec<Value> = center
            .map(|center| {
                account_kinds
                    .iter()
                    .flat_map(|kind| center.book.list(*kind))
                    .map(|a| {
                        let mut value =
                            json!({"id": a.id, "provider": a.provider, "label": a.label});
                        if a.id == monocode_core::accounts::DEFAULT {
                            value["isDefault"] = json!(true);
                        }
                        value
                    })
                    .collect()
            })
            .unwrap_or_default();
        let selected: serde_json::Map<String, Value> = account_kinds
            .iter()
            .map(|k| {
                (
                    k.id().to_owned(),
                    json!(
                        center
                            .map(|c| c.book.selected(*k, &cwd))
                            .unwrap_or_default()
                    ),
                )
            })
            .collect();
        let profiles: Vec<(Kind, monocode_core::accounts::Profile)> = Kind::ALL
            .into_iter()
            .map(|k| {
                let profile = center.map(|c| c.selected(k, &cwd)).unwrap_or_default();
                (k, profile)
            })
            .collect();
        let account = account.filter(|_| monocode_core::accounts::supports_profiles(kind));
        let work = cx.background_executor().spawn(async move {
            let mut current_model = mobile_catalog::model_id(kind, model.as_deref());
            let mut settings = settings;
            let (harnesses, models) = if cwd.starts_with("remote://") {
                let remote = monocode_core::catalog::cached_remote_catalog(&cwd)
                    .or_else(|| monocode_core::catalog::remote_catalog(&cwd).ok());
                if let Some(catalog) = remote {
                    let harnesses: Vec<Kind> = catalog
                        .providers
                        .into_iter()
                        .filter(|k| !hidden.iter().any(|h| h == k.id()))
                        .collect();
                    let models: Vec<Value> = harnesses
                        .iter()
                        .flat_map(|k| {
                            let rows = catalog.models.get(k).cloned().unwrap_or_default();
                            if *k == kind {
                                current_model = mobile_catalog::current_model_id(
                                    kind,
                                    model.as_deref(),
                                    &rows,
                                );
                                normalize_mobile_effort(
                                    kind,
                                    model.as_deref(),
                                    &rows,
                                    &mut settings,
                                );
                            }
                            rows.into_iter().map(move |m| catalog_model(*k, m))
                        })
                        .collect();
                    (harnesses, models)
                } else {
                    (Vec::new(), Vec::new())
                }
            } else {
                let candidates: Vec<(Kind, monocode_core::accounts::Profile)> = profiles
                    .into_iter()
                    .filter(|(k, _)| !hidden.iter().any(|h| h == k.id()))
                    .collect();
                let discovered = discover_local_mobile_models(
                    &candidates,
                    |k| monocode_core::provider::resolve(k).is_some(),
                    |k, profile| monocode_core::catalog::models_for(k, profile).unwrap_or_default(),
                );
                let harnesses: Vec<Kind> = discovered.iter().map(|(k, _)| *k).collect();
                let models: Vec<Value> = discovered
                    .into_iter()
                    .flat_map(|(k, rows)| {
                        if k == kind {
                            current_model =
                                mobile_catalog::current_model_id(kind, model.as_deref(), &rows);
                            normalize_mobile_effort(kind, model.as_deref(), &rows, &mut settings);
                        }
                        rows.into_iter().map(move |m| catalog_model(k, m))
                    })
                    .collect();
                (harnesses, models)
            };
            let mut current = json!({
                "harness": kind.id(),
                "model": current_model,
                "modelSettings": settings,
                "runtimeMode": access.id(),
            });
            if let Some(account) = account {
                current["providerAccountId"] = json!(account);
            }
            json!({
                "harnesses": harnesses.iter().map(|k| json!({"id": k.id(), "label": k.label()})).collect::<Vec<_>>(),
                "models": models,
                "runtimeModes": crate::conversation::mobile_access_modes()
                    .map(|(id, label, hint)| json!({"id": id, "label": label, "hint": hint}))
                    .collect::<Vec<_>>(),
                "accounts": accounts,
                "selectedAccounts": selected,
                "usage": true,
                "current": current,
            })
        });
        cx.spawn(async move |_, _| request.reply(Ok(work.await)))
            .detach();
    }

    /// The desktop footer's usage windows for a provider's accounts, from the
    /// same cache; only an explicit refresh probes again.
    /// A document a Mono wrote, for the phone's reader: only one a Mono's
    /// chat lists, read from the store when the roster has no body for it.
    fn mobile_document(&mut self, request: Request, cx: &mut Context<Self>) {
        let id = string(&request.params, "documentId").unwrap_or_default();
        let listed = self.monos.as_ref().and_then(|monos| {
            monos.read(cx).roster.monos.iter().find_map(|mono| {
                let document = mono.documents.iter().find(|d| d.id == id);
                (document.is_some() || mono.desktop_document_ids.contains(&id))
                    .then(|| document.cloned())
            })
        });
        let Some(document) = listed else {
            return request.reply(Err("This document is no longer available".into()));
        };
        // A visual runs here and goes as its rendered tree, which the phone
        // draws with the same dither; its source stays on the desktop.
        let reply = |document: monocode_core::mono::Document| {
            let mut value =
                json!({"title": document.title, "kind": document.kind, "body": document.body});
            if document.kind == "visual" {
                match visual_tree(&document.body) {
                    Ok(tree) => value["tree"] = tree,
                    Err(error) => value["treeError"] = json!(error),
                }
            }
            value
        };
        if let Some(document) = document.filter(|d| !d.body.is_empty()) {
            return request.reply(Ok(reply(document)));
        }
        let store = self.store.clone();
        let work = cx
            .background_executor()
            .spawn(async move { locked(&store)?.mono_document(&id) });
        cx.spawn(async move |_, _| {
            request.reply(work.await.and_then(|document| {
                document
                    .map(reply)
                    .ok_or_else(|| "This document is no longer available".into())
            }))
        })
        .detach();
    }

    /// A Mono's details for the phone's profile, or a change to its look.
    fn mobile_mono(&mut self, request: Request, cx: &mut Context<Self>) {
        let id = string(&request.params, "monoId").unwrap_or_default();
        let Some(monos) = self.monos.clone() else {
            return request.reply(Err("Mono is no longer available".into()));
        };
        let result = if request.method == "mono.create" {
            let result = monos.update(cx, |monos, cx| monos.mobile_create(cx));
            if result.is_ok() {
                self.publish_mobile_catalog(cx);
            }
            result
        } else if matches!(request.method.as_str(), "mono.reset" | "mono.delete") {
            let reset = request.method == "mono.reset";
            let result = monos.update(cx, |monos, cx| {
                if reset {
                    monos.mobile_reset(&id, cx)
                } else {
                    monos.mobile_delete(&id, cx)
                }
            });
            if result.is_ok() {
                self.publish_mobile_catalog(cx);
                // A reset chat is a new one: phones watching it follow it now.
                self.push_mobile_watches(cx);
            }
            result
        } else if request.method == "mono.update" {
            // Projects come as the phone's IDs; the roster keeps paths.
            let mut params = request.params.clone();
            if let Some(add) = string(&request.params, "addProject") {
                match self.resolve_mono_add_project(&add, cx) {
                    Ok(path) => params["addPath"] = json!(path),
                    Err(error) => return request.reply(Err(error)),
                }
            }
            if let Some(remove) = string(&request.params, "removeProject") {
                let paths: Vec<String> = monos
                    .read(cx)
                    .roster
                    .get(&id)
                    .map(|mono| {
                        mono.projects
                            .iter()
                            .filter(|p| project_id(p) == remove)
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                params["removePaths"] = json!(paths);
            }
            let result = monos.update(cx, |monos, cx| monos.mobile_update(&id, &params, cx));
            // The phone's drawer and header show the new look at once.
            if result.is_ok() {
                self.publish_mobile_catalog(cx);
            }
            result
        } else {
            let views = self.mono_session_views(cx);
            monos.update(cx, |monos, cx| monos.mobile_profile(&id, &views, cx))
        };
        request.reply(result);
    }

    /// A Mono's soul or memory for the phone to read, or its edit to save.
    fn mobile_mono_file(&mut self, request: Request, cx: &mut Context<Self>) {
        let id = string(&request.params, "monoId").unwrap_or_default();
        let Some(monos) = self.monos.clone() else {
            return request.reply(Err("Mono is no longer available".into()));
        };
        let work = monos.update(cx, |monos, cx| monos.mobile_file(&id, &request.params, cx));
        cx.spawn(async move |_, _| request.reply(work.await))
            .detach();
    }

    fn mobile_usage(&mut self, request: Request, cx: &mut Context<Self>) {
        let Some(kind) = request.params["provider"]
            .as_str()
            .and_then(usage_provider_kind)
        else {
            return request.reply(Err(
                "Usage is not available for this provider".into(),
            ));
        };
        let Some(center) = crate::accounts::get(cx) else {
            return request.reply(Ok(json!({"accounts": {}})));
        };
        let refresh = request.params["refresh"] == true;
        let project_cwd = string(&request.params, "projectId")
            .and_then(|pid| self.mobile_project_path(&pid, cx).ok());
        let model = request.params["model"]
            .as_str()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                project_cwd
                    .as_deref()
                    .and_then(|cwd| self.workspace.preferences.project_providers.get(cwd))
                    .and_then(|p| p.models.get(kind.id()))
                    .or_else(|| self.workspace.preferences.default_models.get(kind.id()))
                    .cloned()
            });
        let mut accounts: Vec<String> = center
            .read(cx)
            .book
            .list(kind)
            .into_iter()
            .map(|a| a.id)
            .collect();
        if accounts.is_empty() {
            accounts.push(monocode_core::accounts::DEFAULT.to_owned());
        }
        center.update(cx, |center, cx| {
            for id in &accounts {
                let key = crate::accounts::Key::new(kind, center.profile(id), model.as_deref());
                center.refresh(key, refresh, cx);
            }
        });
        let show_remaining = self.workspace.preferences.show_remaining_usage;
        let should_wait = mobile_usage_needs_wait(
            center.read(cx),
            kind,
            &accounts,
            model.as_deref(),
            refresh,
        );
        if !should_wait {
            let result = build_mobile_usage_response(
                center.read(cx),
                kind,
                &accounts,
                model.as_deref(),
                show_remaining,
            );
            return request.reply(Ok(result));
        }
        cx.spawn(async move |_, cx| {
            // Wait for probes in flight, covering CLI probes up to their 15s timeout.
            // When `refresh == false`, only wait for cold accounts with no cached
            // snapshot yet so stale-while-revalidate returns immediately.
            for _ in 0..80 {
                let waiting = cx.update(|cx| {
                    mobile_usage_needs_wait(
                        center.read(cx),
                        kind,
                        &accounts,
                        model.as_deref(),
                        refresh,
                    )
                });
                if !waiting {
                    break;
                }
                cx.background_executor().timer(Duration::from_millis(200)).await;
            }
            let result = cx.update(|cx| {
                build_mobile_usage_response(
                    center.read(cx),
                    kind,
                    &accounts,
                    model.as_deref(),
                    show_remaining,
                )
            });
            request.reply(Ok(result));
        })
        .detach();
    }
}

/// Resolves and loads model catalogs for candidate providers in parallel while
/// preserving the exact input order for both harnesses and models.
fn discover_local_mobile_models<R, M>(
    candidates: &[(Kind, monocode_core::accounts::Profile)],
    resolve: R,
    models_for: M,
) -> Vec<(Kind, Vec<monocode_core::catalog::Model>)>
where
    R: Fn(Kind) -> bool + Sync,
    M: Fn(Kind, &monocode_core::accounts::Profile) -> Vec<monocode_core::catalog::Model> + Sync,
{
    if candidates.len() <= 1 {
        return candidates
            .iter()
            .filter_map(|(k, profile)| resolve(*k).then(|| (*k, models_for(*k, profile))))
            .collect();
    }
    std::thread::scope(|scope| {
        let handles: Vec<_> = candidates
            .iter()
            .map(|(k, profile)| {
                let k = *k;
                let resolve = &resolve;
                let models_for = &models_for;
                scope.spawn(move || resolve(k).then(|| (k, models_for(k, profile))))
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|handle| handle.join().ok().flatten())
            .collect()
    })
}

/// Whether `mobile_usage` should block in its poll loop for an account's probe.
/// On explicit refresh, wait for any in-flight fetch to finish. On passive reads
/// (`refresh == false`), return cached snapshots immediately while background
/// refreshes continue, waiting only for completely cold accounts with no snapshot.
fn should_wait_for_usage_probe(state: Option<&crate::accounts::Cached>, refresh: bool) -> bool {
    state.is_some_and(|state| state.fetching && (refresh || state.snapshot.is_none()))
}

fn mobile_usage_needs_wait(
    center: &crate::accounts::Accounts,
    kind: Kind,
    accounts: &[String],
    model: Option<&str>,
    refresh: bool,
) -> bool {
    accounts.iter().any(|id| {
        let key = crate::accounts::Key::new(kind, center.profile(id), model);
        should_wait_for_usage_probe(center.usage.get(&key), refresh)
    })
}

fn build_mobile_usage_response(
    center: &crate::accounts::Accounts,
    kind: Kind,
    accounts: &[String],
    model: Option<&str>,
    show_remaining: bool,
) -> Value {
    let now = monocode_core::usage::now_ms();
    let snapshots: serde_json::Map<String, Value> = accounts
        .iter()
        .map(|id| {
            let key = crate::accounts::Key::new(kind, center.profile(id), model);
            let state = center.usage.get(&key);
            let status = center.status_for(&key);
            let snapshot = state.and_then(|s| s.snapshot.as_ref());
            let meters = snapshot
                .map(|s| serialize_usage_meters(&s.windows, now, show_remaining))
                .unwrap_or_default();
            let mut entry = json!({
                "status": {
                    "tone": tone_id(status.tone),
                    "label": status.label,
                    "detail": status.detail,
                },
                "updatedAt": snapshot.map_or(0, |s| s.updated_at),
                "stale": state.is_none_or(|s| s.fetching || s.error.is_some()),
                "meters": meters,
            });
            if let Some(groups) = snapshot
                .filter(|s| !s.groups.is_empty())
                .map(|s| serialize_usage_groups(&s.groups, now, show_remaining))
            {
                entry["groups"] = json!(groups);
            }
            (id.clone(), entry)
        })
        .collect();
    json!({"accounts": snapshots})
}

fn usage_provider_kind(provider: &str) -> Option<Kind> {
    match provider {
        "claude" => Some(Kind::Claude),
        "codex" => Some(Kind::Codex),
        "antigravity" => Some(Kind::Antigravity),
        "pi" => Some(Kind::Pi),
        "opencode" => Some(Kind::OpenCode),
        "devin" => Some(Kind::Devin),
        "hermes" => Some(Kind::Hermes),
        _ => None,
    }
}

fn serialize_usage_meters(
    windows: &[monocode_core::usage::Window],
    now: i64,
    show_remaining: bool,
) -> Vec<Value> {
    windows
        .iter()
        .filter_map(|window| {
            let title = match window.minutes {
                300 => "5h".to_owned(),
                1_440 => "Daily".to_owned(),
                10_080 => "Weekly".to_owned(),
                43_200 => "Monthly".to_owned(),
                m if m > 0 => window.label(),
                _ => return None,
            };
            let used = window.used_percent.clamp(0., 100.);
            let percent = if show_remaining { 100. - used } else { used };
            let reset = match window.resets_at {
                None => window.label(),
                Some(at) if at <= now => "reset due".into(),
                Some(at) => format!("Resets in {}", monocode_core::usage::duration(at - now)),
            };
            Some(json!({
                "title": title,
                "usedPercent": used,
                "percent": percent,
                "label": format!("{percent:.0}% {}", if show_remaining { "left" } else { "used" }),
                "reset": reset,
            }))
        })
        .collect()
}

fn serialize_usage_groups(
    groups: &[monocode_core::usage::WindowGroup],
    now: i64,
    show_remaining: bool,
) -> Vec<Value> {
    groups
        .iter()
        .map(|group| {
            json!({
                "name": group.name,
                "models": group.models,
                "meters": serialize_usage_meters(&group.windows, now, show_remaining),
            })
        })
        .collect()
}

fn tone_id(tone: Tone) -> &'static str {
    match tone {
        Tone::Ready => "ready",
        Tone::Low => "low",
        Tone::Exhausted => "exhausted",
        Tone::Checking => "checking",
        _ => "unknown",
    }
}

/// An older page's turn ID, `p{cursor}t{row}`: its page's store cursor and
/// the row its turn starts at.
fn page_turn(id: &str) -> Option<(i64, usize)> {
    let (cursor, row) = id.strip_prefix('p')?.split_once('t')?;
    Some((cursor.parse().ok()?, row.parse().ok()?))
}

/// See `Shell::mobile_older_page`. Before a page's first turn it reads the
/// page before that one.
fn older_page(
    store: &monocode_core::store::Store,
    session: i64,
    mut cursor: i64,
    before: Option<usize>,
    limit: usize,
    mut look: PageLook,
) -> Result<Value, String> {
    if look.harness.is_empty()
        && let Some(saved) = store.sessions()?.into_iter().find(|s| s.id == session)
    {
        look.harness = saved.provider;
        look.cwd = saved.cwd;
    }
    let mut page = store.load_before(session, cursor, false)?;
    let mut before = before.map(|row| format!("t{row}"));
    loop {
        // The page's turns, or None when the turn asked for is its first.
        let turns = {
            let snapshot = Snapshot {
                rows: &page.rows,
                turns: &page.turns,
                cwd: &look.cwd,
                harness: &look.harness,
                model: look.model.clone(),
                busy: false,
                waiting: None,
                mono: look.mono.clone(),
                pending: Vec::new(),
                launches: &look.launches,
                question: Value::Null,
                history: page.before,
                usage_limit: Value::Null,
            };
            let source = snapshot.source();
            let ids = turns::turn_ids(&source);
            let end = match &before {
                Some(id) => ids
                    .iter()
                    .position(|turn| turn == id)
                    .ok_or("This part of the conversation is no longer available")?,
                None => ids.len(),
            };
            let start = end.saturating_sub(limit);
            (end > 0).then(|| (start, turns::build(&source, start..end)))
        };
        let Some((start, mut built)) = turns else {
            // Before this page's first turn: the page above it, if any.
            let Some(above) = page.before else {
                return Ok(json!({"turns": [], "older": false}));
            };
            cursor = above;
            page = store.load_before(session, cursor, false)?;
            before = None;
            continue;
        };
        for turn in &mut built {
            let id = turn["id"].as_str().map(|id| format!("p{cursor}{id}"));
            if let Some(id) = id {
                turn["id"] = json!(id);
            }
        }
        return Ok(json!({"turns": built, "older": start > 0 || page.before.is_some()}));
    }
}

fn saved_snapshot(saved: &Saved) -> Snapshot<'_> {
    let busy = saved.remote_mark.is_some_and(|(running, _)| running);
    let waiting = saved
        .remote_mark
        .and_then(|(_, waiting)| waiting.then_some("Waiting for approval"));
    Snapshot {
        usage_limit: crate::conversation::mobile_usage_state(
            saved.id,
            &saved.harness,
            saved.settings.model.as_deref(),
            &saved.settings,
            saved.settings.usage_limit.as_ref(),
            busy,
            saved.cwd.starts_with("remote://"),
        ),
        rows: &saved.rows,
        turns: &saved.settings.turns,
        cwd: &saved.cwd,
        harness: &saved.harness,
        model: saved.settings.model.clone(),
        busy,
        waiting,
        mono: saved.mono.clone(),
        pending: Vec::new(),
        launches: &saved.launches,
        question: Value::Null,
        history: saved.history,
    }
}

fn normalize_agent_status(raw: &str) -> &'static str {
    match raw {
        "queued" | "starting" => "queued",
        "running" | "working" => "running",
        "blocked" => "blocked",
        "completed" | "idle" | "finished" => "completed",
        "failed" | "usage_limited" => "failed",
        "stopped" => "stopped",
        "closed" => "closed",
        _ => "completed",
    }
}

#[allow(clippy::too_many_arguments)]
fn assemble_mobile_catalog(
    projects: Vec<Value>,
    entries: Vec<CatalogEntry>,
    agent_entries: Vec<AgentCatalogEntry>,
    orchestrations: &HashMap<i64, CatalogOrchestration>,
    ids: &HashMap<i64, String>,
    saved: &HashMap<i64, monocode_core::store::MobileSessionMetadata>,
    monos: Vec<(monocode_core::mono::Mono, Option<Value>)>,
    previews: &HashMap<i64, MonoPreview>,
) -> Value {
    let mut branches = HashMap::new();
    let projects: Vec<_> = projects
        .into_iter()
        .map(|mut project| {
            let cwd = project["path"].as_str().unwrap_or_default().to_owned();
            project["branch"] = if is_chats_project(&cwd) {
                json!("")
            } else {
                json!(mobile_catalog::checkout_branch(&cwd, &mut branches))
            };
            project
        })
        .collect();
    let mut sessions = Vec::new();
    for entry in entries {
        let Some(id) = ids.get(&entry.id) else {
            continue;
        };
        let mut metadata = mobile_catalog::metadata(
            saved.get(&entry.id).unwrap_or(&Default::default()),
            entry.live.as_ref(),
        );
        let is_chats = is_chats_project(&entry.summary.cwd);
        let branch = if is_chats {
            metadata.branch = None;
            metadata.worktree_cwd = None;
            String::new()
        } else if !metadata.worktree_removed
            && metadata
                .branch
                .as_ref()
                .is_none_or(|branch| branch.is_empty())
        {
            let checkout_cwd = metadata
                .worktree_cwd
                .as_deref()
                .unwrap_or(&entry.summary.cwd);
            if is_chats_project(checkout_cwd) {
                String::new()
            } else {
                mobile_catalog::checkout_branch(checkout_cwd, &mut branches)
            }
        } else {
            String::new()
        };
        let mut card = mobile_catalog::session(
            &entry.summary,
            id,
            &entry.project,
            &metadata,
            entry.live.as_ref(),
            &branch,
        );
        mobile_catalog::apply_remote_mark(&mut card, entry.live.as_ref(), entry.remote_mark);
        if let Some(orch) = orchestrations.get(&entry.id) {
            card["orchestration"] = build_orchestration_json(orch, ids, Some(saved), is_chats);
        }
        sessions.push(card);
    }
    sessions.sort_by_key(|s| std::cmp::Reverse(s["updatedAt"].as_u64()));
    let mut agent_sessions = Vec::new();
    for agent in agent_entries {
        let (Some(id), Some(lead_id)) = (ids.get(&agent.id), ids.get(&agent.lead_id)) else {
            continue;
        };
        let mut metadata = mobile_catalog::metadata(
            saved.get(&agent.id).unwrap_or(&Default::default()),
            agent.live.as_ref(),
        );
        let branch = if is_chats_project(&agent.summary.cwd) {
            metadata.branch = None;
            metadata.worktree_cwd = None;
            String::new()
        } else if !metadata.worktree_removed
            && metadata
                .branch
                .as_ref()
                .is_none_or(|branch| branch.is_empty())
        {
            let checkout_cwd = metadata
                .worktree_cwd
                .as_deref()
                .unwrap_or(&agent.summary.cwd);
            if is_chats_project(checkout_cwd) {
                String::new()
            } else {
                mobile_catalog::checkout_branch(checkout_cwd, &mut branches)
            }
        } else {
            String::new()
        };
        let mut card = mobile_catalog::session(
            &agent.summary,
            id,
            &agent.project,
            &metadata,
            agent.live.as_ref(),
            &branch,
        );
        mobile_catalog::apply_remote_mark(&mut card, agent.live.as_ref(), agent.remote_mark);
        let mut parent = json!({
            "sessionId": lead_id,
            "name": agent.name,
        });
        if let Some(title) = agent.lead_title {
            parent["title"] = json!(title);
        }
        card["agentOf"] = parent;
        agent_sessions.push(card);
    }
    agent_sessions.sort_by_key(|s| std::cmp::Reverse(s["updatedAt"].as_u64()));
    let monos: Vec<Value> = monos
        .into_iter()
        .map(|(mono, live)| {
            let mut value = json!({
                "id": mono.id,
                "name": mono.label(),
                "mascot": mono.mascot,
                "color": hex(mono.color),
                "projectIds": mono.projects.iter().map(|p| project_id(p)).collect::<Vec<_>>(),
                "unread": 0,
                "status": "idle",
                "busy": false,
                "live": live.is_some(),
                "lastMessage": "",
                "lastActiveAt": 0,
            });
            if let Some(session) = mono.session_id.and_then(|id| ids.get(&id)) {
                value["sessionId"] = json!(session);
            }
            if let Some(subsessions) = &mono.subsessions {
                value["subsessions"] = json!(subsessions);
            }
            if let Some(preview) = mono.session_id.and_then(|id| previews.get(&id)) {
                value["lastMessage"] = preview.text.clone();
                value["lastActiveAt"] = json!(preview.updated_at);
            }
            if let Some(live) = live {
                for (key, field) in live.as_object().into_iter().flatten() {
                    if !field.is_null() {
                        value[key] = field.clone();
                    }
                }
            }
            value
        })
        .collect();
    // `monoTools`: this desktop answers the phone's Mono profile,
    // editing, reset, delete and create; the older app doesn't,
    // and its phones hide them. `push`: it notifies phones through
    // Expo, so they no longer post their own alerts. `monoFiles`:
    // it reads and saves a Mono's soul and memory for the phone.
    // `approvals`, `orchestration`, `orchestratorModes`: unified
    // mobile wire contract for approvals and multi-agent control.
    json!({
        "projects": projects,
        "monos": monos,
        "sessions": sessions,
        "agentSessions": agent_sessions,
        "monoTools": true,
        "push": true,
        "monoFiles": true,
        "approvals": true,
        "orchestration": true,
        "orchestratorModes": true,
    })
}

fn build_orchestration_json(
    info: &CatalogOrchestration,
    ids: &HashMap<i64, String>,
    saved: Option<&HashMap<i64, monocode_core::store::MobileSessionMetadata>>,
    hide_branch: bool,
) -> Value {
    let mut agents = Vec::with_capacity(info.tasks.len());
    let mut running_count = 0usize;
    let mut blocked_count = 0usize;
    let mut failed_count = 0usize;
    for task in &info.tasks {
        let status = normalize_agent_status(&task.status);
        if status != "closed" {
            match status {
                "queued" | "running" => running_count += 1,
                "blocked" => blocked_count += 1,
                "failed" => failed_count += 1,
                _ => {}
            }
        }
        let kind = Kind::from_id(&task.harness);
        let saved_meta = task
            .session
            .and_then(|sid| saved.and_then(|map| map.get(&sid)));
        let raw_model = task
            .model
            .as_deref()
            .filter(|m| !m.is_empty())
            .or_else(|| saved_meta.and_then(|m| m.model.as_deref()));
        let hide_task_branch = hide_branch || info.is_chats || task.is_chats;
        let branch = if hide_task_branch {
            None
        } else {
            task.branch
                .as_deref()
                .filter(|b| !b.is_empty())
                .or_else(|| {
                    saved_meta
                        .filter(|m| !m.worktree_removed)
                        .and_then(|m| m.branch.as_deref())
                        .filter(|b| !b.is_empty())
                })
        };
        let mut entry = json!({
            "name": task.name,
            "title": task.title,
            "harness": task.harness,
            "status": status,
        });
        if let Some(wire_id) = task.session.and_then(|sid| ids.get(&sid)) {
            entry["sessionId"] = json!(wire_id);
        }
        if let Some(model) = raw_model {
            entry["model"] = json!(mobile_catalog::model_id(kind, Some(model)));
            entry["modelName"] = json!(pickers::cached_model_name(kind, Some(model)).to_string());
        }
        if let Some(branch) = branch {
            entry["branch"] = json!(branch);
        }
        if let Some(outcome) = task.outcome.as_deref().filter(|o| !o.is_empty()) {
            entry["outcome"] = json!(normalize_agent_status(outcome));
        }
        if let Some(waiting) = task.waiting {
            entry["waiting"] = json!(waiting);
        }
        if let Some(updated_at) = task.updated_at {
            entry["updatedAt"] = json!(updated_at);
        }
        agents.push(entry);
    }
    let live = info.live || running_count > 0 || blocked_count > 0;
    json!({
        "enabled": info.enabled,
        "live": live,
        "driver": info.driver,
        "agents": agents,
        "runningCount": running_count,
        "blockedCount": blocked_count,
        "failedCount": failed_count,
    })
}

fn parse_mobile_mode(params: &Value) -> Result<Option<String>, String> {
    match params.get("mode").filter(|v| !v.is_null()) {
        None => Ok(None),
        Some(value) => match value.as_str() {
            Some(mode @ ("default" | "plan" | "orchestrator")) => Ok(Some(mode.to_owned())),
            _ => Err("Choose default, plan, or orchestrator mode".into()),
        },
    }
}

fn parse_agents_policy(params: &Value) -> Result<bool, String> {
    match params.get("agents").filter(|v| !v.is_null()) {
        None => Ok(true),
        Some(value) => match value.as_str() {
            Some("stop") => Ok(true),
            Some("keep") => Ok(false),
            _ => Err("Choose stop or keep for agents".into()),
        },
    }
}

fn message_text(params: &Value) -> Result<String, String> {
    let text = params["text"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_owned();
    let attached = params["attachments"]
        .as_array()
        .is_some_and(|a| !a.is_empty());
    if (text.is_empty() && !attached) || text.len() > MAX_MESSAGE {
        return Err("Enter a message under 100,000 characters".into());
    }
    Ok(text)
}

/// A model sheet's settings, keeping only well-formed ones.
fn model_settings(params: &Value) -> HashMap<String, String> {
    params["modelSettings"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| {
            let value = value.as_str()?;
            (key.len() <= 64 && value.len() <= 64).then(|| (key.clone(), value.to_owned()))
        })
        .collect()
}

fn mobile_settings_of(settings: &Settings) -> HashMap<String, String> {
    let mut values = settings.model_settings.clone();
    if let Some(effort) = &settings.effort {
        values.retain(|key, _| !monocode_core::catalog::is_effort_key(key));
        values.insert("effort".into(), effort.clone());
    }
    values.insert("fast".into(), settings.fast.to_string());
    if let Some(thinking) = settings.thinking {
        values.insert("thinking".into(), thinking.to_string());
    }
    values
}

/// Align the phone's reported effort with the active catalog model's supported
/// levels (snapping unsupported levels to the nearest choice, or clearing for
/// effort-less models such as Antigravity Orchestrators).
fn normalize_mobile_effort(
    kind: Kind,
    model_id: Option<&str>,
    rows: &[monocode_core::catalog::Model],
    settings: &mut HashMap<String, String>,
) {
    use monocode_core::catalog;
    let Some(model) = catalog::selected_model(rows, model_id) else {
        return;
    };
    if model.efforts.is_empty() {
        if !catalog::has_effort_control(model) {
            settings.retain(|key, _| !catalog::is_effort_key(key));
        }
        return;
    }
    let Some(effort) = settings.get("effort") else {
        return;
    };
    if model.efforts.contains(effort) {
        return;
    }
    let nearest = catalog::model_effort(kind, effort, model).map(str::to_owned);
    settings.retain(|key, _| !catalog::is_effort_key(key));
    if let Some(nearest) = nearest {
        settings.insert("effort".into(), nearest);
    }
}

/// A catalog model as the phone's model sheet lists it, with its settings.
fn catalog_model(kind: Kind, model: monocode_core::catalog::Model) -> Value {
    let toggle = |id: &str, label: &str| {
        json!({
            "id": id, "label": label, "kind": "toggle", "value": "false",
            "options": [{"value": "true", "label": "On"}, {"value": "false", "label": "Off"}],
        })
    };
    let mut settings = Vec::new();
    if !model.efforts.is_empty() {
        settings.push(json!({
            "id": "effort",
            "label": "Reasoning",
            "kind": "select",
            "value": model.default_effort.clone().or_else(|| model.efforts.first().cloned()).unwrap_or_default(),
            "options": model.efforts.iter().map(|e| json!({"value": e, "label": crate::conversation::effort_name(e)})).collect::<Vec<_>>(),
        }));
    }
    if model.fast {
        settings.push(toggle("fast", "Fast"));
    }
    if model.thinking {
        settings.push(toggle("thinking", "Thinking"));
    }
    for control in &model.controls {
        let is_toggle = control.choices.len() == 2
            && control
                .choices
                .iter()
                .all(|(value, _)| value == "true" || value == "false");
        settings.push(json!({
            "id": control.id,
            "label": control.name,
            "kind": if is_toggle { "toggle" } else { "select" },
            "value": control.current,
            "options": control.choices.iter().map(|(value, label)| json!({"value": value, "label": label})).collect::<Vec<_>>(),
        }));
    }
    json!({
        "id": mobile_catalog::model_id(kind, Some(&model.id)),
        "harness": kind.id(),
        "name": pickers::model_display_name(kind, &model.id, &model.name).to_string(),
        "settings": settings,
    })
}

/// The model a provider picked by the phone starts with: project, then Settings.
fn explicit_model(prefs: &crate::settings::Preferences, cwd: &str, kind: Kind) -> Option<String> {
    new_chat_choice::NewChatChoice::explicit(prefs, cwd, kind)
        .model
        .and_then(|model| monocode_core::store::native_model(&model, kind.id()))
}

/// The model a phone-started session gets: the phone's own pick, else the
/// project then Settings model of an explicit provider, else the new-chat default.
fn start_model(
    prefs: &crate::settings::Preferences,
    cwd: &str,
    chosen: Option<Kind>,
    requested: Option<String>,
    default_model: Option<String>,
) -> Option<String> {
    match (chosen, requested) {
        (Some(kind), Some(model)) if model.len() <= 256 => {
            monocode_core::store::native_model(&model, kind.id())
        }
        (Some(kind), _) => explicit_model(prefs, cwd, kind),
        _ => default_model,
    }
}

/// Providers the phone's model sheet leaves out. Remote projects list them all,
/// as the desktop model picker does.
fn hidden_providers(prefs: &crate::settings::Preferences, cwd: &str) -> Vec<String> {
    if monocode_core::remote::parse_remote_path(cwd).is_some() {
        return Vec::new();
    }
    prefs.hidden_for(cwd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[gpui::test]
    fn mobile_catalog_matches_sidebar_visibility_for_saved_and_open_sessions(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, saved, blank) = super::super::tests::window(cx);
        window
            .update(cx, |shell, _, cx| {
                let paths = shell.mobile_projects(cx);
                let ids = |shell: &Shell, cx: &App| {
                    shell
                        .mobile_catalog_sessions(&paths, cx)
                        .into_iter()
                        .map(|entry| entry.id)
                        .collect::<Vec<_>>()
                };
                assert_eq!(
                    ids(shell, cx),
                    vec![saved],
                    "empty tabs must stay out of the phone's history"
                );
                let view = shell.sessions.remove(&saved).unwrap();
                let entries = shell.mobile_catalog_sessions(&paths, cx);
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].id, saved);
                assert!(
                    entries[0].live.is_none(),
                    "history must not need an open desktop view"
                );
                shell.sessions.insert(saved, view.clone());
                shell.sidebar_hidden_sessions.insert(saved);
                assert!(ids(shell, cx).is_empty());
                shell.sidebar_hidden_sessions.remove(&saved);
                view.update(cx, |chat, _| chat.summary.archived = true);
                assert!(ids(shell, cx).is_empty());
                shell.sessions[&blank].update(cx, |chat, _| chat.summary.has_messages = true);
                assert_eq!(
                    ids(shell, cx),
                    vec![blank],
                    "a real conversation with a default title is still history"
                );
            })
            .unwrap();
    }

    #[gpui::test]
    fn saved_and_live_usage_tokens_match_and_shell_routes_continuation_controls(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, id, _) = super::super::tests::window(cx);
        window
            .update(cx, |shell, _, cx| {
                shell.sessions[&id].update(cx, |v, cx| v.load(cx))
            })
            .unwrap();
        cx.run_until_parked();
        let conversation = window
            .update(cx, |shell, _, cx| {
                let conversation = shell.mobile_session_id(id);
                shell.sessions[&id].update(cx, |v, cx| {
                    v.mobile_configure(
                        Some((Kind::Codex, Some("fixture-model".into()))),
                        &HashMap::new(),
                        None,
                        cx,
                    );
                    v.settings.usage_limit = Some(monocode_core::usage::Limit {
                        resets_at: Some(monocode_core::usage::now_ms() + 60_000),
                        resume_at_reset: false,
                    });
                    let token = v.mobile_usage_limit(cx)["token"].clone();
                    v.mobile_resume_usage(&token, Some(true), cx).unwrap();
                });
                conversation
            })
            .unwrap();
        cx.run_until_parked();
        window.update(cx, |shell, window, cx| {
            let store = locked(&shell.store).unwrap();
            let summary = shell.session_summaries[&id].clone();
            let saved = Saved { id, settings: store.agent_settings(id).unwrap().unwrap(), rows: store.load(id).unwrap().rows, harness: summary.provider, cwd: summary.cwd, history: None, mono: None, launches: HashMap::new(), remote_mark: None };
            drop(store);
            let from_disk = saved_snapshot(&saved).usage_limit;
            let live = shell.with_live_snapshot(&Target::Session(id), cx, |s| s.usage_limit.clone()).unwrap();
            assert_eq!(from_disk["token"], live["token"]);
            let params = json!({"conversationId":conversation, "token":from_disk["token"], "enabled":false});
            shell.mobile_session_command("session.resumeUsageAtReset", &params, window, cx).unwrap();
            assert!(!shell.sessions[&id].read(cx).settings.usage_limit.as_ref().unwrap().resume_at_reset);
            assert!(shell.mobile_session_command("session.resumeUsageAtReset", &params, window, cx).unwrap_err().contains("changed"));
            shell.sessions[&id].update(cx, |v, _| {
                v.settings.usage_limit.as_mut().unwrap().resets_at = None;
                v.settings.mono = Some(monocode_core::agent::MonoContext { mono: Default::default(), root: "/fixture".into(), executable: "/fixture/binary".into() });
            });
            let token = shell.sessions[&id].read(cx).mobile_usage_limit(cx)["token"].clone();
            let params = json!({"conversationId":conversation, "token":token});
            shell.mobile_session_command("session.resumeUsage", &params, window, cx).unwrap();
            assert!(shell.sessions[&id].read(cx).settings.usage_limit.is_none());
            assert!(shell.mobile_session_command("session.resumeUsage", &params, window, cx).unwrap_err().contains("no longer paused"));
            shell.session_summaries.remove(&id);
            assert!(shell.mobile_session_command("session.resumeUsage", &params, window, cx).unwrap_err().contains("no longer available"));
        }).unwrap();
    }

    #[test]
    fn saved_usage_state_carries_provider_reset_and_recomputes_eligibility() {
        let reset = monocode_core::usage::now_ms() + 7 * 24 * 3_600_000;
        let mut saved = Saved {
            id: 42,
            settings: Settings {
                usage_limit: Some(monocode_core::usage::Limit {
                    resets_at: Some(reset),
                    resume_at_reset: true,
                }),
                ..Default::default()
            },
            rows: Vec::new(),
            harness: "codex".into(),
            cwd: "/fixture".into(),
            history: None,
            mono: None,
            launches: HashMap::new(),
            remote_mark: None,
        };
        let state = saved_snapshot(&saved).usage_limit;
        assert_eq!(state["resetsAt"], reset);
        assert_eq!(state["canResume"], false);
        assert_eq!(state["resumeAtReset"], true);
        saved.settings.usage_limit.as_mut().unwrap().resets_at =
            Some(monocode_core::usage::now_ms() - 1);
        let state = saved_snapshot(&saved).usage_limit;
        assert_eq!(state["canResume"], true);
        assert_eq!(state["resetLabel"], "Limit has reset");
        saved.cwd = "remote://host/fixture".into();
        let remote = saved_snapshot(&saved).usage_limit;
        assert_eq!(remote["canResume"], false);
        assert_eq!(remote["canAutoResume"], false);
        saved.settings.usage_limit = None;
        assert!(saved_snapshot(&saved).usage_limit.is_null());
    }

    #[test]
    fn model_choices_use_the_same_ids_as_session_cards_and_normalize_back_for_the_cli() {
        let model = monocode_core::catalog::Model {
            alias_target: None,
            id: "claude-opus-5-5".into(),
            name: "Claude Opus 5.5".into(),
            efforts: vec!["high".into(), "xhigh".into()],
            default_effort: Some("high".into()),
            fast: true,
            thinking: false,
            default: true,
            tiers: vec![],
            controls: vec![],
        };
        assert_eq!(
            mobile_catalog::current_model_id(Kind::Claude, None, std::slice::from_ref(&model)),
            "claude:opus-5-5"
        );
        assert_eq!(
            mobile_catalog::current_model_id(
                Kind::Claude,
                Some("opus"),
                std::slice::from_ref(&model)
            ),
            "claude:opus"
        );
        let choice = catalog_model(Kind::Claude, model);
        assert_eq!(choice["id"], "claude:opus-5-5");
        assert_eq!(choice["name"], "Claude Opus 5.5");
        assert_eq!(choice["settings"][0]["value"], "high");
        assert_eq!(choice["settings"][0]["options"][1]["label"], "Extra High");
        assert_eq!(
            monocode_core::store::native_model(choice["id"].as_str().unwrap(), "claude").as_deref(),
            Some("claude-opus-5-5")
        );

        let rows = vec![
            monocode_core::catalog::Model {
                alias_target: None,
                id: "gemini-4-carbon".into(),
                name: "Gemini 4 Carbon".into(),
                efforts: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("medium".into()),
                fast: false,
                thinking: false,
                default: true,
                tiers: vec![],
                controls: vec![],
            },
            monocode_core::catalog::Model {
                alias_target: None,
                id: "gemini-pro-orchestrator-neon".into(),
                name: "Orchestrator (Neon)".into(),
                efforts: vec![],
                default_effort: None,
                fast: false,
                thinking: false,
                default: false,
                tiers: vec![],
                controls: vec![],
            },
        ];
        let mut settings: HashMap<String, String> = [
            ("effort".into(), "xhigh".into()),
            ("thought_level".into(), "low".into()),
        ]
        .into();
        normalize_mobile_effort(
            Kind::Antigravity,
            Some("gemini-4-carbon"),
            &rows,
            &mut settings,
        );
        assert_eq!(settings.get("effort").map(String::as_str), Some("high"));
        assert!(!settings.contains_key("thought_level"));

        normalize_mobile_effort(
            Kind::Antigravity,
            Some("gemini-pro-orchestrator-neon"),
            &rows,
            &mut settings,
        );
        assert!(!settings.contains_key("effort"));
    }

    #[test]
    fn remote_projects_keep_hidden_providers_in_the_model_sheet() {
        let prefs = crate::settings::Preferences {
            hidden_providers: vec!["claude".into()],
            ..Default::default()
        };
        assert_eq!(hidden_providers(&prefs, "/work/project"), ["claude"]);
        assert!(hidden_providers(&prefs, "remote://env/work/project").is_empty());
    }

    #[test]
    fn a_project_hidden_provider_is_left_out_of_the_model_sheet_for_local_projects() {
        let mut prefs = crate::settings::Preferences {
            hidden_providers: vec!["claude".into()],
            ..Default::default()
        };
        prefs
            .project_providers
            .entry("/work/project".into())
            .or_default()
            .hidden = vec!["codex".into()];
        assert_eq!(
            hidden_providers(&prefs, "/work/project"),
            ["claude", "codex"]
        );
        assert_eq!(hidden_providers(&prefs, "/work/other"), ["claude"]);
        assert!(hidden_providers(&prefs, "remote://env/work/project").is_empty());
    }

    #[test]
    fn an_explicit_phone_provider_without_a_model_uses_its_configured_model() {
        let mut prefs = crate::settings::Preferences {
            default_models: [("claude".into(), "claude-opus-5-5".into())].into(),
            ..Default::default()
        };
        assert_eq!(
            explicit_model(&prefs, "/work/project", Kind::Claude).as_deref(),
            Some("claude-opus-5-5")
        );
        let project = prefs
            .project_providers
            .entry("/work/project".into())
            .or_default();
        project.models = [("claude".into(), "claude-sonnet-5-5".into())].into();
        assert_eq!(
            explicit_model(&prefs, "/work/project", Kind::Claude).as_deref(),
            Some("claude-sonnet-5-5")
        );
        assert_eq!(explicit_model(&prefs, "/work/project", Kind::Codex), None);
    }

    #[test]
    fn an_explicit_phone_provider_that_is_the_default_ignores_the_recent_model() {
        let mut prefs = crate::settings::Preferences {
            recent_models: vec![crate::settings::ModelChoice {
                provider: "claude".into(),
                model: Some("claude-haiku-5-5".into()),
            }],
            ..Default::default()
        };
        let choice = new_chat_choice::resolve(&prefs, "/work/project");
        assert_eq!(choice.kind, Kind::Claude);
        let recent = choice
            .model
            .and_then(|model| monocode_core::store::native_model(&model, "claude"));
        assert_eq!(recent.as_deref(), Some("claude-haiku-5-5"));
        let start = |prefs: &crate::settings::Preferences, chosen, requested: Option<&str>| {
            start_model(
                prefs,
                "/work/project",
                chosen,
                requested.map(Into::into),
                recent.clone(),
            )
        };
        // Omitted: the new-chat default, recent model included.
        assert_eq!(start(&prefs, None, None).as_deref(), recent.as_deref());
        // Explicit without a model: the harness default, not the recent model.
        assert_eq!(start(&prefs, Some(Kind::Claude), None), None);
        prefs
            .default_models
            .insert("claude".into(), "claude-opus-5-5".into());
        assert_eq!(
            start(&prefs, Some(Kind::Claude), None).as_deref(),
            Some("claude-opus-5-5")
        );
        // Explicit with a model: that model.
        assert_eq!(
            start(&prefs, Some(Kind::Claude), Some("claude:sonnet-5-5")).as_deref(),
            Some("claude-sonnet-5-5")
        );
    }

    #[test]
    fn project_ids_match_the_earlier_desktop_encoding() {
        assert_eq!(project_id("/Users/me/My App"), "%2FUsers%2Fme%2FMy%20App");
        assert_eq!(project_id("C:\\code\\é"), "C%3A%5Ccode%5C%C3%A9");
        assert_eq!(project_id("a-b_c.d!~*'()"), "a-b_c.d!~*'()");
    }

    #[test]
    fn older_page_turns_name_their_page_and_window_turns_do_not() {
        assert_eq!(page_turn("p42t7"), Some((42, 7)));
        assert_eq!(page_turn("p-3t0"), Some((-3, 0)));
        // The loaded window's own turns, and anything malformed, are not pages.
        assert_eq!(page_turn("t7"), None);
        assert_eq!(page_turn("p42"), None);
        assert_eq!(page_turn("pxtn"), None);
    }

    #[test]
    fn messages_need_text_or_files_and_settings_drop_malformed_values() {
        assert!(message_text(&json!({"text": "  "})).is_err());
        assert_eq!(message_text(&json!({"text": " hi "})).unwrap(), "hi");
        assert!(message_text(&json!({"text": "", "attachments": [{}]})).is_ok());
        let settings = model_settings(&json!({"modelSettings": {"effort": "high", "bad": 3}}));
        assert_eq!(settings.len(), 1);
        assert_eq!(settings["effort"], "high");
    }

    #[gpui::test]
    fn mobile_orchestration_catalog_agent_requests_commands_and_push_ownership(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, lead, worker) = super::super::tests::window(cx);
        window
            .update(cx, |shell, window, cx| {
                // Mark worker as an open agent belonging to lead.
                shell.sessions[&lead].update(cx, |v, cx| {
                    v.loaded = true;
                    v.summary.has_messages = true;
                    v.summary.title = "Main Lead".into();
                    v.settings.orchestrator_enabled = true;
                    v.save_settings(cx);
                });
                shell.session_summaries.get_mut(&lead).unwrap().title = "Main Lead".into();
                shell.session_summaries.get_mut(&lead).unwrap().has_messages = true;
                shell.sessions[&worker].update(cx, |v, _| {
                    v.loaded = true;
                    v.summary.has_messages = true;
                    v.summary.title = "api: Build endpoint".into();
                });
                shell.session_summaries.get_mut(&worker).unwrap().title =
                    "api: Build endpoint".into();
                shell.session_summaries.get_mut(&worker).unwrap().has_messages = true;

                shell.orchestration_summaries.insert(
                    lead,
                    monocode_core::orchestration::Summary {
                        live: true,
                        tasks: vec![monocode_core::orchestration::SummaryTask {
                            session: Some(worker),
                            name: "api".into(),
                            title: "Build endpoint".into(),
                            provider: "codex".into(),
                            model: Some("gpt-5.4".into()),
                            status: "running".into(),
                            outcome: None,
                        }],
                    },
                );

                // Catalog separates child agents into agentSessions and omits them from sessions.
                let paths = shell.mobile_projects(cx);
                let top_ids: Vec<i64> = shell
                    .mobile_catalog_sessions(&paths, cx)
                    .into_iter()
                    .map(|e| e.id)
                    .collect();
                assert_eq!(top_ids, vec![lead]);
                let agent_entries = shell.mobile_agent_catalog_sessions(&paths, cx);
                assert_eq!(agent_entries.len(), 1);
                assert_eq!(agent_entries[0].id, worker);
                assert_eq!(agent_entries[0].lead_id, lead);
                assert_eq!(agent_entries[0].name, "api");

                // Add a pending approval on the child agent: it must appear in lead's
                // agentRequests and NOT in lead's top-level approval.
                let ctrl_rx = shell.sessions[&worker].update(cx, |v, cx| {
                    v.test_wait_for_approval(
                        monocode_core::agent::Approval {
                            id: "worker-appr-1".into(),
                            title: "Run tests".into(),
                            detail: "cargo test".into(),
                            can_remember: true,
                            remembers: vec!["Bash".into()],
                        },
                        cx,
                    )
                });
                let lead_meta = shell.mobile_conversation_meta(&Target::Session(lead), None, cx);
                assert!(lead_meta.approval.is_null(), "child approval must stay out of lead top-level approval");
                assert_eq!(lead_meta.mode, "orchestrator");
                let agent_reqs = lead_meta.agent_requests.as_array().unwrap();
                assert_eq!(agent_reqs.len(), 1);
                assert_eq!(agent_reqs[0]["name"], "api");
                assert_eq!(agent_reqs[0]["kind"], "approval");
                let worker_wire = shell.mobile_session_id(worker);
                let lead_wire = shell.mobile_session_id(lead);
                assert_eq!(agent_reqs[0]["sessionId"], worker_wire);
                let req_id = agent_reqs[0]["approval"]["requestId"].as_u64().unwrap();
                assert_eq!(agent_reqs[0]["approval"]["canRemember"], true);

                // Lead orchestration info maps internal IDs to wire IDs and counts blocked agent.
                assert_eq!(lead_meta.orchestration["enabled"], true);
                assert_eq!(lead_meta.orchestration["live"], true);
                assert_eq!(lead_meta.orchestration["driver"], "desktop");
                assert_eq!(lead_meta.orchestration["blockedCount"], 1);
                assert_eq!(lead_meta.orchestration["agents"][0]["sessionId"], worker_wire);
                assert_eq!(lead_meta.orchestration["agents"][0]["status"], "blocked");
                assert_eq!(lead_meta.orchestration["agents"][0]["waiting"], "approval");

                // Child agent metadata includes agentOf pointing to lead wire ID.
                let worker_meta =
                    shell.mobile_conversation_meta(&Target::Session(worker), None, cx);
                assert_eq!(worker_meta.agent_of["sessionId"], lead_wire);
                assert_eq!(worker_meta.agent_of["name"], "api");
                assert_eq!(worker_meta.agent_of["title"], "Main Lead");
                assert_eq!(worker_meta.approval["requestId"], req_id);

                // session.approve routes decision to the child agent.
                shell
                    .mobile_session_command(
                        "session.approve",
                        &json!({
                            "conversationId": worker_wire,
                            "requestId": req_id,
                            "decision": "allow",
                        }),
                        window,
                        cx,
                    )
                    .unwrap();
                let decided = ctrl_rx.try_recv().unwrap();
                assert_eq!(decided.id, "worker-appr-1");
                assert!(matches!(decided.decision, monocode_core::agent::Decision::Allow));

                // Push notification ownership stays alive on lead while live, and child notice
                // includes leadId.
                shell.mobile.started.insert(lead);
                shell.mobile_turn_ended(lead);
                assert!(
                    shell.mobile.started.contains(&lead),
                    "phone ownership must survive while lead has live agents"
                );
                let worker_summary = shell.session_summaries[&worker].clone();
                let notice_data = shell.mobile_notice_session(&worker_summary, cx);
                assert_eq!(notice_data["sessionId"], worker_wire);
                assert_eq!(notice_data["leadId"], lead_wire);

                // agents.close closes the agent locally and updates orchestration summary.
                shell
                    .mobile_session_command(
                        "agents.close",
                        &json!({ "conversationId": lead_wire, "name": "api" }),
                        window,
                        cx,
                    )
                    .unwrap();
                assert!(!shell.orchestration_summaries[&lead].live);
                assert_eq!(shell.orchestration_summaries[&lead].tasks[0].status, "closed");

                // Once no longer live, mobile_turn_ended releases phone ownership.
                shell.mobile_turn_ended(lead);
                assert!(!shell.mobile.started.contains(&lead));

                // orchestration.enable toggles orchestrator_enabled cleanly.
                let disabled = shell
                    .mobile_session_command(
                        "orchestration.enable",
                        &json!({ "conversationId": lead_wire, "enabled": false }),
                        window,
                        cx,
                    )
                    .unwrap();
                assert_eq!(disabled["orchestration"]["enabled"], false);
                assert!(!shell.sessions[&lead].read(cx).settings.orchestrator_enabled);
                let enabled = shell
                    .mobile_session_command(
                        "orchestration.enable",
                        &json!({ "conversationId": lead_wire, "enabled": true }),
                        window,
                        cx,
                    )
                    .unwrap();
                assert_eq!(enabled["orchestration"]["enabled"], true);
                assert!(shell.sessions[&lead].read(cx).settings.orchestrator_enabled);
            })
            .unwrap();
    }

    #[test]
    fn mobile_usage_serializes_windows_groups_and_supported_providers() {
        for (id, expected) in [
            ("claude", Some(Kind::Claude)),
            ("codex", Some(Kind::Codex)),
            ("antigravity", Some(Kind::Antigravity)),
            ("pi", Some(Kind::Pi)),
            ("opencode", Some(Kind::OpenCode)),
            ("devin", Some(Kind::Devin)),
            ("hermes", Some(Kind::Hermes)),
            ("cursor", None),
            ("unknown", None),
        ] {
            assert_eq!(usage_provider_kind(id), expected);
        }

        let now = 1_700_000_000_000_i64;
        let windows = vec![
            monocode_core::usage::Window {
                used_percent: 25.,
                minutes: 300,
                resets_at: Some(now + 2 * 3_600_000),
            },
            monocode_core::usage::Window {
                used_percent: 40.,
                minutes: 1_440,
                resets_at: Some(now - 1_000),
            },
            monocode_core::usage::Window {
                used_percent: 60.,
                minutes: 10_080,
                resets_at: None,
            },
            monocode_core::usage::Window {
                used_percent: 80.,
                minutes: 43_200,
                resets_at: None,
            },
            monocode_core::usage::Window {
                used_percent: 15.,
                minutes: 90,
                resets_at: None,
            },
            monocode_core::usage::Window {
                used_percent: 10.,
                minutes: 0,
                resets_at: None,
            },
        ];

        let used_meters = serialize_usage_meters(&windows, now, false);
        assert_eq!(used_meters.len(), 5);
        assert_eq!(used_meters[0]["title"], "5h");
        assert_eq!(used_meters[0]["usedPercent"], 25.);
        assert_eq!(used_meters[0]["percent"], 25.);
        assert_eq!(used_meters[0]["label"], "25% used");
        assert_eq!(used_meters[0]["reset"], "Resets in 2h");
        assert_eq!(used_meters[1]["title"], "Daily");
        assert_eq!(used_meters[1]["reset"], "reset due");
        assert_eq!(used_meters[2]["title"], "Weekly");
        assert_eq!(used_meters[2]["reset"], "wk");
        assert_eq!(used_meters[3]["title"], "Monthly");
        assert_eq!(used_meters[3]["reset"], "mo");
        assert_eq!(used_meters[4]["title"], "90m");

        let remaining_meters = serialize_usage_meters(&windows[..1], now, true);
        assert_eq!(remaining_meters[0]["usedPercent"], 25.);
        assert_eq!(remaining_meters[0]["percent"], 75.);
        assert_eq!(remaining_meters[0]["label"], "75% left");

        let groups = vec![
            monocode_core::usage::WindowGroup {
                name: "Gemini".into(),
                models: Some("Gemini 4 Carbon, Gemini 4 Neon".into()),
                windows: vec![monocode_core::usage::Window {
                    used_percent: 30.,
                    minutes: 300,
                    resets_at: Some(now + 3_600_000),
                }],
            },
            monocode_core::usage::WindowGroup {
                name: "Claude / GPT".into(),
                models: None,
                windows: vec![monocode_core::usage::Window {
                    used_percent: 55.,
                    minutes: 1_440,
                    resets_at: None,
                }],
            },
        ];
        let serialized_groups = serialize_usage_groups(&groups, now, false);
        assert_eq!(serialized_groups.len(), 2);
        assert_eq!(serialized_groups[0]["name"], "Gemini");
        assert_eq!(
            serialized_groups[0]["models"],
            "Gemini 4 Carbon, Gemini 4 Neon"
        );
        assert_eq!(serialized_groups[0]["meters"][0]["title"], "5h");
        assert_eq!(serialized_groups[0]["meters"][0]["label"], "30% used");
        assert_eq!(serialized_groups[1]["name"], "Claude / GPT");
        assert!(serialized_groups[1]["models"].is_null());
        assert_eq!(serialized_groups[1]["meters"][0]["title"], "Daily");
        assert_eq!(serialized_groups[1]["meters"][0]["label"], "55% used");
    }

    #[gpui::test]
    fn accounts_status_for_reads_model_scoped_usage_keys(cx: &mut gpui::TestAppContext) {
        let store = Arc::new(Mutex::new(
            monocode_core::store::Store::open(std::path::Path::new(":memory:")).unwrap(),
        ));
        cx.update(|cx| crate::accounts::install(store, cx));
        let center = cx.update(|cx| crate::accounts::get(cx).unwrap());
        let key = cx.update(|cx| {
            let center = center.read(cx);
            crate::accounts::Key::new(
                Kind::Pi,
                center.profile(monocode_core::accounts::DEFAULT),
                Some("pi:anthropic/claude-sonnet"),
            )
        });
        assert_eq!(key.billing, "anthropic");
        center.update(cx, |center, _| {
            let mut cached = crate::accounts::Cached::default();
            cached.complete(Ok(monocode_core::usage::Snapshot {
                windows: vec![monocode_core::usage::Window {
                    used_percent: 35.,
                    minutes: 300,
                    resets_at: None,
                }],
                updated_at: monocode_core::usage::now_ms(),
                ..Default::default()
            }));
            center.usage.insert(key.clone(), cached);
        });
        cx.update(|cx| {
            let center = center.read(cx);
            assert!(center.status_for(&key).tone == Tone::Ready);
            assert_eq!(center.status_for(&key).label, "Ready");
            // Unscoped default Pi key does not collide with the anthropic billing key.
            let unscoped = crate::accounts::Key::new(
                Kind::Pi,
                center.profile(monocode_core::accounts::DEFAULT),
                None,
            );
            assert!(center.status_for(&unscoped).tone == Tone::Checking);
        });
    }

    #[test]
    fn mobile_usage_wait_predicate_implements_stale_while_revalidate() {
        let snapshot = monocode_core::usage::Snapshot {
            windows: vec![monocode_core::usage::Window {
                used_percent: 25.,
                minutes: 300,
                resets_at: None,
            }],
            updated_at: 1_700_000_000_000,
            ..Default::default()
        };

        // Missing or idle entries never need waiting.
        assert!(!should_wait_for_usage_probe(None, false));
        assert!(!should_wait_for_usage_probe(None, true));
        let idle_cached = crate::accounts::Cached {
            snapshot: Some(snapshot.clone()),
            fetching: false,
            ..Default::default()
        };
        assert!(!should_wait_for_usage_probe(Some(&idle_cached), false));
        assert!(!should_wait_for_usage_probe(Some(&idle_cached), true));

        let idle_failed = crate::accounts::Cached {
            snapshot: None,
            fetching: false,
            error: Some(monocode_core::usage::FetchError {
                message: "Not signed in".into(),
                unavailable: true,
            }),
            ..Default::default()
        };
        assert!(!should_wait_for_usage_probe(Some(&idle_failed), false));
        assert!(!should_wait_for_usage_probe(Some(&idle_failed), true));

        // Fetching with a cached snapshot: passive read returns immediately
        // (stale-while-revalidate), explicit refresh waits for fresh data.
        let refreshing_cached = crate::accounts::Cached {
            snapshot: Some(snapshot),
            fetching: true,
            ..Default::default()
        };
        assert!(!should_wait_for_usage_probe(Some(&refreshing_cached), false));
        assert!(should_wait_for_usage_probe(Some(&refreshing_cached), true));

        // Completely cold fetch (no snapshot yet): wait on both passive and explicit refresh.
        let cold_fetching = crate::accounts::Cached {
            snapshot: None,
            fetching: true,
            ..Default::default()
        };
        assert!(should_wait_for_usage_probe(Some(&cold_fetching), false));
        assert!(should_wait_for_usage_probe(Some(&cold_fetching), true));
    }

    #[gpui::test]
    fn mobile_usage_returns_cached_snapshot_while_refreshing_and_shares_hermes_cache_keys(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(Mutex::new(
            monocode_core::store::Store::open(std::path::Path::new(":memory:")).unwrap(),
        ));
        cx.update(|cx| crate::accounts::install(store, cx));
        let center = cx.update(|cx| crate::accounts::get(cx).unwrap());
        let account_id = monocode_core::accounts::DEFAULT.to_owned();

        // Desktop UsageStrip caches Hermes under `<provider>:<model>` while
        // Mobile may query with `hermes:<provider>/<model>` or `<provider>/`.
        let desktop_key = cx.update(|cx| {
            crate::accounts::Key::new(
                Kind::Hermes,
                center.read(cx).profile(&account_id),
                Some("opencode-go:deepseek-v4.1-flash"),
            )
        });
        let updated_at = monocode_core::usage::now_ms();
        center.update(cx, |center, _| {
            center.usage.insert(
                desktop_key.clone(),
                crate::accounts::Cached {
                    snapshot: Some(monocode_core::usage::Snapshot {
                        windows: vec![monocode_core::usage::Window {
                            used_percent: 42.,
                            minutes: 300,
                            resets_at: None,
                        }],
                        updated_at,
                        ..Default::default()
                    }),
                    fetching: true,
                    ..Default::default()
                },
            );
        });

        cx.update(|cx| {
            let center = center.read(cx);
            let accounts = vec![account_id.clone()];
            let mobile_model = Some("hermes:opencode-go/glm-5.3");
            // Passive read does not wait for the in-flight refresh since a cached snapshot exists.
            assert!(!mobile_usage_needs_wait(
                center,
                Kind::Hermes,
                &accounts,
                mobile_model,
                false,
            ));
            // Explicit refresh still waits for `fetching` to finish.
            assert!(mobile_usage_needs_wait(
                center,
                Kind::Hermes,
                &accounts,
                mobile_model,
                true,
            ));

            let response = build_mobile_usage_response(
                center,
                Kind::Hermes,
                &accounts,
                mobile_model,
                false,
            );
            let entry = &response["accounts"][&account_id];
            assert_eq!(entry["status"]["tone"], "ready");
            assert_eq!(entry["status"]["label"], "Ready");
            assert_eq!(entry["updatedAt"], updated_at);
            assert_eq!(entry["stale"], true);
            assert_eq!(entry["meters"][0]["title"], "5h");
            assert_eq!(entry["meters"][0]["usedPercent"], 42.);
        });
    }

    #[test]
    fn discover_local_mobile_models_runs_in_parallel_and_preserves_provider_order() {
        use std::sync::{
            Barrier,
            atomic::{AtomicUsize, Ordering},
        };

        let candidates = vec![
            (Kind::Claude, monocode_core::accounts::Profile::default()),
            (Kind::Codex, monocode_core::accounts::Profile::default()),
            (Kind::Cursor, monocode_core::accounts::Profile::default()),
            (Kind::Devin, monocode_core::accounts::Profile::default()),
        ];
        // A barrier of 3 across the 3 installed providers proves they execute
        // concurrently (sequential execution would deadlock here).
        let barrier = Barrier::new(3);
        let unresolved_calls = AtomicUsize::new(0);
        let model = |id: &str| monocode_core::catalog::Model {
            id: id.into(),
            name: id.into(),
            alias_target: None,
            efforts: Vec::new(),
            default_effort: None,
            fast: false,
            thinking: false,
            default: false,
            tiers: Vec::new(),
            controls: Vec::new(),
        };

        let discovered = discover_local_mobile_models(
            &candidates,
            |k| k != Kind::Cursor,
            |k, _| {
                if k == Kind::Cursor {
                    unresolved_calls.fetch_add(1, Ordering::SeqCst);
                }
                barrier.wait();
                // Finish in reverse order to ensure output order follows `candidates`,
                // not completion order.
                if k == Kind::Claude {
                    std::thread::sleep(Duration::from_millis(30));
                } else if k == Kind::Codex {
                    std::thread::sleep(Duration::from_millis(15));
                }
                vec![model(k.id())]
            },
        );

        assert_eq!(unresolved_calls.load(Ordering::SeqCst), 0);
        let kinds: Vec<Kind> = discovered.iter().map(|(k, _)| *k).collect();
        assert_eq!(kinds, vec![Kind::Claude, Kind::Codex, Kind::Devin]);
        let ids: Vec<&str> = discovered
            .iter()
            .map(|(_, rows)| rows[0].id.as_str())
            .collect();
        assert_eq!(ids, vec!["claude", "codex", "devin"]);
    }

    #[gpui::test]
    fn chats_project_is_always_published_with_tilde_sessions_and_paginated_list(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, lead, worker) = super::super::tests::window(cx);
        window
            .update(cx, |shell, _, cx| {
                // Even with no regular workspace projects, Chats ("~") is published.
                shell.workspace.projects.clear();
                let paths = shell.mobile_projects(cx);
                assert_eq!(paths, vec!["~"]);
                assert_eq!(shell.mobile_project_path("~", cx).unwrap(), "~");

                let entry = shell.mobile_project_entry("~", cx);
                let expected_home = expand_home(Path::new("~")).to_string_lossy().into_owned();
                assert_eq!(entry["id"], "~");
                assert_eq!(entry["path"], "~");
                assert_eq!(entry["homePath"], expected_home);
                assert_eq!(entry["name"], "Chats");
                assert_eq!(entry["machine"], "Desktop");
                assert_eq!(entry["branch"], "");
                assert_eq!(entry["isChats"], true);
                assert_eq!(entry["additions"], 0);
                assert_eq!(entry["deletions"], 0);
                assert!(entry["color"].as_str().is_some_and(|c| c.starts_with('#')));
                assert!(entry["defaultHarness"].as_str().is_some_and(|h| !h.is_empty()));
                assert!(entry["defaultModelName"].as_str().is_some());
                assert!(entry["defaultRuntimeMode"].as_str().is_some());

                // Mark both lead and child worker sessions as cwd == "~".
                shell.sessions[&lead].update(cx, |v, _| {
                    v.loaded = true;
                    v.summary.cwd = "~".into();
                    v.summary.has_messages = true;
                    v.summary.title = "Quick question".into();
                    v.summary.updated_at = 200;
                });
                if let Some(summary) = shell.session_summaries.get_mut(&lead) {
                    summary.cwd = "~".into();
                    summary.has_messages = true;
                    summary.title = "Quick question".into();
                    summary.updated_at = 200;
                }
                shell.sessions[&worker].update(cx, |v, _| {
                    v.loaded = true;
                    v.summary.cwd = "~".into();
                    v.summary.has_messages = true;
                    v.summary.title = "helper: Draft reply".into();
                    v.summary.updated_at = 210;
                });
                if let Some(summary) = shell.session_summaries.get_mut(&worker) {
                    summary.cwd = "~".into();
                    summary.has_messages = true;
                    summary.title = "helper: Draft reply".into();
                    summary.updated_at = 210;
                }
                shell.orchestration_summaries.insert(
                    lead,
                    monocode_core::orchestration::Summary {
                        live: true,
                        tasks: vec![monocode_core::orchestration::SummaryTask {
                            session: Some(worker),
                            name: "helper".into(),
                            title: "Draft reply".into(),
                            provider: "codex".into(),
                            model: None,
                            status: "running".into(),
                            outcome: None,
                        }],
                    },
                );

                let entries = shell.mobile_catalog_sessions(&paths, cx);
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].id, lead);
                assert_eq!(entries[0].project, "~");

                let agent_entries = shell.mobile_agent_catalog_sessions(&paths, cx);
                assert_eq!(agent_entries.len(), 1);
                assert_eq!(agent_entries[0].id, worker);
                assert_eq!(agent_entries[0].project, "~");

                let lead_wire = shell.mobile_session_id(lead);
                let worker_wire = shell.mobile_session_id(worker);
                let ids = HashMap::from([
                    (lead, lead_wire.clone()),
                    (worker, worker_wire.clone()),
                ]);
                // Even if saved metadata had a stale branch, Chats always publish branch == "".
                let saved = HashMap::from([
                    (
                        lead,
                        monocode_core::store::MobileSessionMetadata {
                            branch: Some("dotfiles-main".into()),
                            ..Default::default()
                        },
                    ),
                    (
                        worker,
                        monocode_core::store::MobileSessionMetadata {
                            branch: Some("dotfiles-main".into()),
                            ..Default::default()
                        },
                    ),
                ]);

                let catalog = assemble_mobile_catalog(
                    vec![entry],
                    entries,
                    agent_entries,
                    &HashMap::new(),
                    &ids,
                    &saved,
                    Vec::new(),
                    &HashMap::new(),
                );
                assert_eq!(catalog["projects"][0]["id"], "~");
                assert_eq!(catalog["projects"][0]["branch"], "");
                assert_eq!(catalog["projects"][0]["isChats"], true);
                assert_eq!(catalog["sessions"][0]["id"], lead_wire);
                assert_eq!(catalog["sessions"][0]["projectId"], "~");
                assert_eq!(catalog["sessions"][0]["branch"], "");
                assert_eq!(catalog["agentSessions"][0]["id"], worker_wire);
                assert_eq!(catalog["agentSessions"][0]["projectId"], "~");
                assert_eq!(catalog["agentSessions"][0]["branch"], "");

                // sessions.list with projectId "~" paginates Chats and their child agents.
                let page = monocode_core::mobile::catalog::session_page_with_agents(
                    &catalog["sessions"],
                    catalog.get("agentSessions"),
                    &json!({ "projectId": "~", "limit": 10 }),
                );
                assert_eq!(page["sessions"].as_array().unwrap().len(), 1);
                assert_eq!(page["sessions"][0]["id"], lead_wire);
                assert_eq!(page["sessions"][0]["branch"], "");
                assert_eq!(page["agentSessions"].as_array().unwrap().len(), 1);
                assert_eq!(page["agentSessions"][0]["id"], worker_wire);
                assert_eq!(page["agentSessions"][0]["branch"], "");

                // Push notification project metadata resolves "~" to ("Chats", "~").
                let lead_summary = shell.session_summaries[&lead].clone();
                assert_eq!(
                    shell.mobile_notice_project(&lead_summary, cx),
                    ("Chats".into(), "~".into())
                );
                let notice = shell.mobile_notice_session(&lead_summary, cx);
                assert_eq!(notice["projectId"], "~");
                assert_eq!(notice["sessionId"], lead_wire);
            })
            .unwrap();
    }

    #[gpui::test]
    fn chats_rejects_worktrees_git_operations_and_mono_assignment(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, _, _) = super::super::tests::window(cx);
        window
            .update(cx, |shell, _, cx| {
                // Reject worktreeMode and worktreePath on "~".
                assert_eq!(
                    validate_mobile_start_workspace("~", &json!({ "workspaceMode": "worktree" }))
                        .unwrap_err(),
                    "Chats do not support git worktrees"
                );
                assert_eq!(
                    validate_mobile_start_workspace("~", &json!({ "worktreePath": "/tmp/wt" }))
                        .unwrap_err(),
                    "Chats do not support git worktrees"
                );
                assert!(validate_mobile_start_workspace("~", &json!({})).is_ok());
                assert!(
                    validate_mobile_start_workspace("~", &json!({ "worktreePath": null })).is_ok()
                );
                assert!(
                    validate_mobile_start_workspace(
                        "/work/repo",
                        &json!({ "workspaceMode": "worktree", "worktreePath": "/tmp/wt" })
                    )
                    .is_ok()
                );

                // Reject project.git, project.gitAction, and mono.update addProject "~".
                assert_eq!(
                    run_mobile_project_request("project.git", "~", &json!({})).unwrap_err(),
                    "Chats do not have a git repository"
                );
                assert_eq!(
                    shell.resolve_mobile_git_project("~", cx).unwrap_err(),
                    "Chats do not have a git repository"
                );
                assert_eq!(
                    shell.resolve_mono_add_project("~", cx).unwrap_err(),
                    "Chats cannot be added as a Mono project"
                );

                // Models lookup defaults and hidden_providers work cleanly for "~".
                let mut prefs = crate::settings::Preferences {
                    hidden_providers: vec!["claude".into()],
                    ..Default::default()
                };
                prefs
                    .project_providers
                    .entry("~".into())
                    .or_default()
                    .hidden = vec!["pi".into()];
                assert_eq!(hidden_providers(&prefs, "~"), ["claude", "pi"]);
                let (kind, _, _) = shell.mobile_defaults("~", cx);
                assert!(!kind.id().is_empty());
            })
            .unwrap();
    }

    #[test]
    fn chats_project_reads_return_empty_git_lists_and_expand_home_for_files() {
        let worktrees = run_mobile_project_request("project.worktrees", "~", &json!({})).unwrap();
        assert_eq!(worktrees, json!({ "worktrees": [] }));

        let changes = run_mobile_project_request("project.changes", "~", &json!({})).unwrap();
        assert_eq!(changes["files"], json!([]));
        assert_eq!(changes["branch"], "");

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let fake_home = std::env::temp_dir().join(format!("monocode-chats-home-{stamp}"));
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::write(fake_home.join("hello.txt"), "hello from home\n").unwrap();

        assert_eq!(expand_home_with(Path::new("~"), Some(&fake_home)), fake_home);
        if let Some(real_home) = home_dir() {
            assert_eq!(expand_home(Path::new("~")), real_home);
        }

        let listed = run_mobile_project_request_with_home(
            "project.files",
            "~",
            &json!({ "path": "" }),
            Some(&fake_home),
        )
        .unwrap();
        assert!(
            listed["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["name"] == "hello.txt")
        );

        let file = run_mobile_project_request_with_home(
            "project.file",
            "~",
            &json!({ "path": "hello.txt" }),
            Some(&fake_home),
        )
        .unwrap();
        assert_eq!(file["path"], "hello.txt");
        assert_eq!(file["text"], "hello from home\n");

        let searched = run_mobile_project_request_with_home(
            "project.search",
            "~",
            &json!({ "query": "hello" }),
            Some(&fake_home),
        )
        .unwrap();
        assert!(
            searched["results"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["path"] == "hello.txt")
        );

        assert_eq!(
            run_mobile_project_request_with_home(
                "project.file",
                "~",
                &json!({ "path": "hello.txt", "worktreePath": "/tmp/wt" }),
                Some(&fake_home),
            )
            .unwrap_err(),
            "Chats do not support git worktrees"
        );
        assert!(
            run_mobile_project_request_with_home(
                "project.file",
                "~",
                &json!({ "path": "../outside" }),
                Some(&fake_home),
            )
            .is_err()
        );

        let _ = std::fs::remove_dir_all(&fake_home);
    }

    #[gpui::test]
    fn chats_orchestration_suppresses_saved_branch_while_regular_projects_preserve_it(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, lead, worker) = super::super::tests::window(cx);
        window
            .update(cx, |shell, _, cx| {
                // Case 1: Chats ("~") lead + child worker with stale saved branch.
                shell.workspace.projects.clear();
                let chats_paths = shell.mobile_projects(cx);
                shell.sessions[&lead].update(cx, |v, _| {
                    v.loaded = true;
                    v.summary.cwd = "~".into();
                    v.summary.has_messages = true;
                    v.summary.title = "Quick chat".into();
                    v.summary.updated_at = 300;
                });
                if let Some(summary) = shell.session_summaries.get_mut(&lead) {
                    summary.cwd = "~".into();
                    summary.has_messages = true;
                    summary.title = "Quick chat".into();
                    summary.updated_at = 300;
                }
                shell.sessions[&worker].update(cx, |v, _| {
                    v.loaded = true;
                    v.summary.cwd = "~".into();
                    v.summary.has_messages = true;
                    v.summary.title = "helper: Draft reply".into();
                    v.summary.updated_at = 310;
                });
                if let Some(summary) = shell.session_summaries.get_mut(&worker) {
                    summary.cwd = "~".into();
                    summary.has_messages = true;
                    summary.title = "helper: Draft reply".into();
                    summary.updated_at = 310;
                }
                shell.orchestration_summaries.insert(
                    lead,
                    monocode_core::orchestration::Summary {
                        live: true,
                        tasks: vec![monocode_core::orchestration::SummaryTask {
                            session: Some(worker),
                            name: "helper".into(),
                            title: "Draft reply".into(),
                            provider: "codex".into(),
                            model: None,
                            status: "running".into(),
                            outcome: None,
                        }],
                    },
                );

                let lead_wire = shell.mobile_session_id(lead);
                let worker_wire = shell.mobile_session_id(worker);
                let ids = HashMap::from([
                    (lead, lead_wire.clone()),
                    (worker, worker_wire.clone()),
                ]);
                let saved = HashMap::from([(
                    worker,
                    monocode_core::store::MobileSessionMetadata {
                        branch: Some("dotfiles-main".into()),
                        ..Default::default()
                    },
                )]);

                let chats_orch = shell.capture_orchestration(lead, None, cx).unwrap();
                assert!(chats_orch.is_chats);
                assert!(chats_orch.tasks[0].is_chats);
                assert!(chats_orch.tasks[0].branch.is_none());

                let chats_catalog = assemble_mobile_catalog(
                    vec![shell.mobile_project_entry("~", cx)],
                    shell.mobile_catalog_sessions(&chats_paths, cx),
                    shell.mobile_agent_catalog_sessions(&chats_paths, cx),
                    &HashMap::from([(lead, chats_orch)]),
                    &ids,
                    &saved,
                    Vec::new(),
                    &HashMap::new(),
                );
                assert!(
                    chats_catalog["sessions"][0]["orchestration"]["agents"][0]
                        .get("branch")
                        .is_none(),
                    "Chats lead orchestration must not leak saved_meta.branch"
                );
                let live_chats_orch = shell.mobile_orchestration_info(lead, None, cx);
                assert!(
                    live_chats_orch["agents"][0].get("branch").is_none(),
                    "live mobile_orchestration_info must not emit branch for Chats leads"
                );

                // Case 2: Regular non-"~" lead preserves saved_meta.branch when task.branch is None.
                shell.workspace.projects = vec!["/work/repo".into()];
                let repo_paths = shell.mobile_projects(cx);
                shell.sessions[&lead].update(cx, |v, _| {
                    v.summary.cwd = "/work/repo".into();
                });
                if let Some(summary) = shell.session_summaries.get_mut(&lead) {
                    summary.cwd = "/work/repo".into();
                }
                shell.sessions[&worker].update(cx, |v, _| {
                    v.summary.cwd = "/work/repo".into();
                });
                if let Some(summary) = shell.session_summaries.get_mut(&worker) {
                    summary.cwd = "/work/repo".into();
                }

                let repo_orch = shell.capture_orchestration(lead, None, cx).unwrap();
                assert!(!repo_orch.is_chats);
                assert!(!repo_orch.tasks[0].is_chats);
                let repo_catalog = assemble_mobile_catalog(
                    vec![shell.mobile_project_entry("/work/repo", cx)],
                    shell.mobile_catalog_sessions(&repo_paths, cx),
                    shell.mobile_agent_catalog_sessions(&repo_paths, cx),
                    &HashMap::from([(lead, repo_orch)]),
                    &ids,
                    &saved,
                    Vec::new(),
                    &HashMap::new(),
                );
                assert_eq!(
                    repo_catalog["sessions"][0]["orchestration"]["agents"][0]["branch"],
                    "dotfiles-main"
                );

                // Direct build_orchestration_json check with hide_branch = true vs false.
                let plain_orch = CatalogOrchestration {
                    enabled: true,
                    live: true,
                    driver: "desktop",
                    is_chats: false,
                    tasks: vec![CatalogOrchestrationTask {
                        session: Some(worker),
                        name: "helper".into(),
                        title: "Draft reply".into(),
                        harness: "codex".into(),
                        model: None,
                        branch: None,
                        is_chats: false,
                        status: "running".into(),
                        outcome: None,
                        waiting: None,
                        updated_at: Some(310),
                    }],
                };
                let hidden = build_orchestration_json(&plain_orch, &ids, Some(&saved), true);
                assert!(hidden["agents"][0].get("branch").is_none());
                let shown = build_orchestration_json(&plain_orch, &ids, Some(&saved), false);
                assert_eq!(shown["agents"][0]["branch"], "dotfiles-main");
            })
            .unwrap();
    }

    #[test]
    fn chats_project_file_operations_error_when_home_dir_is_unavailable() {
        assert_eq!(
            run_mobile_project_request_with_home(
                "project.file",
                "~",
                &json!({ "path": "hello.txt" }),
                None,
            )
            .unwrap_err(),
            "Home directory is unavailable"
        );
        assert_eq!(
            run_mobile_project_request_with_home(
                "project.files",
                "~",
                &json!({ "path": "" }),
                None,
            )
            .unwrap_err(),
            "Home directory is unavailable"
        );
        assert_eq!(
            run_mobile_project_request_with_home(
                "project.search",
                "~",
                &json!({ "query": "hello" }),
                None,
            )
            .unwrap_err(),
            "Home directory is unavailable"
        );
    }
}
