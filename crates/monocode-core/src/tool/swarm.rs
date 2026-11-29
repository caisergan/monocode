//! Antigravity native `/swarm` state, read from `~/.gemini/antigravity-cli/brain/<session>/.system_generated/swarm/`.
use super::{
    tasks::{AgentStep, AgentUsage, RunState},
    ToolState,
};
use chrono::{DateTime, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::SystemTime,
};

const MAX_MEMBER_STEPS: usize = 80;
const MAX_STEP_DETAIL: usize = 2_000;
const READ_CHUNK: u64 = 512 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SwarmMemberRole {
    Coordinator,
    #[default]
    Worker,
    Monitor,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SwarmMemberState {
    Working,
    #[default]
    Waiting,
    Stopped,
    Retired,
}

impl SwarmMemberState {
    pub fn label(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Stopped => "stopped",
            Self::Retired => "retired",
        }
    }

    pub fn to_run_state(self) -> RunState {
        match self {
            Self::Working => RunState::Running,
            Self::Stopped => RunState::Stopped,
            Self::Waiting | Self::Retired => RunState::Done,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SwarmWorkspaceMode {
    #[default]
    Inherit,
    Share,
    Branch,
}

impl SwarmWorkspaceMode {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "share" => Self::Share,
            "branch" => Self::Branch,
            _ => Self::Inherit,
        }
    }

    pub fn badge(self) -> Option<&'static str> {
        match self {
            Self::Inherit => None,
            Self::Share => Some("share"),
            Self::Branch => Some("branch"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SwarmWorkstreamStatus {
    #[default]
    Working,
    Review,
    Blocked,
    Done,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SwarmStatus {
    #[default]
    Working,
    Done,
    Stalled,
    Stopped,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SwarmPostKind {
    Brief,
    #[default]
    Post,
    Done,
    Review,
    Stall,
    Stopped,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmWorkstream {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    pub done: usize,
    pub total: usize,
    pub status: SwarmWorkstreamStatus,
    #[serde(default)]
    pub owners: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMember {
    pub name: String,
    #[serde(default)]
    pub conversation_id: String,
    pub role: SwarmMemberRole,
    pub state: SwarmMemberState,
    #[serde(default)]
    pub model: String,
    pub workspace: SwarmWorkspaceMode,
    #[serde(default)]
    pub started_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_post_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<AgentUsage>,
    #[serde(default)]
    pub steps: Vec<AgentStep>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_pull_requests: Vec<crate::session_groups::WorkItem>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmPost {
    pub seq: u64,
    pub timestamp: u64,
    pub time_label: String,
    pub author: String,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workstream_id: Option<String>,
    pub body: String,
    #[serde(default)]
    pub kind: SwarmPostKind,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmState {
    pub id: String,
    pub title: String,
    pub goal: String,
    pub status: SwarmStatus,
    pub model_summary: String,
    #[serde(default)]
    pub workstreams: Vec<SwarmWorkstream>,
    #[serde(default)]
    pub members: Vec<SwarmMember>,
    #[serde(default)]
    pub posts: Vec<SwarmPost>,
}

impl SwarmState {
    pub fn is_active(&self) -> bool {
        self.status == SwarmStatus::Working
            || self
                .members
                .iter()
                .any(|member| member.state == SwarmMemberState::Working)
    }

    pub fn active_count(&self) -> usize {
        self.members
            .iter()
            .filter(|member| member.state == SwarmMemberState::Working)
            .count()
    }

    pub fn progress(&self) -> (usize, usize, u8) {
        let mut done = 0usize;
        let mut total = 0usize;
        for ws in &self.workstreams {
            done += ws.done;
            total += ws.total;
        }
        let percent = if total > 0 {
            ((done as f64 / total as f64) * 100.0).round() as u8
        } else if self.status == SwarmStatus::Done {
            100
        } else {
            0
        };
        (done, total, percent)
    }

    /// `(uncached, cache_read, output)` across all members with reported usage.
    pub fn token_totals(&self) -> Option<(u64, u64, u64)> {
        let mut uncached = 0u64;
        let mut cached = 0u64;
        let mut output = 0u64;
        let mut seen = false;
        for member in &self.members {
            let Some(usage) = member.usage.as_ref() else {
                continue;
            };
            seen = true;
            uncached = uncached.saturating_add(usage.uncached);
            cached = cached.saturating_add(usage.cache_read);
            output = output.saturating_add(usage.output);
        }
        seen.then_some((uncached, cached, output))
    }

    pub fn mention_count(&self) -> usize {
        self.posts.iter().map(|post| post.mentions.len()).sum()
    }

    /// Pull requests opened by swarm members, newest first, deduplicated.
    pub fn created_pull_requests(&self) -> Vec<crate::session_groups::WorkItem> {
        let mut created: Vec<crate::session_groups::WorkItem> = Vec::new();
        for member in &self.members {
            for item in &member.created_pull_requests {
                if !created.iter().any(|seen| seen.same(item)) {
                    created.push(item.clone());
                }
            }
        }
        created
    }

    /// Prioritize working members, then coordinator, then active selection, then waiting.
    pub fn visible_members(
        &self,
        limit: usize,
        selected: Option<&str>,
    ) -> (Vec<usize>, Vec<usize>) {
        let mut order: Vec<usize> = (0..self.members.len()).collect();
        order.sort_by_key(|&ix| {
            let m = &self.members[ix];
            let rank = match m.state {
                SwarmMemberState::Working => 0u8,
                SwarmMemberState::Waiting if m.role == SwarmMemberRole::Coordinator => 1,
                SwarmMemberState::Waiting => 2,
                SwarmMemberState::Stopped if m.role == SwarmMemberRole::Coordinator => 3,
                SwarmMemberState::Stopped => 4,
                SwarmMemberState::Retired => 5,
            };
            (rank, ix)
        });
        let mut visible: Vec<usize> = order.iter().copied().take(limit).collect();
        if let Some(sel) = selected {
            if let Some(sel_ix) = self.members.iter().position(|m| m.name == sel) {
                if !visible.contains(&sel_ix) && !visible.is_empty() {
                    *visible.last_mut().unwrap() = sel_ix;
                }
            }
        }
        let hidden: Vec<usize> = order
            .into_iter()
            .filter(|ix| !visible.contains(ix))
            .collect();
        (visible, hidden)
    }

    /// Mark the coordinator and every non-retired worker stopped immediately.
    pub fn stop_all(&mut self) {
        let now = crate::time::now_ms();
        let active_names: Vec<String> = self
            .members
            .iter()
            .filter(|m| m.state == SwarmMemberState::Working)
            .map(|m| format!("@{}", m.name))
            .collect();
        self.status = SwarmStatus::Stopped;
        for member in &mut self.members {
            if member.state != SwarmMemberState::Retired {
                member.state = SwarmMemberState::Stopped;
                member.ended_at = Some(now);
                member.now = None;
            }
            for step in &mut member.steps {
                if step.state == Some(ToolState::Running) {
                    step.state = Some(ToolState::Cancelled);
                }
            }
        }
        let already_stopped = self
            .posts
            .last()
            .is_some_and(|post| post.kind == SwarmPostKind::Stopped);
        if !already_stopped {
            let next_seq = self.posts.last().map_or(1, |p| p.seq + 1);
            let detail = if active_names.is_empty() {
                "Swarm and main coordinator agent cancelled by user.".to_owned()
            } else {
                format!(
                    "Swarm and main coordinator agent cancelled by user. Halted {}.",
                    active_names.join(", ")
                )
            };
            let local = chrono::Local::now();
            self.posts.push(SwarmPost {
                seq: next_seq,
                timestamp: now,
                time_label: local.format("%H:%M:%S").to_string(),
                author: "coordinator".into(),
                mentions: Vec::new(),
                workstream_id: None,
                body: format!("[stopped] {detail}"),
                kind: SwarmPostKind::Stopped,
            });
        }
    }
}

/// Resolve Antigravity's root data directory (`~/.gemini/antigravity-cli`).
pub fn antigravity_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("AGY_DATA_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".gemini").join("antigravity-cli"))
}

/// Ensure an identifier is a single safe path component under `brain/`.
fn is_safe_id(id: &str) -> bool {
    let id = id.trim();
    if id.is_empty() || id.contains(['/', '\\', '\0']) {
        return false;
    }
    let mut components = Path::new(id).components();
    matches!(components.next(), Some(std::path::Component::Normal(_)))
        && components.next().is_none()
}

/// One-shot snapshot load for an Antigravity session ID (used on history load and Tauri IPC).
pub fn load_antigravity_swarm(session_id: &str, live: bool) -> Option<SwarmState> {
    if !is_safe_id(session_id) {
        return None;
    }
    let root = antigravity_data_dir()?;
    load_swarm_from_root(&root, session_id, live)
}

/// Load a swarm snapshot from a custom Antigravity root (also used in tests).
pub fn load_swarm_from_root(root: &Path, session_id: &str, live: bool) -> Option<SwarmState> {
    if !is_safe_id(session_id) {
        return None;
    }
    let mut reader = SwarmReader::from_root(root.to_path_buf(), session_id.trim().to_owned());
    reader.poll(live)
}

#[derive(Default)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

impl FileStamp {
    fn of(path: &Path) -> Option<Self> {
        let meta = fs::metadata(path).ok()?;
        Some(Self {
            len: meta.len(),
            modified: meta.modified().ok(),
        })
    }

    fn differs(&self, other: &Self) -> bool {
        self.len != other.len || self.modified != other.modified
    }
}

#[derive(Clone, Debug)]
enum SwarmPrAction {
    None,
    CreatePr,
    CheckTask(String),
}

#[derive(Clone, Debug)]
struct PendingSwarmTool {
    step_pos: Option<usize>,
    pr_action: SwarmPrAction,
}

#[derive(Default)]
struct MemberLogCache {
    offset: u64,
    usage: AgentUsage,
    has_usage: bool,
    steps: Vec<AgentStep>,
    pending_tools: Vec<PendingSwarmTool>,
    bg_pr_tasks: HashSet<String>,
    created_prs: Vec<crate::session_groups::WorkItem>,
    started_at: Option<u64>,
    last_tool: Option<String>,
    brief: Option<String>,
    model: Option<String>,
}

fn swarm_arg_string(args: &Value, keys: &[&str]) -> Option<String> {
    let obj = args.as_object()?;
    for key in keys {
        let Some(value) = obj.get(*key) else { continue };
        let Some(raw) = value.as_str() else { continue };
        let decoded = serde_json::from_str::<String>(raw)
            .ok()
            .unwrap_or_else(|| raw.to_owned());
        let trimmed = decoded.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    None
}

fn swarm_pr_action(name: &str, args: &Value) -> SwarmPrAction {
    let lower = name.trim().to_ascii_lowercase();
    let canonical = lower.strip_prefix("run ").unwrap_or(&lower);
    if matches!(
        canonical,
        "run_command" | "bash" | "shell" | "execute" | "exec_command" | "commandexecution"
    ) {
        if let Some(cmd) = swarm_arg_string(
            args,
            &[
                "CommandLine",
                "commandLine",
                "command_line",
                "command",
                "cmd",
                "script",
            ],
        ) {
            if crate::session_groups::is_pr_create_command(&cmd) {
                return SwarmPrAction::CreatePr;
            }
        }
    } else if crate::session_groups::is_github_create_pr_tool_name(canonical) {
        return SwarmPrAction::CreatePr;
    } else if matches!(canonical, "manage_task" | "command_status") {
        if let Some(id) = swarm_arg_string(
            args,
            &[
                "TaskId",
                "taskId",
                "task_id",
                "CommandId",
                "commandId",
                "command_id",
            ],
        ) {
            return SwarmPrAction::CheckTask(id);
        }
    }
    SwarmPrAction::None
}

impl MemberLogCache {
    fn read_incremental(&mut self, path: &Path) -> bool {
        let Ok(mut file) = fs::File::open(path) else {
            return false;
        };
        let Ok(meta) = file.metadata() else {
            return false;
        };
        let size = meta.len();
        if size < self.offset {
            *self = Self::default();
        }
        if size == self.offset {
            return false;
        }
        let mut changed = false;
        while self.offset < size {
            if file.seek(SeekFrom::Start(self.offset)).is_err() {
                break;
            }
            let mut chunk = Vec::new();
            if (&mut file)
                .take(READ_CHUNK)
                .read_to_end(&mut chunk)
                .is_err()
            {
                break;
            }
            let Some(end) = chunk.iter().rposition(|b| *b == b'\n') else {
                if chunk.len() as u64 == READ_CHUNK {
                    let mut rest = Vec::new();
                    if file.read_to_end(&mut rest).is_ok() {
                        chunk.extend(rest);
                        if let Some(end) = chunk.iter().rposition(|b| *b == b'\n') {
                            changed |= self.feed(&chunk[..=end]);
                            self.offset += end as u64 + 1;
                            continue;
                        }
                    }
                }
                break;
            };
            changed |= self.feed(&chunk[..=end]);
            self.offset += end as u64 + 1;
        }
        changed
    }

    fn feed(&mut self, bytes: &[u8]) -> bool {
        let mut changed = false;
        for line in bytes.split(|b| *b == b'\n') {
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(record) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            changed = true;
            if self.started_at.is_none() {
                if let Some(ts) = record["created_at"].as_str().and_then(parse_timestamp_ms) {
                    self.started_at = Some(ts);
                }
            }
            let kind = record["type"].as_str().unwrap_or("");
            match kind {
                "SYSTEM_MESSAGE" => {
                    if self.brief.is_none() {
                        if let Some(brief) = record["content"]
                            .as_str()
                            .and_then(extract_assignment_brief)
                        {
                            self.brief = Some(brief);
                        }
                    }
                }
                "PLANNER_RESPONSE" => {
                    if let Some(model) = record["model"].as_str().filter(|m| !m.is_empty()) {
                        self.model = Some(model.to_owned());
                    }
                    let input = record["input_tokens"].as_u64().unwrap_or(0);
                    let cache_read = record["cache_read_tokens"].as_u64().unwrap_or(0);
                    let output = record["output_tokens"].as_u64().unwrap_or(0);
                    if input > 0 || cache_read > 0 || output > 0 {
                        self.has_usage = true;
                        self.usage.uncached = self.usage.uncached.saturating_add(input);
                        self.usage.cache_read = self.usage.cache_read.saturating_add(cache_read);
                        self.usage.output = self.usage.output.saturating_add(output);
                        self.usage.context_used = Some(input + cache_read + output);
                        if let Some(model) = self.model.as_deref() {
                            self.usage.context_window = Some(infer_context_window(model));
                        }
                    }
                    let step_idx = record["step_index"].as_u64().unwrap_or(0);
                    if let Some(calls) = record["tool_calls"].as_array().filter(|c| !c.is_empty()) {
                        for (ix, call) in calls.iter().enumerate() {
                            let name = call["name"].as_str().unwrap_or("tool");
                            let args = &call["args"];
                            let summary = summarize_tool_call(name, args);
                            if name != "swarm_wait" {
                                self.last_tool = Some(summary.clone());
                            }
                            let tool_uses = self.usage.tool_uses.unwrap_or(0) + 1;
                            self.usage.tool_uses = Some(tool_uses);
                            let step = AgentStep {
                                id: format!("step-{step_idx}-{ix}"),
                                kind: "tool".into(),
                                text: summary,
                                state: Some(if name == "swarm_wait" {
                                    ToolState::Completed
                                } else {
                                    ToolState::Running
                                }),
                                detail: format_tool_args(args),
                                tool_kind: Some(classify_tool_kind(name).into()),
                                preview: None,
                                detail_omitted: false,
                                display: None,
                            };
                            let pos = self.push_step(step);
                            if name != "swarm_wait" {
                                self.pending_tools.push(PendingSwarmTool {
                                    step_pos: Some(pos),
                                    pr_action: swarm_pr_action(name, args),
                                });
                            }
                        }
                    } else if let Some(text) = record["response"]
                        .as_str()
                        .or_else(|| record["content"].as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        self.push_step(AgentStep {
                            id: format!("msg-{step_idx}"),
                            kind: "message".into(),
                            text: truncate_chars(text, 280),
                            state: Some(ToolState::Completed),
                            ..AgentStep::default()
                        });
                    }
                }
                "GENERIC" => {
                    if !self.pending_tools.is_empty() {
                        let pending = self.pending_tools.remove(0);
                        let content = record["content"].as_str().unwrap_or("");
                        match pending.pr_action {
                            SwarmPrAction::CreatePr => {
                                if let Some(item) =
                                    crate::session_groups::created_pull_request_from_output(content)
                                {
                                    self.created_prs.push(item);
                                } else if let Some(task_id) =
                                    crate::session_groups::extract_background_task_id(content)
                                {
                                    self.bg_pr_tasks.insert(task_id);
                                }
                            }
                            SwarmPrAction::CheckTask(task_id) => {
                                if self.bg_pr_tasks.contains(&task_id) {
                                    if let Some(item) =
                                        crate::session_groups::created_pull_request_from_output(
                                            content,
                                        )
                                    {
                                        self.created_prs.push(item);
                                    }
                                }
                            }
                            SwarmPrAction::None => {}
                        }
                        if let Some(step) = pending.step_pos.and_then(|pos| self.steps.get_mut(pos))
                        {
                            let status = record["status"].as_str().unwrap_or("DONE");
                            step.state = Some(match status {
                                "ERROR" | "FAILED" => ToolState::Failed,
                                "CANCELLED" | "CANCELED" => ToolState::Cancelled,
                                _ => ToolState::Completed,
                            });
                            if step.detail.is_empty() && !content.is_empty() {
                                let cleaned = strip_tool_timestamps(content);
                                if !cleaned.is_empty() {
                                    step.detail = truncate_chars(&cleaned, MAX_STEP_DETAIL);
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        changed
    }

    fn push_step(&mut self, step: AgentStep) -> usize {
        if self.steps.len() >= MAX_MEMBER_STEPS {
            self.steps.remove(0);
            for pending in &mut self.pending_tools {
                pending.step_pos = match pending.step_pos {
                    Some(0) | None => None,
                    Some(ix) => Some(ix - 1),
                };
            }
        }
        self.steps.push(step);
        self.steps.len() - 1
    }
}

/// Stateful incremental reader for one Antigravity session's `.system_generated/swarm/` files.
pub struct SwarmReader {
    root: PathBuf,
    session_id: String,
    stamps: HashMap<String, FileStamp>,
    member_logs: HashMap<String, MemberLogCache>,
    last: Option<SwarmState>,
    last_live: Option<bool>,
}

impl SwarmReader {
    pub fn for_session(session_id: &str) -> Option<Self> {
        if !is_safe_id(session_id) {
            return None;
        }
        let root = antigravity_data_dir()?;
        Some(Self::from_root(root, session_id.trim().to_owned()))
    }

    pub fn from_root(root: PathBuf, session_id: String) -> Self {
        Self {
            root,
            session_id,
            stamps: HashMap::new(),
            member_logs: HashMap::new(),
            last: None,
            last_live: None,
        }
    }

    pub fn last_cloned(&self) -> Option<SwarmState> {
        self.last.clone()
    }

    fn swarm_dir(&self) -> PathBuf {
        self.root
            .join("brain")
            .join(&self.session_id)
            .join(".system_generated")
            .join("swarm")
    }

    fn subagents_dir(&self) -> PathBuf {
        self.root
            .join("brain")
            .join(&self.session_id)
            .join(".system_generated")
            .join("subagents")
    }

    fn member_transcript_path(&self, conversation_id: &str) -> PathBuf {
        self.root
            .join("brain")
            .join(conversation_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl")
    }

    /// Re-read modified swarm files and member transcripts. Returns `Some(state)`
    /// only when a swarm exists AND its state changed since the previous poll.
    pub fn poll(&mut self, live: bool) -> Option<SwarmState> {
        if !is_safe_id(&self.session_id) {
            return None;
        }
        let dir = self.swarm_dir();
        if !dir.is_dir() {
            return None;
        }
        let mut any_changed = self.last.is_none() || self.last_live != Some(live);
        for name in ["swarm.json", "members.json", "plan.json", "board.jsonl"] {
            let path = dir.join(name);
            let stamp = FileStamp::of(&path);
            match (stamp, self.stamps.get(name)) {
                (Some(next), Some(prev)) if prev.differs(&next) => {
                    self.stamps.insert(name.into(), next);
                    any_changed = true;
                }
                (Some(next), None) => {
                    self.stamps.insert(name.into(), next);
                    any_changed = true;
                }
                (None, Some(_)) => {
                    self.stamps.remove(name);
                    any_changed = true;
                }
                _ => {}
            }
        }

        // Check member transcripts for incremental updates even if board/members stayed still.
        let members_raw: Option<Value> = read_json(&dir.join("members.json"));
        let member_ids: Vec<(String, String)> = members_raw
            .as_ref()
            .and_then(|v| v["members"].as_object())
            .map(|map| {
                map.iter()
                    .filter_map(|(name, m)| {
                        let cid = m["conversation_id"].as_str()?.trim();
                        is_safe_id(cid).then(|| (name.clone(), cid.to_owned()))
                    })
                    .collect()
            })
            .unwrap_or_default();

        for (name, cid) in &member_ids {
            let log_path = self.member_transcript_path(cid);
            let cache = self.member_logs.entry(name.clone()).or_default();
            if cache.read_incremental(&log_path) {
                any_changed = true;
            }
            let subagent_file = self.subagents_dir().join(format!("{cid}.json"));
            let key = format!("subagent:{cid}");
            if let Some(next) = FileStamp::of(&subagent_file) {
                if self.stamps.get(&key).is_none_or(|prev| prev.differs(&next)) {
                    self.stamps.insert(key, next);
                    any_changed = true;
                }
            }
        }

        if !any_changed {
            return None;
        }

        self.last_live = Some(live);
        let state = self.build_state(&dir, members_raw.as_ref(), live)?;
        if self.last.as_ref() == Some(&state) {
            return None;
        }
        self.last = Some(state.clone());
        Some(state)
    }

    fn build_state(
        &self,
        dir: &Path,
        members_raw: Option<&Value>,
        live: bool,
    ) -> Option<SwarmState> {
        let swarm_meta = read_json(&dir.join("swarm.json"));
        let plan_raw = read_json(&dir.join("plan.json"));
        let board_lines = fs::read_to_string(dir.join("board.jsonl")).unwrap_or_default();

        let id = swarm_meta
            .as_ref()
            .and_then(|v| v["swarm_id"].as_str())
            .unwrap_or(&self.session_id)
            .to_owned();
        let created_at = swarm_meta
            .as_ref()
            .and_then(|v| v["created_at"].as_str())
            .and_then(parse_timestamp_ms)
            .unwrap_or_else(crate::time::now_ms);

        let title = members_raw
            .and_then(|v| v["title"].as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                plan_raw
                    .as_ref()
                    .and_then(|v| v["goal"]["title"].as_str())
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or("Swarm")
            .to_owned();

        let goal = plan_raw
            .as_ref()
            .and_then(|v| {
                v["goal"]["line"]
                    .as_str()
                    .or_else(|| v["goal"].as_str())
                    .or_else(|| v["goal"]["title"].as_str())
            })
            .unwrap_or("")
            .to_owned();

        // Collect known member names first for accurate @mention extraction.
        let mut raw_members: BTreeMap<String, &Value> = BTreeMap::new();
        if let Some(map) = members_raw.and_then(|v| v["members"].as_object()) {
            for (name, val) in map {
                raw_members.insert(name.clone(), val);
            }
        }
        let known_names: HashSet<String> = raw_members.keys().cloned().collect();

        // Parse board posts.
        let mut posts = Vec::new();
        let mut briefs_from_board: HashMap<String, String> = HashMap::new();
        let mut last_post_by_member: HashMap<String, u64> = HashMap::new();
        for line in board_lines.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let seq = v["seq"].as_u64().unwrap_or((posts.len() + 1) as u64);
            let author = v["agent"]
                .as_str()
                .or_else(|| v["author"].as_str())
                .unwrap_or("coordinator")
                .to_owned();
            let body = v["text"]
                .as_str()
                .or_else(|| v["body"].as_str())
                .unwrap_or("")
                .to_owned();
            let raw_time = v["time"].as_str().unwrap_or("");
            let timestamp = parse_timestamp_ms(raw_time).unwrap_or(created_at);
            let time_label = extract_time_label(raw_time);
            let mentions = extract_mentions(&body, &known_names);
            let kind = classify_post_kind(v["kind"].as_str(), &body);

            if kind == SwarmPostKind::Brief {
                if let Some(target) = mentions.first() {
                    if !briefs_from_board.contains_key(target) {
                        briefs_from_board.insert(target.clone(), body.clone());
                    }
                }
            }
            last_post_by_member.insert(author.clone(), timestamp);

            posts.push(SwarmPost {
                seq,
                timestamp,
                time_label,
                author,
                mentions,
                workstream_id: None,
                body,
                kind,
            });
        }
        posts.sort_by_key(|p| p.seq);

        // Build members (coordinator first, then workers sorted alphabetically, monitor last).
        let mut members = Vec::new();
        for (name, raw) in &raw_members {
            let cid = raw["conversation_id"].as_str().unwrap_or("").to_owned();
            let role = if name == "coordinator" || raw["role"].as_str() == Some("coordinator") {
                SwarmMemberRole::Coordinator
            } else if name == "monitor" || name.starts_with("monitor-") {
                SwarmMemberRole::Monitor
            } else {
                SwarmMemberRole::Worker
            };
            let subagent_state = if is_safe_id(&cid) {
                read_json(&self.subagents_dir().join(format!("{cid}.json")))
                    .and_then(|v| v["state"].as_str().map(str::to_owned))
            } else {
                None
            };
            let state = derive_member_state(raw, subagent_state.as_deref(), live);
            let raw_model = raw["applied_model"]
                .as_str()
                .or_else(|| raw["model"].as_str())
                .or_else(|| raw["desired_model"].as_str())
                .or_else(|| self.member_logs.get(name).and_then(|c| c.model.as_deref()))
                .unwrap_or("");
            let model = format_model_label(raw_model);
            let workspace = raw["workspace_mode"]
                .as_str()
                .map(SwarmWorkspaceMode::parse)
                .unwrap_or_default();
            let cache = self.member_logs.get(name);
            let started_at = cache.and_then(|c| c.started_at).unwrap_or(created_at);
            let ended_at = matches!(state, SwarmMemberState::Retired | SwarmMemberState::Stopped)
                .then(|| last_post_by_member.get(name).copied().unwrap_or(started_at));
            let now = (state == SwarmMemberState::Working)
                .then(|| cache.and_then(|c| c.last_tool.clone()))
                .flatten();
            let brief = cache
                .and_then(|c| c.brief.clone())
                .or_else(|| briefs_from_board.get(name).cloned());
            let usage = cache.filter(|c| c.has_usage).map(|c| c.usage.clone());
            let mut steps = cache.map(|c| c.steps.clone()).unwrap_or_default();
            if state != SwarmMemberState::Working {
                for step in &mut steps {
                    if step.state == Some(ToolState::Running) {
                        step.state = Some(if state == SwarmMemberState::Stopped {
                            ToolState::Cancelled
                        } else {
                            ToolState::Completed
                        });
                    }
                }
            }
            let mut created_pull_requests = Vec::new();
            if let Some(cache) = cache {
                for item in cache.created_prs.iter().rev() {
                    if !created_pull_requests
                        .iter()
                        .any(|seen: &crate::session_groups::WorkItem| seen.same(item))
                    {
                        created_pull_requests.push(item.clone());
                    }
                }
            }
            members.push(SwarmMember {
                name: name.clone(),
                conversation_id: cid,
                role,
                state,
                model,
                workspace,
                started_at,
                ended_at,
                now,
                last_post_at: last_post_by_member.get(name).copied(),
                brief,
                usage,
                steps,
                created_pull_requests,
            });
        }
        members.sort_by(|a, b| {
            let rank = |role: SwarmMemberRole| match role {
                SwarmMemberRole::Coordinator => 0u8,
                SwarmMemberRole::Worker => 1,
                SwarmMemberRole::Monitor => 2,
            };
            rank(a.role)
                .cmp(&rank(b.role))
                .then_with(|| a.name.cmp(&b.name))
        });

        // Parse workstreams from plan.json and link posts to workstreams.
        let workstreams = build_workstreams(plan_raw.as_ref(), &members, &posts);
        for post in &mut posts {
            if let Some(ws) = workstreams.iter().find(|ws| {
                ws.owners
                    .iter()
                    .any(|owner| owner == &post.author || post.mentions.iter().any(|m| m == owner))
            }) {
                post.workstream_id = Some(ws.id.clone());
            }
        }

        let model_summary = summarize_models(&members);

        let any_working = members.iter().any(|m| m.state == SwarmMemberState::Working);
        let coordinator_done = posts.iter().rev().any(|p| {
            p.author == "coordinator"
                && (p.kind == SwarmPostKind::Done || p.body.contains("[done]"))
        });
        let latest_stall = posts.last().is_some_and(|p| p.kind == SwarmPostKind::Stall);
        let latest_stopped = posts
            .last()
            .is_some_and(|p| p.kind == SwarmPostKind::Stopped);
        let all_stopped = !members.is_empty()
            && members.iter().all(|m| {
                matches!(
                    m.state,
                    SwarmMemberState::Stopped | SwarmMemberState::Retired
                )
            })
            && members.iter().any(|m| m.state == SwarmMemberState::Stopped);

        let status = if latest_stopped || all_stopped {
            SwarmStatus::Stopped
        } else if latest_stall {
            SwarmStatus::Stalled
        } else if any_working || (live && !coordinator_done) {
            SwarmStatus::Working
        } else {
            SwarmStatus::Done
        };

        if members.is_empty() && posts.is_empty() && swarm_meta.is_none() {
            return None;
        }

        Some(SwarmState {
            id,
            title,
            goal,
            status,
            model_summary,
            workstreams,
            members,
            posts,
        })
    }
}

fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn derive_member_state(raw: &Value, subagent_state: Option<&str>, live: bool) -> SwarmMemberState {
    let killed = raw["killed"].as_bool().unwrap_or(false);
    let phase = raw["phase"].as_str().unwrap_or("").to_ascii_uppercase();
    let desired = raw["desired_state"]
        .as_str()
        .unwrap_or("")
        .to_ascii_uppercase();
    let wake_mode = raw["wake_mode"].as_str().unwrap_or("").to_ascii_lowercase();

    if killed
        || phase == "KILLED"
        || desired == "KILLED"
        || subagent_state == Some("SUBAGENT_STATE_KILLED")
    {
        return SwarmMemberState::Retired;
    }
    if phase == "STOPPED"
        || desired == "STOPPED"
        || subagent_state == Some("SUBAGENT_STATE_STOPPED")
    {
        return SwarmMemberState::Stopped;
    }
    if live && (wake_mode == "working" || phase == "WORKING") {
        return SwarmMemberState::Working;
    }
    SwarmMemberState::Waiting
}

fn build_workstreams(
    plan: Option<&Value>,
    members: &[SwarmMember],
    posts: &[SwarmPost],
) -> Vec<SwarmWorkstream> {
    let Some(plan) = plan else {
        return Vec::new();
    };
    let tasks_obj = plan["tasks"].as_object();
    let done_authors: HashSet<&str> = posts
        .iter()
        .filter(|p| p.kind == SwarmPostKind::Done || p.body.to_ascii_lowercase().contains("[done]"))
        .map(|p| p.author.as_str())
        .collect();
    let review_authors: HashSet<&str> = posts
        .iter()
        .filter(|p| {
            p.kind == SwarmPostKind::Review || p.body.to_ascii_lowercase().contains("[review]")
        })
        .map(|p| p.author.as_str())
        .collect();
    let coordinator_done = done_authors.contains("coordinator");

    let member_by_name: HashMap<&str, &SwarmMember> =
        members.iter().map(|m| (m.name.as_str(), m)).collect();

    let mut out = Vec::new();
    if let Some(threads) = plan["threads"].as_array() {
        for (ix, thread) in threads.iter().enumerate() {
            let id = thread["id"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("thread-{}", ix + 1));
            let title = thread["title"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Workstream")
                .to_owned();
            let goal = thread["goal"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);
            let task_ids: Vec<String> = thread["tasks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| t.as_str().map(str::to_owned))
                .collect();

            let total = task_ids.len().max(1);
            let mut done = 0usize;
            let mut any_working = false;
            let mut any_review = false;
            let mut owners = Vec::new();

            for task_id in &task_ids {
                if member_by_name.contains_key(task_id.as_str()) && !owners.contains(task_id) {
                    owners.push(task_id.clone());
                }
                let explicit_status = tasks_obj
                    .and_then(|map| map.get(task_id))
                    .and_then(|entry| entry.get("status"))
                    .and_then(Value::as_str);
                let is_done = match explicit_status.map(|s| s.to_ascii_lowercase()) {
                    Some(ref s) if matches!(s.as_str(), "done" | "completed" | "complete") => true,
                    Some(_) => false,
                    None => {
                        done_authors.contains(task_id.as_str())
                            || coordinator_done
                            || member_by_name
                                .get(task_id.as_str())
                                .is_some_and(|m| m.state == SwarmMemberState::Retired)
                            || posts.iter().any(|p| {
                                p.kind == SwarmPostKind::Done
                                    && p.body
                                        .to_ascii_lowercase()
                                        .contains(&task_id.to_ascii_lowercase())
                            })
                    }
                };
                if is_done {
                    done += 1;
                } else {
                    if member_by_name
                        .get(task_id.as_str())
                        .is_some_and(|m| m.state == SwarmMemberState::Working)
                    {
                        any_working = true;
                    }
                    if review_authors.contains(task_id.as_str()) {
                        any_review = true;
                    }
                }
            }
            if owners.is_empty() {
                for m in members {
                    if m.role == SwarmMemberRole::Worker
                        && title
                            .to_ascii_lowercase()
                            .contains(&m.name.to_ascii_lowercase())
                    {
                        owners.push(m.name.clone());
                    }
                }
            }
            let status = if done >= total {
                SwarmWorkstreamStatus::Done
            } else if any_review && !any_working {
                SwarmWorkstreamStatus::Review
            } else {
                SwarmWorkstreamStatus::Working
            };
            out.push(SwarmWorkstream {
                id,
                title,
                goal,
                done: done.min(total),
                total,
                status,
                owners,
            });
        }
    }
    out
}

fn summarize_models(members: &[SwarmMember]) -> String {
    let mut unique: Vec<String> = Vec::new();
    for m in members {
        if !m.model.is_empty() && !unique.contains(&m.model) {
            unique.push(m.model.clone());
        }
    }
    match unique.len() {
        0 => String::new(),
        1 => format!("all on {}", unique[0]),
        _ => unique.join(" · "),
    }
}

pub fn format_model_label(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    let lower = raw.to_ascii_lowercase();
    let effort_suffix = [
        ("-xhigh", " (Extra High)"),
        ("-high", " (High)"),
        ("-medium", " (Medium)"),
        ("-low", " (Low)"),
        ("-minimal", " (Minimal)"),
    ]
    .iter()
    .find_map(|(suffix, label)| lower.strip_suffix(suffix).map(|base| (base, *label)));

    let (base, suffix) = effort_suffix.unwrap_or((lower.as_str(), ""));
    let pretty_base = match base {
        "gemini-4-neon" => "Gemini 4 Neon".into(),
        "gemini-3.8-flash" => "Gemini 3.8 Flash".into(),
        "gemini-3-flash" => "Gemini 3 Flash".into(),
        "gemini-3.1-pro" => "Gemini 3.1 Pro".into(),
        "gemini-2.5-pro" => "Gemini 2.5 Pro".into(),
        "gemini-2.5-flash" => "Gemini 2.5 Flash".into(),
        "claude-opus-5-5" | "claude-opus-5.5" | "opus-5.5" => "Opus 5.5".into(),
        "claude-sonnet-4-6" | "claude-sonnet-4.6" => "Sonnet 4.6".into(),
        _ => base
            .split(['-', '_'])
            .filter(|part| !part.is_empty())
            .map(|part| {
                let mut chars = part.chars();
                match chars.next() {
                    Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                    None => String::new(),
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    };
    format!("{pretty_base}{suffix}")
}

fn infer_context_window(model: &str) -> u64 {
    let lower = model.to_ascii_lowercase();
    if lower.contains("gemini") {
        1_048_576
    } else {
        200_000
    }
}

fn extract_mentions(body: &str, known: &HashSet<String>) -> Vec<String> {
    let mut mentions = Vec::new();
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' {
            let preceded_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if preceded_ok {
                let start = i + 1;
                let mut end = start;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'-' | b'_'))
                {
                    end += 1;
                }
                if end > start {
                    let token = &body[start..end];
                    if (known.is_empty() || known.contains(token) || token == "all")
                        && !mentions.iter().any(|m| m == token)
                    {
                        mentions.push(token.to_owned());
                    }
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }
    mentions
}

fn classify_post_kind(explicit: Option<&str>, body: &str) -> SwarmPostKind {
    if let Some(kind) = explicit {
        match kind.trim().to_ascii_lowercase().as_str() {
            "brief" => return SwarmPostKind::Brief,
            "done" => return SwarmPostKind::Done,
            "review" => return SwarmPostKind::Review,
            "stall" => return SwarmPostKind::Stall,
            "stopped" => return SwarmPostKind::Stopped,
            _ => {}
        }
    }
    let lower = body.to_ascii_lowercase();
    if lower.contains("[stopped]") {
        SwarmPostKind::Stopped
    } else if lower.contains("[stall]") {
        SwarmPostKind::Stall
    } else if lower.contains("[done]") || body.contains("✓ done") {
        SwarmPostKind::Done
    } else if lower.contains("[review]") {
        SwarmPostKind::Review
    } else {
        SwarmPostKind::Post
    }
}

fn parse_timestamp_ms(raw: &str) -> Option<u64> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return u64::try_from(dt.timestamp_millis()).ok();
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S") {
        if let Some(local) = chrono::Local.from_local_datetime(&naive).earliest() {
            return u64::try_from(local.timestamp_millis()).ok();
        }
        return u64::try_from(naive.and_utc().timestamp_millis()).ok();
    }
    None
}

fn extract_time_label(raw: &str) -> String {
    let raw = raw.trim();
    if let Some(at) = raw.find('T') {
        let rest = &raw[at + 1..];
        let label: String = rest.chars().take(8).collect();
        if label.chars().count() >= 8 {
            return label;
        }
    }
    if let Some((_, time)) = raw.split_once(' ') {
        let label: String = time.chars().take(8).collect();
        if label.chars().count() >= 5 {
            return label;
        }
    }
    raw.to_owned()
}

fn extract_assignment_brief(content: &str) -> Option<String> {
    let marker = "Your assignment";
    let start = content.find(marker)?;
    let rest = &content[start..];
    let after_colon = rest.find(":\n\n").map(|ix| &rest[ix + 3..]).unwrap_or(rest);
    let end = after_colon
        .find("\n</SYSTEM_MESSAGE>")
        .unwrap_or(after_colon.len());
    let cleaned = after_colon[..end].trim();
    (!cleaned.is_empty()).then(|| cleaned.to_owned())
}

fn summarize_tool_call(name: &str, args: &Value) -> String {
    let arg_str = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .map(|s| s.trim_matches('"').trim())
            .filter(|s| !s.is_empty())
    };
    match name {
        "post_message" => {
            let preview = arg_str("text")
                .map(|t| truncate_chars(t, 72))
                .unwrap_or_else(|| "board message".into());
            format!("Post to board · {preview}")
        }
        "swarm_wait" => "Wait on board".into(),
        "swarm" => {
            let action = arg_str("action").unwrap_or("status");
            if let Some(target) = arg_str("name") {
                format!("Swarm {action} @{target}")
            } else if let Some(title) = arg_str("title") {
                format!("Swarm title \"{title}\"")
            } else {
                format!("Swarm {action}")
            }
        }
        "read_file" | "view_file" => {
            let path = arg_str("Path").or_else(|| arg_str("path")).unwrap_or("");
            let leaf = path.rsplit('/').next().unwrap_or(path);
            if leaf.is_empty() {
                "Read file".into()
            } else {
                format!("Read {leaf}")
            }
        }
        "edit_file" | "write_file" => {
            let path = arg_str("Path").or_else(|| arg_str("path")).unwrap_or("");
            let leaf = path.rsplit('/').next().unwrap_or(path);
            if leaf.is_empty() {
                "Edit file".into()
            } else {
                format!("Edit {leaf}")
            }
        }
        "run_command" => {
            let cmd = arg_str("CommandLine")
                .or_else(|| arg_str("command"))
                .map(|c| truncate_chars(c, 64))
                .unwrap_or_else(|| "shell command".into());
            format!("Run {cmd}")
        }
        _ => name.replace('_', " "),
    }
}

fn classify_tool_kind(name: &str) -> &'static str {
    match name {
        "read_file" | "view_file" => "read",
        "edit_file" | "write_file" => "edit",
        "run_command" => "execute",
        "search_web" | "grep_search" | "find_by_name" => "search",
        _ => "other",
    }
}

fn format_tool_args(args: &Value) -> String {
    if args.is_null() {
        return String::new();
    }
    let text = if let Some(s) = args.as_str() {
        s.to_owned()
    } else {
        serde_json::to_string_pretty(args).unwrap_or_default()
    };
    truncate_chars(&text, MAX_STEP_DETAIL)
}

fn strip_tool_timestamps(content: &str) -> String {
    content
        .lines()
        .filter(|line| !line.starts_with("Created At:") && !line.starts_with("Completed At:"))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

fn truncate_chars(text: &str, max: usize) -> String {
    let mut chars = text.chars();
    let taken: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write(path: &Path, body: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, body).unwrap();
    }

    #[test]
    fn loads_real_antigravity_swarm_layout_and_member_transcripts() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let sid = "ec9ae601-9f4c-40a4-94d7-94d3d48eb146";
        let con_id = "2c02a49e-eb79-414c-854b-92a31cbc2667";
        let pro_id = "61a5768c-cb07-4e3a-a502-195d1f97760a";
        let swarm_dir = root.join("brain").join(sid).join(".system_generated/swarm");

        write(
            &swarm_dir.join("swarm.json"),
            r#"{"version":1,"backend":"local","swarm_id":"ec9ae601-9f4c-40a4-94d7-94d3d48eb146","created_at":"2026-11-29T01:33:56Z"}"#,
        );
        write(
            &swarm_dir.join("plan.json"),
            r#"{"goal":{"title":"Tabs vs Spaces Mini-Debate","line":"Two workers debate tabs vs spaces in two short rounds."},"tasks":{"pro":"Argue for tabs","con":"Argue for spaces"},"threads":[{"id":"t-debate","title":"Tabs vs spaces debate","goal":"Exchange arguments.","tasks":["pro","con"]}]}"#,
        );
        write(
            &swarm_dir.join("members.json"),
            &format!(
                r#"{{
  "title": "Tabs vs Spaces Mini-Debate",
  "members": {{
    "coordinator": {{"conversation_id":"{sid}","role":"coordinator","desired_state":"RUNNING","phase":"RUNNING","wake_mode":"mentions","killed":false,"model":"gemini-4-neon-medium","workspace_mode":"inherit"}},
    "pro": {{"conversation_id":"{pro_id}","role":"worker","desired_state":"RUNNING","phase":"RUNNING","wake_mode":"working","killed":false,"model":"gemini-3.8-flash-low","workspace_mode":"share"}},
    "con": {{"conversation_id":"{con_id}","role":"worker","desired_state":"KILLED","phase":"KILLED","wake_mode":"working","killed":true,"model":"gemini-3.8-flash-low","workspace_mode":"inherit"}}
  }}
}}"#
            ),
        );
        write(
            &swarm_dir.join("board.jsonl"),
            concat!(
                r#"{"seq":1,"agent":"coordinator","text":"@pro Argue FOR tabs.","time":"2026-11-29 04:33:57","kind":"brief"}"#,
                "\n",
                r#"{"seq":2,"agent":"con","text":"@coordinator [done] Spaces win.","time":"2026-11-29 04:34:07"}"#,
                "\n"
            ),
        );
        write(
            &root
                .join("brain")
                .join(pro_id)
                .join(".system_generated/logs/transcript.jsonl"),
            concat!(
                r#"{"step_index":1,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-11-29T01:33:58Z","content":"<SYSTEM_MESSAGE>\nYou have just started. Your assignment (recorded on the board as #1 for @pro):\n\nArgue for tabs cleanly.\n</SYSTEM_MESSAGE>"}"#,
                "\n",
                r#"{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-29T01:34:00Z","model":"gemini-3.8-flash-low","input_tokens":12000,"cache_read_tokens":4000,"output_tokens":320,"tool_calls":[{"name":"post_message","args":{"text":"@con Tabs are semantic."}}]}"#,
                "\n",
                r#"{"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-11-29T01:34:01Z","content":"Created At: 04:34:01\n{\"status\":\"posted\",\"seq\":3}"}"#,
                "\n"
            ),
        );

        let mut reader = SwarmReader::from_root(root.to_path_buf(), sid.into());
        let state = reader.poll(true).expect("swarm loaded");
        assert_eq!(state.title, "Tabs vs Spaces Mini-Debate");
        assert_eq!(state.status, SwarmStatus::Working);
        assert_eq!(state.workstreams.len(), 1);
        assert_eq!(state.workstreams[0].done, 1);
        assert_eq!(state.workstreams[0].total, 2);
        assert_eq!(state.posts.len(), 2);
        assert_eq!(state.posts[0].mentions, vec!["pro"]);
        assert_eq!(state.posts[1].kind, SwarmPostKind::Done);

        let pro = state.members.iter().find(|m| m.name == "pro").unwrap();
        assert_eq!(pro.state, SwarmMemberState::Working);
        assert_eq!(pro.workspace, SwarmWorkspaceMode::Share);
        assert_eq!(pro.model, "Gemini 3.8 Flash (Low)");
        assert_eq!(pro.brief.as_deref(), Some("Argue for tabs cleanly."));
        let usage = pro.usage.as_ref().unwrap();
        assert_eq!(usage.uncached, 12_000);
        assert_eq!(usage.cache_read, 4_000);
        assert_eq!(usage.output, 320);
        assert_eq!(pro.steps.len(), 1);
        assert_eq!(pro.steps[0].state, Some(ToolState::Completed));

        // Second poll with no changes returns None.
        assert!(reader.poll(true).is_none());

        // Transitioning live -> false settles working members and status even without file changes.
        let settled = reader.poll(false).expect("live->false emits settled state");
        assert_eq!(settled.status, SwarmStatus::Done);
        assert_eq!(
            settled
                .members
                .iter()
                .find(|m| m.name == "pro")
                .unwrap()
                .state,
            SwarmMemberState::Waiting
        );
        assert!(reader.poll(false).is_none());

        // Stop all transitions active & waiting members to stopped while leaving retired alone.
        let mut stopped = state.clone();
        stopped.stop_all();
        assert_eq!(stopped.status, SwarmStatus::Stopped);
        assert_eq!(
            stopped
                .members
                .iter()
                .find(|m| m.name == "pro")
                .unwrap()
                .state,
            SwarmMemberState::Stopped
        );
        assert_eq!(
            stopped
                .members
                .iter()
                .find(|m| m.name == "con")
                .unwrap()
                .state,
            SwarmMemberState::Retired
        );
        assert_eq!(stopped.posts.last().unwrap().kind, SwarmPostKind::Stopped);
    }

    #[test]
    fn rejects_path_traversal_handles_unicode_timestamps_and_empty_tool_calls() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        assert!(load_swarm_from_root(root, "../escape", true).is_none());
        assert!(load_swarm_from_root(root, "a/b", true).is_none());
        assert!(load_swarm_from_root(root, "..", true).is_none());
        assert!(load_swarm_from_root(root, "", true).is_none());

        // Non-ASCII timestamps never panic during label extraction.
        assert_eq!(extract_time_label("2026-11-29Tééééééééé"), "éééééééé");
        assert_eq!(extract_time_label("2026-11-29 ğüşıöç"), "ğüşıöç");

        // Empty tool_calls array still records the assistant text response step.
        let mut cache = MemberLogCache::default();
        let line = r#"{"step_index":4,"type":"PLANNER_RESPONSE","tool_calls":[],"response":"Finished review."}"#;
        assert!(cache.feed(line.as_bytes()));
        assert_eq!(cache.steps.len(), 1);
        assert_eq!(cache.steps[0].kind, "message");
        assert_eq!(cache.steps[0].text, "Finished review.");
    }

    #[test]
    fn member_log_captures_pull_requests_from_run_command_async_and_mcp() {
        let mut cache = MemberLogCache::default();
        let lines = [
            // Direct run_command with JSON-quoted CommandLine (as agy writes in transcript.jsonl).
            r#"{"step_index":1,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"gh pr create --fill\""}}]}"#,
            r#"{"step_index":2,"type":"GENERIC","status":"DONE","content":"Created At: 2026-11-30\nhttps://github.com/acme/app/pull/201\n"}"#,
            // Non-PR command must be ignored.
            r#"{"step_index":3,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"gh pr view 999\""}}]}"#,
            r#"{"step_index":4,"type":"GENERIC","status":"DONE","content":"https://github.com/acme/app/pull/999\n"}"#,
            // Backgrounded run_command followed by manage_task status.
            r#"{"step_index":5,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"gh pr create --draft\""}}]}"#,
            r#"{"step_index":6,"type":"GENERIC","status":"DONE","content":"Task ID: task-55"}"#,
            r#"{"step_index":7,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"manage_task","args":{"Action":"\"status\"","TaskId":"\"task-55\""}}]}"#,
            r#"{"step_index":8,"type":"GENERIC","status":"DONE","content":"https://github.com/acme/app/pull/202\n"}"#,
            // GitHub MCP create_pull_request.
            r#"{"step_index":9,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"mcp_github_create_pull_request","args":{"owner":"\"acme\"","repo":"\"app\""}}]}"#,
            r#"{"step_index":10,"type":"GENERIC","status":"DONE","content":"{\"html_url\":\"https://github.com/acme/app/pull/203\"}"}"#,
        ];
        assert!(cache.feed(lines.join("\n").as_bytes()));
        let numbers: Vec<u64> = cache.created_prs.iter().map(|p| p.number).collect();
        assert_eq!(numbers, vec![201, 202, 203]);
    }
}
