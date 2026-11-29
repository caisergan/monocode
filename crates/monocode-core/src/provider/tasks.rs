//! Keep delegated traffic under its real parent, rather than merging it into
//! the assistant's answer or allowing a child completion to finish the turn.
use super::*;
use crate::tool::subagent_transcript::{self, RequestUsage, SubagentTranscript};
use crate::tool::tasks::{AgentRun, AgentStep, AgentUsage, Panel, TaskList};

/// How often a running run's own transcript is read again.
const SUBAGENT_POLL: Duration = Duration::from_millis(1_500);
/// Faster poll cadence while an ACP child's descriptor or log has not appeared on disk yet.
const SUBAGENT_RESOLVE_POLL: Duration = Duration::from_millis(250);
/// How many reads a transcript may be missing before the stream's own numbers
/// stay in charge: Claude names the file before it writes to it.
const TRANSCRIPT_MISSES: u32 = 15;

/// What is known of one delegated run's tokens, by the call that spawned it.
struct SubagentTally {
    /// Usage as the parent's stream mirrored it: output counts are early
    /// snapshots, so it only stands in until the transcript can be read.
    streamed: HashMap<String, RequestUsage>,
    last_streamed: Option<String>,
    model: Option<String>,
    /// The task's own report: `total_tokens` is about its context size.
    task: Option<TaskUsage>,
    transcript: Option<SubagentTranscript>,
    read: bool,
    misses: u32,
    running: bool,
}
impl Default for SubagentTally {
    fn default() -> Self {
        Self {
            streamed: HashMap::new(),
            last_streamed: None,
            model: None,
            task: None,
            transcript: None,
            read: false,
            misses: 0,
            running: true,
        }
    }
}
#[derive(Clone, Copy)]
struct TaskUsage {
    total_tokens: Option<u64>,
    tool_uses: Option<u64>,
    duration_ms: Option<u64>,
}
fn task_usage(value: &Value) -> Option<TaskUsage> {
    let usage = value.as_object()?;
    let pick = |key: &str| usage.get(key).and_then(Value::as_u64);
    let (total_tokens, tool_uses) = (pick("total_tokens"), pick("tool_uses"));
    (total_tokens.is_some() || tool_uses.is_some()).then(|| TaskUsage {
        total_tokens,
        tool_uses,
        duration_ms: pick("duration_ms"),
    })
}

#[derive(Default)]
pub(super) struct Activities {
    main_thread: Option<String>,
    owners: HashMap<String, String>,
    pending: Vec<Value>,
    reported_states: HashMap<String, ToolState>,
    pub(super) background_calls: std::collections::HashSet<String>,
    pub(super) claude_background: HashMap<String, String>,
    pub(super) claude_pending: std::collections::HashSet<String>,
    /// Every running Claude task in start order, as claude.ts's backgroundTasks.
    pub(super) claude_tasks: Vec<BackgroundTask>,
    /// What the UI was last told the yielded turn is waiting on.
    pub(super) published: Vec<BackgroundTask>,
    tallies: HashMap<String, SubagentTally>,
    model_windows: HashMap<String, u64>,
    subagents_read_at: Option<Instant>,
    /// Updates from replying to a control, sent on with the next tick.
    queued: Vec<Event>,
    /// DSH subagents by their spawning call id. DSH sends nothing of a child's
    /// work over ACP, so each is found by its own session log on disk and read
    /// from there, like a Hermes live log.
    pub(super) dsh_children: HashMap<String, DshChild>,
    /// Antigravity (`agy`) subagents by their spawning `invoke_subagent` call id.
    /// `agy acp` completes the spawn tool immediately and never streams child
    /// progress over ACP, so each child is discovered via its parent-scoped
    /// descriptor JSON and read from its own `transcript.jsonl`.
    pub(super) agy_children: HashMap<String, AgyChild>,
    #[cfg(test)]
    pub(super) agy_brain_override: Option<std::path::PathBuf>,
}
impl Activities {
    pub(super) fn agy_child_done(&self, call: &str) -> bool {
        self.agy_children.get(call).is_some_and(|child| child.done)
    }
    pub(super) fn agy_child_has_transcript_model(&self, call: &str) -> bool {
        self.tallies
            .get(call)
            .and_then(|tally| tally.transcript.as_ref())
            .and_then(SubagentTranscript::model)
            .is_some()
    }
}
/// One DSH subagent tracked from its spawning tool call to its child log.
pub(super) struct DshChild {
    /// The subagent's label, which is its child session's descriptor label.
    label: String,
    /// When the spawning call was seen, in ms: its child log is newer.
    since: u64,
    /// The child session log, once found by its parent and label.
    path: Option<std::path::PathBuf>,
    /// Set once the child's run has ended and the row has been finished.
    done: bool,
}
/// One Antigravity (`agy`) subagent tracked from its spawning tool call to its
/// descriptor and child `transcript.jsonl`.
pub(super) struct AgyChild {
    role: String,
    type_name: String,
    since: u64,
    child_id: Option<String>,
    descriptor_path: Option<std::path::PathBuf>,
    done: bool,
}
fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}
fn state(status: &str) -> Option<ToolState> {
    match status.to_lowercase().as_str() {
        "completed" | "complete" | "done" | "finished" | "closed" | "stopped" => {
            Some(ToolState::Completed)
        }
        "failed" | "error" | "errored" | "notfound" | "not_found" => Some(ToolState::Failed),
        "interrupted" | "cancelled" | "canceled" | "killed" | "aborted" => {
            Some(ToolState::Cancelled)
        }
        "running" | "inprogress" | "in_progress" | "pending" => Some(ToolState::Running),
        _ => None,
    }
}
impl Protocol {
    pub(super) fn activity(&mut self, value: &Value, events: &mut Vec<Event>) -> bool {
        match self.request.kind {
            Kind::Codex => self.codex_activity(value, events),
            Kind::Claude => self.claude_activity(value, events),
            _ => false,
        }
    }
    fn agent_step(
        &mut self,
        parent: &str,
        step: AgentStep,
        model: Option<&str>,
        events: &mut Vec<Event>,
    ) {
        let Some(tool) = self.tools.get_mut(parent) else {
            return;
        };
        let Some(run) = tool.agent_mut() else { return };
        if let Some(model) = model {
            run.model = Some(model.into());
        }
        run.upsert(step);
        events.push(Event::Tool(tool.clone()));
    }
    fn codex_activity(&mut self, value: &Value, events: &mut Vec<Event>) -> bool {
        if value["id"] == 2 {
            if let Some(id) = text(&value["result"]["thread"]["id"]) {
                self.activities.main_thread = Some(id.into());
            }
        }
        let p = &value["params"];
        let method = value["method"].as_str().unwrap_or("");
        // Approval/question requests still go through the shared approval UI.
        if value.get("id").is_some()
            && (method.ends_with("/requestApproval") || method == "item/tool/requestUserInput")
        {
            return false;
        }
        let thread = text(&p["threadId"])
            .or_else(|| text(&p["thread_id"]))
            .or_else(|| text(&p["thread"]["id"]));
        if let Some(parent) = thread
            .and_then(|id| self.activities.owners.get(id))
            .cloned()
        {
            self.codex_child(&parent, method, p, events);
            return true;
        }
        if let (Some(thread), Some(main)) = (thread, self.activities.main_thread.as_deref()) {
            if thread != main {
                // A child can speak before its spawn snapshot identifies it.
                if matches!(
                    method,
                    "item/started"
                        | "item/completed"
                        | "turn/completed"
                        | "turn/aborted"
                        | "thread/started"
                ) && self.activities.pending.len() < 64
                    && value.to_string().len() <= 16 * 1024
                {
                    self.activities.pending.push(value.clone());
                }
                return true;
            }
        }
        if method == "turn/completed" {
            for item in p["turn"]["items"].as_array().into_iter().flatten() {
                if matches!(
                    item["type"].as_str(),
                    Some("collabAgentToolCall" | "subAgentActivity")
                ) {
                    self.codex_activity(&json!({"method":"item/completed","params":{"threadId":thread,"item":item}}), events);
                }
            }
        }
        if method == "turn/plan/updated" {
            let Some(list) = TaskList::from_value(p) else {
                return true;
            };
            let Some(turn) = text(&p["turnId"]).or(self.active_turn.as_deref()) else {
                return true;
            };
            let id = format!("plan:{turn}");
            let tool = self
                .tools
                .entry(id.clone())
                .or_insert_with(|| ToolCall::new(&id, "update_plan"));
            tool.input = p.to_string();
            tool.panel = Some(Panel::Tasks(list));
            tool.state = ToolState::Completed; // A received snapshot, not a claim its tasks finished.
            events.push(Event::Tool(tool.clone()));
            return true;
        }
        if !matches!(method, "item/started" | "item/completed") {
            return false;
        }
        let item = &p["item"];
        if !matches!(
            item["type"].as_str(),
            Some("collabAgentToolCall" | "subAgentActivity")
        ) {
            return false;
        }
        let Some(id) = text(&item["id"]) else {
            return true;
        };
        let action = item["tool"].as_str().unwrap_or("");
        let mut ids: Vec<String> = ["agentThreadId", "agent_thread_id"]
            .iter()
            .filter_map(|key| text(&item[*key]).map(str::to_owned))
            .collect();
        for receiver in item
            .get("receiverThreadIds")
            .or_else(|| item.get("receiver_thread_ids"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(receiver) = text(receiver) {
                ids.push(receiver.into());
            }
        }
        let states = item
            .get("agentsStates")
            .or_else(|| item.get("agents_states"))
            .and_then(Value::as_object);
        if let Some(states) = states {
            ids.extend(states.keys().cloned());
        }
        ids.sort();
        ids.dedup();
        let spawn =
            matches!(action, "spawnAgent" | "resumeAgent") || item["type"] == "subAgentActivity";
        if spawn {
            let existing = ids
                .iter()
                .find_map(|id| self.activities.owners.get(id))
                .cloned();
            let owner = existing.as_deref().unwrap_or(id);
            let tool = self
                .tools
                .entry(owner.into())
                .or_insert_with(|| ToolCall::new(owner, "collabAgentToolCall"));
            if tool.panel.is_none() {
                tool.panel = Some(Panel::Agent(Box::default()));
            }
            tool.input = item.to_string();
            if let Some(run) = tool.agent_mut() {
                for id in &ids {
                    if !run.ids.contains(id) {
                        run.ids.push(id.clone());
                    }
                    self.activities
                        .owners
                        .entry(id.clone())
                        .or_insert_with(|| owner.into());
                }
                // A second item may describe an already-named child. Keep the
                // original task title, but let it fill a missing path label.
                if owner == id || (run.name.is_none() && run.brief.is_empty()) {
                    if let Some(name) = AgentRun::from_input(item).name {
                        run.name = Some(name);
                    }
                }
                if let Some(model) = text(&item["model"]) {
                    run.model = Some(model.into());
                }
                if let Some(brief) = text(&item["prompt"]).or_else(|| text(&item["description"])) {
                    run.brief = brief.into();
                }
            }
            // The spawn RPC returning does not mean the agent has completed.
            if item["status"] == "failed" || item["kind"] == "interrupted" {
                tool.state = ToolState::Failed;
                if let Some(message) =
                    text(&item["error"]["message"]).or_else(|| text(&item["message"]))
                {
                    tool.output = message.into();
                    tool.bound_output();
                }
            }
            events.push(Event::Tool(tool.clone()));
        }
        if let Some(states) = states {
            for (thread, reported) in states {
                if let Some(status) = reported["status"].as_str().and_then(state) {
                    self.settle_child(thread, status, text(&reported["message"]), events);
                }
            }
        }
        let pending = std::mem::take(&mut self.activities.pending);
        for frame in pending {
            let thread =
                text(&frame["params"]["threadId"]).or_else(|| text(&frame["params"]["thread_id"]));
            if let Some(owner) = thread
                .and_then(|id| self.activities.owners.get(id))
                .cloned()
            {
                self.codex_child(
                    &owner,
                    frame["method"].as_str().unwrap_or(""),
                    &frame["params"],
                    events,
                );
            } else {
                self.activities.pending.push(frame);
            }
        }
        true
    }
    fn codex_child(&mut self, parent: &str, method: &str, params: &Value, events: &mut Vec<Event>) {
        if method == "thread/started" {
            if let Some(model) = text(&params["thread"]["model"]) {
                if let Some(tool) = self.tools.get_mut(parent) {
                    if let Some(run) = tool.agent_mut() {
                        run.model = Some(model.into());
                    }
                    events.push(Event::Tool(tool.clone()));
                }
            }
        } else if matches!(method, "item/started" | "item/completed") {
            let item = &params["item"];
            let Some(id) = text(&item["id"]) else { return };
            let kind = item["type"].as_str().unwrap_or("");
            if matches!(kind, "agentMessage" | "reasoning") {
                if method != "item/completed" {
                    return;
                }
                let narration = text(&item["text"]).map(str::to_owned).unwrap_or_else(|| {
                    item["summary"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|part| text(&part["text"]))
                        .collect::<Vec<_>>()
                        .join("\n")
                });
                if !narration.is_empty() {
                    self.agent_step(
                        parent,
                        AgentStep {
                            id: id.into(),
                            kind: if kind == "reasoning" {
                                "reasoning"
                            } else {
                                "message"
                            }
                            .into(),
                            text: narration,
                            state: None,
                            detail: String::new(),
                            ..AgentStep::default()
                        },
                        None,
                        events,
                    );
                }
            } else {
                let mut child_events = Vec::new();
                self.codex_tool(item, method == "item/completed", &mut child_events);
                for child in child_events {
                    if let Event::Tool(child) = child {
                        self.agent_step(parent, AgentStep::from_tool_call(&child), None, events);
                    }
                }
            }
        } else if matches!(method, "turn/completed" | "turn/aborted") {
            if let (Some(thread), Some(status)) = (
                text(&params["threadId"]).or_else(|| text(&params["thread_id"])),
                params["turn"]["status"]
                    .as_str()
                    .and_then(state)
                    .or_else(|| (method == "turn/aborted").then_some(ToolState::Cancelled)),
            ) {
                self.settle_child(
                    thread,
                    status,
                    text(&params["turn"]["error"]["message"]),
                    events,
                );
            }
        }
    }
    fn settle_child(
        &mut self,
        thread: &str,
        status: ToolState,
        message: Option<&str>,
        events: &mut Vec<Event>,
    ) {
        self.activities
            .reported_states
            .insert(thread.into(), status);
        let Some(owner) = self.activities.owners.get(thread) else {
            return;
        };
        let Some(tool) = self.tools.get_mut(owner) else {
            return;
        };
        if let Some(run) = tool.agent_mut() {
            let states = &self.activities.reported_states;
            tool.state = if run
                .ids
                .iter()
                .any(|id| states.get(id) == Some(&ToolState::Failed))
            {
                ToolState::Failed
            } else if !run.ids.is_empty()
                && run.ids.iter().all(|id| {
                    matches!(
                        states.get(id),
                        Some(ToolState::Completed | ToolState::Cancelled)
                    )
                })
                && run
                    .ids
                    .iter()
                    .any(|id| states.get(id) == Some(&ToolState::Cancelled))
            {
                ToolState::Cancelled
            } else if !run.ids.is_empty()
                && run
                    .ids
                    .iter()
                    .all(|id| states.get(id) == Some(&ToolState::Completed))
            {
                ToolState::Completed
            } else {
                ToolState::Running
            };
        }
        if let Some(message) = message {
            tool.output = message.into();
            tool.bound_output();
        }
        events.push(Event::Tool(tool.clone()));
    }
    fn claude_activity(&mut self, value: &Value, events: &mut Vec<Event>) -> bool {
        self.claude_background_list(value);
        let parent = text(&value["parent_tool_use_id"]);
        if let Some(parent) = parent {
            match value["type"].as_str() {
                Some("assistant") => {
                    self.note_stream_usage(parent, value, events);
                    let model = text(&value["message"]["model"]);
                    let message_id = text(&value["message"]["id"]);
                    for (index, block) in value["message"]["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .enumerate()
                    {
                        match block["type"].as_str() {
                            Some("tool_use") => {
                                let Some(id) = text(&block["id"]) else {
                                    continue;
                                };
                                let mut child =
                                    ToolCall::new(id, block["name"].as_str().unwrap_or("Tool"));
                                child.input = block["input"].to_string();
                                self.agent_step(
                                    parent,
                                    AgentStep::from_tool_call(&child),
                                    model,
                                    events,
                                );
                            }
                            Some("text" | "thinking") => {
                                let Some(message_id) = message_id else {
                                    continue;
                                };
                                let thinking = block["type"] == "thinking";
                                let narration = block[if thinking { "thinking" } else { "text" }]
                                    .as_str()
                                    .unwrap_or("");
                                if narration.is_empty() {
                                    continue;
                                }
                                self.agent_step(
                                    parent,
                                    AgentStep {
                                        id: format!("{message_id}:{index}"),
                                        kind: if thinking { "reasoning" } else { "message" }.into(),
                                        text: narration.into(),
                                        state: None,
                                        detail: String::new(),
                                        ..AgentStep::default()
                                    },
                                    model,
                                    events,
                                );
                            }
                            _ => {}
                        }
                    }
                }
                Some("user") => {
                    for block in value["message"]["content"].as_array().into_iter().flatten() {
                        if block["type"] != "tool_result" {
                            continue;
                        }
                        let Some(id) = text(&block["tool_use_id"]) else {
                            continue;
                        };
                        let Some(tool) = self.tools.get_mut(parent) else {
                            continue;
                        };
                        let Some(run) = tool.agent_mut() else {
                            continue;
                        };
                        let Some(step) = run.steps.iter_mut().find(|step| step.id == id) else {
                            continue;
                        };
                        step.state = Some(if block["is_error"] == true {
                            ToolState::Failed
                        } else {
                            ToolState::Completed
                        });
                        step.detail = text_content(&block["content"]);
                        crate::tool::tasks::bound(&mut step.detail, 16 * 1024);
                        events.push(Event::Tool(tool.clone()));
                    }
                }
                Some("tool_progress") => self.claude_progress(value, parent, events),
                _ => {}
            }
            // Including nested stream deltas: the completed assistant snapshot
            // supplies stable message IDs and avoids duplicate streamed narration.
            return true;
        }
        if value["type"] == "system"
            && matches!(
                value["subtype"].as_str(),
                Some("task_started" | "task_progress" | "task_updated" | "task_notification")
            )
            && value["ambient"] != true
        {
            let subtype = value["subtype"].as_str().unwrap_or("");
            let patch = if subtype == "task_updated" {
                &value["patch"]
            } else {
                value
            };
            if let Some(id) = text(&value["task_id"]) {
                if patch["is_backgrounded"] == true {
                    self.activities.claude_background.insert(
                        id.into(),
                        text(&patch["description"])
                            .unwrap_or("Background task")
                            .into(),
                    );
                } else if patch["is_backgrounded"] == false {
                    self.activities.claude_background.remove(id);
                }
                if subtype == "task_started" {
                    self.activities.claude_pending.insert(id.into());
                }
                self.track_claude_task(id, subtype, value, patch);
                if subtype == "task_notification" {
                    let background = self.activities.claude_background.remove(id).is_some();
                    self.activities.claude_pending.remove(id);
                    if background && self.claude_result_seen {
                        // Claude may wake itself after a background result. The
                        // desktop adapter leaves a 15s window for that follow-up.
                        self.claude_resume_at = Some(Instant::now() + Duration::from_secs(15));
                    }
                }
            }
            let owner = text(&value["tool_use_id"]).map(str::to_owned).or_else(|| {
                text(&value["task_id"]).and_then(|id| self.activities.owners.get(id).cloned())
            });
            if let Some(tool) = owner.as_deref().and_then(|owner| self.tools.get_mut(owner)) {
                if tool.agent_mut().is_some() {
                    if let Some(id) = text(&value["task_id"]) {
                        if let Some(run) = tool.agent_mut() {
                            if !run.ids.iter().any(|old| old == id) {
                                run.ids.push(id.into());
                            }
                        }
                        self.activities.owners.insert(id.into(), tool.id.clone());
                    }
                    let subtype = value["subtype"].as_str().unwrap_or("");
                    let patch = if subtype == "task_updated" {
                        &value["patch"]
                    } else {
                        value
                    };
                    if patch["is_backgrounded"] == true {
                        self.activities.background_calls.insert(tool.id.clone());
                    } else if patch["is_backgrounded"] == false || subtype == "task_notification" {
                        self.activities.background_calls.remove(&tool.id);
                    }
                    if let Some(status) = patch["status"].as_str().and_then(state) {
                        tool.state = status;
                    } else if subtype == "task_started" {
                        tool.state = ToolState::Running;
                    }
                    let tool_id = tool.id.clone();
                    if let Some(run) = tool.agent_mut() {
                        if subtype == "task_started" {
                            if let Some(id) = text(&value["task_id"]) {
                                run.task_id = Some(id.into());
                            }
                            run.started_at.get_or_insert_with(crate::time::now_ms);
                            if let Some(prompt) = text(&value["prompt"]) {
                                run.prompt = Some(prompt.into());
                            }
                            if let Some(kind) = text(&value["subagent_type"]) {
                                run.agent_type = Some(kind.into());
                            }
                        }
                        // Match React: keep the run's name once its trail starts.
                        if run.steps.is_empty() {
                            if let Some(description) = text(&patch["description"]) {
                                run.brief = description.into();
                            }
                        }
                        if let Some(summary) =
                            text(&value["summary"]).filter(|_| subtype == "task_progress")
                        {
                            if let Some(id) = text(&value["task_id"]) {
                                run.upsert(AgentStep {
                                    id: format!("task:{id}"),
                                    kind: "message".into(),
                                    text: summary.into(),
                                    state: None,
                                    detail: String::new(),
                                    ..AgentStep::default()
                                });
                            }
                        }
                    }
                    if subtype == "task_notification" {
                        if let Some(summary) = text(&value["summary"]) {
                            tool.output = summary.into();
                            tool.bound_output();
                        }
                    } else if let Some(error) = text(&patch["error"]) {
                        tool.output = error.into();
                        tool.bound_output();
                    }
                    let terminal = subtype == "task_notification"
                        || matches!(
                            patch["status"].as_str().map(str::to_lowercase).as_deref(),
                            Some("completed" | "failed" | "killed" | "stopped")
                        );
                    events.push(Event::Tool(tool.clone()));
                    let tally = self.activities.tallies.entry(tool_id.clone()).or_default();
                    if let Some(usage) = task_usage(&value["usage"]) {
                        tally.task = Some(usage);
                    }
                    if let Some(file) =
                        text(&value["output_file"]).filter(|_| subtype == "task_notification")
                    {
                        self.watch_transcript(&tool_id, file);
                    }
                    if terminal {
                        self.finish_agent_run(&tool_id, events);
                    } else {
                        self.emit_agent_usage(&tool_id, events);
                    }
                }
            }
            return true;
        }
        false
    }

    /// Usage a subagent's message carried on the parent's stream.
    fn note_stream_usage(&mut self, parent: &str, value: &Value, events: &mut Vec<Event>) {
        let message = &value["message"];
        let (Some(id), Some(usage)) = (
            text(&message["id"]),
            RequestUsage::from_value(&message["usage"]),
        ) else {
            return;
        };
        let tally = self.activities.tallies.entry(parent.into()).or_default();
        subagent_transcript::merge_request(&mut tally.streamed, id, usage);
        tally.last_streamed = Some(id.into());
        if let Some(model) = text(&message["model"]) {
            tally.model = Some(model.into());
        }
        if !tally.read {
            self.emit_agent_usage(parent, events);
        }
    }

    /// The Agent call's own result carries the run's id and transcript file.
    pub(super) fn note_agent_launch(
        &mut self,
        message: &Value,
        block: &Value,
        events: &mut Vec<Event>,
    ) {
        // The structured result describes the message's one call; with several
        // in a message there is no telling which it belongs to.
        let results = message["message"]["content"]
            .as_array()
            .map_or(0, |content| {
                content
                    .iter()
                    .filter(|part| part["type"] == "tool_result")
                    .count()
            });
        if results != 1 {
            return;
        }
        let result = message
            .get("tool_use_result")
            .or_else(|| message.get("toolUseResult"))
            .unwrap_or(&Value::Null);
        let (agent, file) = (text(&result["agentId"]), text(&result["outputFile"]));
        if agent.is_none() && file.is_none() {
            return;
        }
        let Some(id) = text(&block["tool_use_id"]) else {
            return;
        };
        let Some(tool) = self.tools.get_mut(id) else {
            return;
        };
        let Some(run) = tool.agent_mut() else {
            return;
        };
        if let Some(agent) = agent {
            run.task_id = Some(agent.into());
        }
        if let Some(prompt) = text(&result["prompt"]) {
            run.prompt = Some(prompt.into());
        }
        events.push(Event::Tool(tool.clone()));
        if let Some(file) = file {
            self.watch_transcript(id, file);
        }
    }

    /// Start reading a run's transcript; the tick keeps up with it after that.
    pub(super) fn watch_transcript(&mut self, call: &str, path: &str) {
        let tally = self.activities.tallies.entry(call.into()).or_default();
        if tally.transcript.is_none() {
            // Claude's file is read for its token counts. A Hermes live log has
            // none: it is where the run's own steps and reply are read from.
            tally.transcript = Some(if path.ends_with(".log") {
                SubagentTranscript::conversation(path)
            } else {
                SubagentTranscript::usage_only(path)
            });
            tally.read = false;
            tally.misses = 0;
        }
        // Soon, not at the next poll, so a short run shows its tokens at all.
        self.activities.subagents_read_at = None;
    }

    /// Track a DSH subagent from the call that spawned it. DSH returns
    /// `started subagent <name>` at once and runs the child in a separate
    /// session it never streams over ACP, so the row is held open here and its
    /// work read from the child's own log once that is found.
    pub(super) fn register_dsh_subagent(&mut self, call: &str, input: &str) {
        if self.activities.dsh_children.contains_key(call) {
            return;
        }
        let label = serde_json::from_str::<Value>(input)
            .ok()
            .as_ref()
            .and_then(|value| text(&value["description"]))
            .unwrap_or_default()
            .to_owned();
        self.activities.dsh_children.insert(
            call.into(),
            DshChild {
                label,
                since: crate::time::now_ms(),
                path: None,
                done: false,
            },
        );
        // Look for its log soon rather than at the next poll.
        self.activities.subagents_read_at = None;
    }

    /// Find the child log for each DSH subagent not yet reading one, and begin.
    fn dsh_resolve_children(&mut self, events: &mut Vec<Event>) {
        if self.activities.dsh_children.is_empty() {
            return;
        }
        let parent = self.acp.session.clone();
        if parent.is_empty() {
            return;
        }
        let taken: std::collections::HashSet<std::path::PathBuf> = self
            .activities
            .dsh_children
            .values()
            .filter_map(|child| child.path.clone())
            .collect();
        let pending: Vec<(String, String, u64)> = self
            .activities
            .dsh_children
            .iter()
            .filter(|(_, child)| child.path.is_none() && !child.done)
            .map(|(call, child)| (call.clone(), child.label.clone(), child.since))
            .collect();
        let mut claimed = taken;
        for (call, label, since) in pending {
            let Some(path) = dsh_find_child_log(&parent, &label, since, &claimed) else {
                continue;
            };
            claimed.insert(path.clone());
            if let Some(child) = self.activities.dsh_children.get_mut(&call) {
                child.path = Some(path.clone());
            }
            let tally = self.activities.tallies.entry(call.clone()).or_default();
            if tally.transcript.is_none() {
                tally.transcript = Some(SubagentTranscript::dsh(&path));
                tally.read = false;
                tally.misses = 0;
            }
            // Show the child's first steps without waiting a whole poll.
            self.refresh_subagent(&call, events);
        }
    }

    /// Finish any DSH subagent row whose child log now shows its run has ended.
    fn dsh_finish_children(&mut self, events: &mut Vec<Event>) {
        let ended: Vec<(String, ToolState)> = self
            .activities
            .dsh_children
            .iter()
            .filter(|(_, child)| !child.done)
            .filter_map(|(call, _)| {
                let outcome = self
                    .activities
                    .tallies
                    .get(call)
                    .and_then(|tally| tally.transcript.as_ref())
                    .and_then(SubagentTranscript::dsh_outcome)?;
                Some((call.clone(), outcome))
            })
            .collect();
        for (call, outcome) in ended {
            if let Some(child) = self.activities.dsh_children.get_mut(&call) {
                child.done = true;
            }
            if let Some(tool) = self.tools.get_mut(&call) {
                tool.state = outcome;
            }
            self.finish_agent_run(&call, events);
        }
    }

    /// Track an Antigravity (`agy`) subagent from its spawning `invoke_subagent`
    /// call. Its descriptor lands under `<brain>/<parent>/.system_generated/subagents/`.
    pub(super) fn register_agy_subagent(&mut self, call: &str, input: &str) {
        let parsed = serde_json::from_str::<Value>(input).ok();
        let role = parsed
            .as_ref()
            .and_then(|value| text(&value["Role"]).or_else(|| text(&value["TaskName"])))
            .unwrap_or_default()
            .to_owned();
        let type_name = parsed
            .as_ref()
            .and_then(|value| text(&value["TypeName"]))
            .unwrap_or_default()
            .to_owned();
        if let Some(existing) = self.activities.agy_children.get_mut(call) {
            if existing.role.is_empty() && !role.is_empty() {
                existing.role = role;
            }
            if existing.type_name.is_empty() && !type_name.is_empty() {
                existing.type_name = type_name;
            }
        } else {
            self.activities.agy_children.insert(
                call.into(),
                AgyChild {
                    role,
                    type_name,
                    since: crate::time::now_ms(),
                    child_id: None,
                    descriptor_path: None,
                    done: false,
                },
            );
        }
        self.activities.subagents_read_at = None;
    }

    /// Stop tracking an Antigravity subagent whose spawn tool itself failed or
    /// was cancelled before starting a child.
    pub(super) fn fail_agy_subagent(&mut self, call: &str) {
        if let Some(child) = self.activities.agy_children.get_mut(call) {
            child.done = true;
        }
        if let Some(tally) = self.activities.tallies.get_mut(call) {
            tally.running = false;
        }
    }

    /// Wake a settled Antigravity subagent when the parent sends it a follow-up
    /// `send_message` by its child conversation id.
    pub(super) fn wake_agy_subagent(&mut self, recipient: &str, events: &mut Vec<Event>) {
        let Some(call) = self
            .activities
            .agy_children
            .iter()
            .find_map(|(call, child)| {
                (child.child_id.as_deref() == Some(recipient)).then(|| call.clone())
            })
        else {
            return;
        };
        let was_done = self
            .activities
            .agy_children
            .get(&call)
            .is_some_and(|child| child.done);
        if !was_done {
            return;
        }
        if let Some(child) = self.activities.agy_children.get_mut(&call) {
            child.done = false;
        }
        if let Some(tally) = self.activities.tallies.get_mut(&call) {
            tally.running = true;
            if let Some(transcript) = tally.transcript.as_mut() {
                transcript.clear_agy_outcome();
            }
        }
        if let Some(tool) = self.tools.get_mut(&call) {
            tool.state = ToolState::Running;
            if let Some(run) = tool.agent_mut() {
                run.ended_at = None;
            }
            events.push(Event::Tool(tool.clone()));
        }
        self.activities.subagents_read_at = None;
    }

    pub(super) fn nudge_agy_subagents(&mut self) {
        if !self.activities.agy_children.is_empty() {
            self.activities.subagents_read_at = None;
        }
    }

    fn resolve_agy_brain_root(&self) -> Option<std::path::PathBuf> {
        #[cfg(test)]
        if let Some(root) = &self.activities.agy_brain_override {
            return root.is_dir().then(|| root.clone());
        }
        agy_brain_root()
    }

    /// Discover child descriptors for unresolved Antigravity subagents and attach
    /// each child's `transcript.jsonl` reader.
    fn agy_resolve_children(&mut self, events: &mut Vec<Event>) {
        if self.activities.agy_children.is_empty() {
            return;
        }
        let parent = self.acp.session.clone();
        if parent.is_empty() {
            return;
        }
        let Some(brain_root) = self.resolve_agy_brain_root() else {
            return;
        };
        let mut claimed: std::collections::HashSet<String> = self
            .activities
            .agy_children
            .values()
            .filter_map(|child| child.child_id.clone())
            .collect();
        let mut pending: Vec<(String, String, String, u64)> = self
            .activities
            .agy_children
            .iter()
            .filter(|(_, child)| child.child_id.is_none() && !child.done)
            .map(|(call, child)| {
                (
                    call.clone(),
                    child.role.clone(),
                    child.type_name.clone(),
                    child.since,
                )
            })
            .collect();
        pending.sort_by(|a, b| (a.3, &a.0).cmp(&(b.3, &b.0)));
        for (call, role, type_name, since) in pending {
            let Some((child_id, descriptor_path)) =
                agy_find_child(&brain_root, &parent, &role, &type_name, since, &claimed)
            else {
                continue;
            };
            claimed.insert(child_id.clone());
            if let Some(child) = self.activities.agy_children.get_mut(&call) {
                child.child_id = Some(child_id.clone());
                child.descriptor_path = Some(descriptor_path);
            }
            if let Some(tool) = self.tools.get_mut(&call) {
                if let Some(run) = tool.agent_mut() {
                    if !run.ids.contains(&child_id) {
                        run.ids.push(child_id.clone());
                    }
                    run.task_id.get_or_insert_with(|| child_id.clone());
                }
            }
            let transcript_path = brain_root
                .join(&child_id)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            let tally = self.activities.tallies.entry(call.clone()).or_default();
            if tally.transcript.is_none() {
                tally.transcript = Some(SubagentTranscript::agy(&transcript_path));
                tally.read = false;
                tally.misses = 0;
            }
            self.refresh_subagent(&call, events);
        }
    }

    /// Finish any Antigravity subagent whose descriptor reports `SUBAGENT_STATE_KILLED`
    /// or whose `transcript.jsonl` reached a terminal `PLANNER_RESPONSE` / error.
    fn agy_finish_children(&mut self, events: &mut Vec<Event>) {
        let brain_root = self.resolve_agy_brain_root();
        let parent = self.acp.session.clone();
        let ended: Vec<(String, ToolState, Option<String>)> = self
            .activities
            .agy_children
            .iter()
            .filter(|(_, child)| !child.done)
            .filter_map(|(call, child)| {
                if child
                    .descriptor_path
                    .as_deref()
                    .is_some_and(agy_descriptor_killed)
                {
                    return Some((call.clone(), ToolState::Cancelled, child.child_id.clone()));
                }
                let outcome = self
                    .activities
                    .tallies
                    .get(call)
                    .and_then(|tally| tally.transcript.as_ref())
                    .and_then(SubagentTranscript::agy_outcome)?;
                Some((call.clone(), outcome, child.child_id.clone()))
            })
            .collect();
        for (call, outcome, child_id) in ended {
            self.complete_agy_child(&call, outcome, child_id.as_deref(), brain_root.as_deref(), &parent, events);
        }
    }

    /// Final settlement when an Antigravity parent turn finishes: resolve any
    /// last-moment descriptors, read final transcript lines, and settle remaining
    /// open child rows so none stay stranded as `Running`.
    pub(super) fn settle_agy_children(&mut self, events: &mut Vec<Event>) {
        self.agy_resolve_children(events);
        let active: Vec<String> = self
            .activities
            .agy_children
            .iter()
            .filter(|(_, child)| !child.done)
            .map(|(call, _)| call.clone())
            .collect();
        for call in &active {
            self.refresh_subagent(call, events);
        }
        self.agy_finish_children(events);
        let brain_root = self.resolve_agy_brain_root();
        let parent = self.acp.session.clone();
        let remaining: Vec<(String, Option<String>)> = self
            .activities
            .agy_children
            .iter()
            .filter(|(_, child)| !child.done)
            .map(|(call, child)| (call.clone(), child.child_id.clone()))
            .collect();
        let fallback_state = if self.acp.cancelling {
            ToolState::Cancelled
        } else {
            ToolState::Completed
        };
        for (call, child_id) in remaining {
            self.complete_agy_child(
                &call,
                fallback_state.clone(),
                child_id.as_deref(),
                brain_root.as_deref(),
                &parent,
                events,
            );
        }
    }

    fn complete_agy_child(
        &mut self,
        call: &str,
        outcome: ToolState,
        child_id: Option<&str>,
        brain_root: Option<&std::path::Path>,
        parent: &str,
        events: &mut Vec<Event>,
    ) {
        if let Some(child) = self.activities.agy_children.get_mut(call) {
            child.done = true;
        }
        let report = self
            .activities
            .tallies
            .get(call)
            .and_then(|tally| tally.transcript.as_ref())
            .and_then(|t| t.agy_sent_message().or_else(|| t.reply()))
            .map(str::to_owned)
            .or_else(|| {
                let (root, child_id) = (brain_root?, child_id?);
                agy_parent_message_from(root, parent, child_id)
            });
        if let Some(tool) = self.tools.get_mut(call) {
            tool.state = outcome;
            if let Some(report) = &report {
                if let Some(run) = tool.agent_mut() {
                    run.response = Some(report.clone());
                }
                if tool.output.is_empty() {
                    tool.output = report.clone();
                    tool.bound_output();
                }
            }
        }
        self.finish_agent_run(call, events);
        // Ensure the settled tool state is emitted even if no usage was counted yet.
        if let Some(tool) = self.tools.get(call) {
            let emitted_latest = events
                .last()
                .is_some_and(|event| matches!(event, Event::Tool(last) if last.id == call && last.state == tool.state));
            if !emitted_latest {
                events.push(Event::Tool(tool.clone()));
            }
        }
    }

    /// Read the running runs' transcripts every so often.
    pub(super) fn subagent_tick(&mut self) -> Vec<Event> {
        let mut events = std::mem::take(&mut self.activities.queued);
        self.antigravity_swarm_tick(&mut events);
        let unresolved = self
            .activities
            .dsh_children
            .values()
            .any(|child| !child.done && child.path.is_none())
            || self
                .activities
                .agy_children
                .values()
                .any(|child| !child.done && child.child_id.is_none());
        let interval = if unresolved {
            SUBAGENT_RESOLVE_POLL
        } else {
            SUBAGENT_POLL
        };
        let due = self
            .activities
            .subagents_read_at
            .is_none_or(|at| at.elapsed() >= interval);
        if !due
            || (self.activities.tallies.is_empty()
                && self.activities.dsh_children.is_empty()
                && self.activities.agy_children.is_empty())
        {
            return events;
        }
        self.activities.subagents_read_at = Some(Instant::now());
        // A DSH or Antigravity child's descriptor/log may have appeared since
        // the last tick; find and begin reading any that have before the shared
        // refresh pass.
        self.dsh_resolve_children(&mut events);
        self.agy_resolve_children(&mut events);
        let calls: Vec<String> = self
            .activities
            .tallies
            .iter()
            .filter(|(_, tally)| tally.transcript.is_some() && (tally.running || !tally.read))
            .map(|(id, _)| id.clone())
            .collect();
        for call in calls {
            self.refresh_subagent(&call, &mut events);
        }
        // Finish any DSH or Antigravity child whose log now shows its run has ended.
        self.dsh_finish_children(&mut events);
        self.agy_finish_children(&mut events);
        events
    }

    fn antigravity_swarm_tick(&mut self, events: &mut Vec<Event>) {
        const SWARM_POLL: Duration = Duration::from_millis(400);
        if self.request.kind != Kind::Antigravity || self.acp.session.is_empty() {
            return;
        }
        let dirty = std::mem::take(&mut self.acp.antigravity_swarm_dirty);
        let due = dirty
            || self
                .acp
                .antigravity_swarm_poll
                .is_none_or(|at| at.elapsed() >= SWARM_POLL);
        if !due {
            return;
        }
        self.acp.antigravity_swarm_poll = Some(Instant::now());
        if self.acp.antigravity_swarm.is_none() {
            self.acp.antigravity_swarm =
                crate::tool::swarm::SwarmReader::for_session(&self.acp.session);
        }
        if let Some(reader) = self.acp.antigravity_swarm.as_mut() {
            if let Some(state) = reader.poll(!self.done) {
                events.push(Event::Swarm(Box::new(state)));
            }
        }
    }

    pub(super) fn settle_antigravity_swarm(&mut self, events: &mut Vec<Event>) {
        if self.request.kind != Kind::Antigravity || self.acp.session.is_empty() {
            return;
        }
        let Some(reader) = self.acp.antigravity_swarm.as_mut() else {
            return;
        };
        if self.acp.cancelling {
            if let Some(mut state) = reader.poll(true).or_else(|| reader.last_cloned()) {
                if state.is_active() {
                    state.stop_all();
                    events.push(Event::Swarm(Box::new(state)));
                    return;
                }
            }
        }
        if let Some(state) = reader.poll(false) {
            events.push(Event::Swarm(Box::new(state)));
        }
    }

    fn refresh_subagent(&mut self, call: &str, events: &mut Vec<Event>) {
        let Some(tally) = self.activities.tallies.get_mut(call) else {
            return;
        };
        let Some(transcript) = tally.transcript.as_mut() else {
            return;
        };
        let first = !tally.read;
        match transcript.read() {
            Ok(changed) => {
                tally.read = true;
                if let Some(model) = transcript.model() {
                    tally.model = Some(model.into());
                }
                let path = transcript.path().to_string_lossy().into_owned();
                let counted = transcript.usage().is_some();
                // Only a live log keeps the conversation, and it is the one
                // place a Hermes run's own steps and reply are to be had.
                let (steps, said) = if changed {
                    (transcript.steps(), transcript.reply().map(str::to_owned))
                } else {
                    (Vec::new(), None)
                };
                let mirrored = !steps.is_empty() || said.is_some();
                if let Some(tool) = self.tools.get_mut(call).filter(|_| first || mirrored) {
                    let running = tool.state == ToolState::Running;
                    if let Some(run) = tool.agent_mut() {
                        if first {
                            run.transcript_path = Some(path);
                        }
                        if mirrored {
                            for step in steps {
                                run.upsert(step);
                            }
                            // The report a finished run handed back says more
                            // than the last thing its log caught it saying.
                            if said.is_some() && (running || run.response.is_none()) {
                                run.response = said;
                            }
                        }
                    }
                    // Counted runs are sent on with their usage, just below.
                    if !counted {
                        events.push(Event::Tool(tool.clone()));
                    }
                }
                if changed || first {
                    self.emit_agent_usage(call, events);
                }
            }
            Err(_) => {
                // A file not written yet is looked for again while the run works.
                tally.misses += 1;
                if !tally.read && tally.running && tally.misses < TRANSCRIPT_MISSES {
                    return;
                }
                // An unreadable transcript leaves the stream's numbers in charge.
                tally.transcript = None;
                self.emit_agent_usage(call, events);
            }
        }
    }

    /// The run is over: one last read picks up its final request.
    pub(super) fn finish_agent_run(&mut self, call: &str, events: &mut Vec<Event>) {
        let Some(run) = self.tools.get_mut(call).and_then(ToolCall::agent_mut) else {
            return;
        };
        run.ended_at.get_or_insert_with(crate::time::now_ms);
        let tally = self.activities.tallies.entry(call.into()).or_default();
        tally.running = false;
        if tally.transcript.is_some() {
            self.refresh_subagent(call, events);
        }
        self.emit_agent_usage(call, events);
    }

    fn emit_agent_usage(&mut self, call: &str, events: &mut Vec<Event>) {
        let Some(tally) = self.activities.tallies.get(call) else {
            return;
        };
        let counted = tally
            .transcript
            .as_ref()
            .filter(|_| tally.read)
            .and_then(SubagentTranscript::usage)
            .or_else(|| {
                subagent_transcript::usage_from_requests(
                    &tally.streamed,
                    tally.last_streamed.as_deref(),
                )
            });
        if counted.is_none() && tally.task.is_none() {
            return;
        }
        let counted = counted.unwrap_or_default();
        let usage = AgentUsage {
            context_used: counted
                .context_used
                .or(tally.task.and_then(|task| task.total_tokens)),
            context_window: tally
                .model
                .as_deref()
                .and_then(|model| self.activities.model_windows.get(model).copied())
                .or_else(|| {
                    (self.request.kind == Kind::Antigravity).then(|| {
                        tally
                            .model
                            .as_deref()
                            .and_then(agy_model_context_window)
                            .or(self.acp.context_window)
                    })?
                }),
            tool_uses: tally.task.and_then(|task| task.tool_uses).or_else(|| {
                tally
                    .transcript
                    .as_ref()
                    .filter(|_| tally.read)
                    .map(SubagentTranscript::tool_uses)
                    .filter(|count| *count > 0)
            }),
            duration_ms: tally.task.and_then(|task| task.duration_ms),
            ..counted
        };
        let model = tally.model.clone();
        let Some(tool) = self.tools.get_mut(call) else {
            return;
        };
        let Some(run) = tool.agent_mut() else {
            return;
        };
        if let Some(model) = model {
            run.model = Some(model);
        }
        run.usage = Some(usage);
        events.push(Event::Tool(tool.clone()));
    }

    /// Windows arrive on the turn result; subagents on those models learn theirs.
    pub(super) fn note_model_windows(&mut self, result: &Value, events: &mut Vec<Event>) {
        let Some(models) = result["modelUsage"].as_object() else {
            return;
        };
        for (model, entry) in models {
            if let Some(window) = entry["contextWindow"].as_u64().filter(|w| *w > 0) {
                self.activities.model_windows.insert(model.clone(), window);
            }
        }
        let calls: Vec<String> = self
            .activities
            .tallies
            .iter()
            .filter(|(_, tally)| {
                tally
                    .model
                    .as_ref()
                    .is_some_and(|model| self.activities.model_windows.contains_key(model))
            })
            .map(|(id, _)| id.clone())
            .collect();
        for call in calls {
            self.emit_agent_usage(&call, events);
        }
    }

    /// Stop one run by the call that spawned it; the turn keeps going.
    pub(super) fn stop_agent(&mut self, call: &str, stdin: &mut impl Write) -> Result<(), String> {
        if self.request.kind != Kind::Claude {
            return Ok(());
        }
        let Some(tool) = self.tools.get_mut(call) else {
            return Ok(());
        };
        let Some(run) = tool.agent_mut() else {
            return Ok(());
        };
        let Some(task) = run.task_id.clone().or_else(|| run.ids.first().cloned()) else {
            return Ok(());
        };
        run.stopped = true;
        self.activities.queued.push(Event::Tool(tool.clone()));
        write_json(
            stdin,
            json!({"type":"control_request","request_id":format!("native-stop-agent-{call}"),
                   "request":{"subtype":"stop_task","task_id":task}}),
        )
    }
    /// Mirrors claude.ts's backgroundTasks: a task runs from task_started
    /// until a terminal update, its notification, or a background_tasks_changed
    /// list that no longer has it.
    fn track_claude_task(&mut self, id: &str, subtype: &str, value: &Value, patch: &Value) {
        let tasks = &mut self.activities.claude_tasks;
        match subtype {
            "task_started" if !tasks.iter().any(|task| task.id == id) => {
                let call = text(&value["tool_use_id"]);
                let nested = call.is_some_and(|call| {
                    self.tools.values().any(|tool| {
                        matches!(tool.panel.as_ref(), Some(Panel::Agent(run))
                            if run.steps.iter().any(|step| step.id == call))
                    })
                });
                let source = call.and_then(|id| self.tools.get(id));
                let command = source
                    .filter(|tool| tool.name == "Bash")
                    .and_then(|tool| serde_json::from_str::<Value>(&tool.input).ok())
                    .and_then(|input| text(&input["command"]).map(str::to_owned));
                tasks.push(BackgroundTask {
                    id: id.into(),
                    description: text(&value["description"])
                        .unwrap_or(if command.is_some() {
                            "Background command"
                        } else {
                            "Background task"
                        })
                        .into(),
                    agent: is_agent_task(value["task_type"].as_str()),
                    command,
                    started_at: crate::time::now_ms(),
                    nested,
                });
            }
            "task_updated" => {
                if let Some(description) = text(&patch["description"]) {
                    if let Some(task) = tasks.iter_mut().find(|task| task.id == id) {
                        task.description = description.into();
                    }
                }
                let status = patch["status"].as_str().unwrap_or("").to_lowercase();
                if matches!(
                    status.as_str(),
                    "completed" | "failed" | "killed" | "stopped"
                ) {
                    tasks.retain(|task| task.id != id);
                }
            }
            "task_notification" => tasks.retain(|task| task.id != id),
            _ => {}
        }
    }
    /// Claude's full list of running tasks replaces the tracked one.
    pub(super) fn claude_background_list(&mut self, value: &Value) {
        if value["type"] != "system" || value["subtype"] != "background_tasks_changed" {
            return;
        }
        let rows: Vec<&Value> = value["tasks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["ambient"] != true)
            .collect();
        let tasks = &mut self.activities.claude_tasks;
        tasks.retain(|task| rows.iter().any(|row| row["task_id"] == task.id.as_str()));
        for row in rows {
            let Some(id) = text(&row["task_id"]) else {
                continue;
            };
            if !tasks.iter().any(|task| task.id == id) {
                tasks.push(BackgroundTask {
                    id: id.into(),
                    description: text(&row["description"])
                        .unwrap_or("Background task")
                        .into(),
                    agent: is_agent_task(row["task_type"].as_str()),
                    command: None,
                    started_at: crate::time::now_ms(),
                    nested: false,
                });
            }
        }
    }
    /// Once Claude has yielded, tell the UI which tasks the turn still waits
    /// on, and clear the list when Claude picks the thread back up.
    pub(super) fn sync_background(&mut self, events: &mut Vec<Event>) {
        let waiting = if self.claude_result_seen && !self.done {
            self.activities.claude_tasks.clone()
        } else {
            Vec::new()
        };
        if waiting != self.activities.published {
            self.activities.published = waiting.clone();
            events.push(Event::Background(waiting));
        }
    }
    fn claude_progress(&mut self, value: &Value, parent: &str, events: &mut Vec<Event>) {
        let (Some(id), Some(name)) = (text(&value["tool_use_id"]), text(&value["tool_name"]))
        else {
            return;
        };
        // Progress is a child's step, never the parent Agent's final report.
        self.agent_step(
            parent,
            AgentStep {
                id: id.into(),
                kind: "tool".into(),
                text: name.into(),
                state: Some(ToolState::Running),
                detail: String::new(),
                tool_kind: Some(name.into()),
                ..AgentStep::default()
            },
            None,
            events,
        );
    }
}
fn is_agent_task(task_type: Option<&str>) -> bool {
    matches!(
        task_type.map(str::to_lowercase).as_deref(),
        Some("local_agent" | "remote_agent")
    )
}
fn text_content(value: &Value) -> String {
    value.as_str().map(str::to_owned).unwrap_or_else(|| {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    })
}

/// Where DSH keeps its session logs. It is `~/.dsh/sessions`, honouring a
/// `DSH_HOME` override of the data root if one is set.
pub(super) fn dsh_sessions_root() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("DSH_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".dsh"))
        })?;
    let sessions = home.join("sessions");
    sessions.is_dir().then_some(sessions)
}

/// The parent session and descriptor label at the head of a DSH session log,
/// decoded from only its first frames. Returns nothing unless it is a subagent
/// log, so a sibling top-level session is never taken for a child.
fn dsh_log_header(path: &std::path::Path) -> Option<(String, String)> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let decoder = zstd::stream::read::Decoder::new(file).ok()?;
    // The session header and descriptor are the first two lines; a child's
    // whole prompt can follow, so read a bounded prefix, not the whole log.
    let mut head = Vec::new();
    decoder.take(64 * 1024).read_to_end(&mut head).ok()?;
    let mut parent = None;
    let mut label = None;
    for line in head.split(|byte| *byte == b'\n') {
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        match record["type"].as_str() {
            Some("session") => {
                if record["origin"].as_str() != Some("subagent") {
                    return None;
                }
                parent = record["parentSession"].as_str().map(str::to_owned);
            }
            Some("subagent/descriptor") => {
                label = record["data"]["label"].as_str().map(str::to_owned);
                break;
            }
            _ => {}
        }
    }
    Some((parent?, label.unwrap_or_default()))
}

/// Find a DSH subagent's child log: a subagent session under the parent's
/// directory whose descriptor label matches and which is newer than the call
/// that spawned it, skipping any already claimed by a sibling subagent.
fn dsh_find_child_log(
    parent: &str,
    label: &str,
    since: u64,
    claimed: &std::collections::HashSet<std::path::PathBuf>,
) -> Option<std::path::PathBuf> {
    dsh_find_child_log_in(&dsh_sessions_root()?, parent, label, since, claimed)
}

fn dsh_find_child_log_in(
    root: &std::path::Path,
    parent: &str,
    label: &str,
    since: u64,
    claimed: &std::collections::HashSet<std::path::PathBuf>,
) -> Option<std::path::PathBuf> {
    // A child is created moments after the call; allow a little clock slack.
    let after = since.saturating_sub(5_000);
    let mut best: Option<(u64, std::path::PathBuf)> = None;
    // Logs live at `<root>/<cwd-slug>/<child-id>/session.v4.jsonl.zstd`.
    for slug in std::fs::read_dir(root).into_iter().flatten().flatten() {
        if !slug.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        for child in std::fs::read_dir(slug.path())
            .into_iter()
            .flatten()
            .flatten()
        {
            let log = child.path().join("session.v4.jsonl.zstd");
            if claimed.contains(&log) || !log.is_file() {
                continue;
            }
            let created = log
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_millis() as u64);
            if created < after {
                continue;
            }
            let Some((child_parent, child_label)) = dsh_log_header(&log) else {
                continue;
            };
            if child_parent != parent || child_label != label {
                continue;
            }
            // Oldest matching child first, so siblings sharing a label are
            // claimed in the order they were spawned.
            if best.as_ref().is_none_or(|(best, _)| created < *best) {
                best = Some((created, log));
            }
        }
    }
    best.map(|(_, log)| log)
}

/// Where Antigravity (`agy`) keeps its conversation directories and transcripts:
/// `~/.gemini/antigravity-cli/brain` (or `MONOCODE_AGY_BRAIN_DIR` when overridden).
fn agy_brain_root() -> Option<std::path::PathBuf> {
    let root = std::env::var_os("MONOCODE_AGY_BRAIN_DIR")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| {
                std::path::PathBuf::from(home)
                    .join(".gemini")
                    .join("antigravity-cli")
                    .join("brain")
            })
        })?;
    root.is_dir().then_some(root)
}

/// Find an unclaimed Antigravity child descriptor under
/// `<brain_root>/<parent>/.system_generated/subagents/*.json` created around or
/// after `since`, preferring exact `(typeName, role)` matches ordered by
/// `(spawnStepIndex, mtime)` so parallel siblings claim in spawn order.
fn agy_find_child(
    brain_root: &std::path::Path,
    parent: &str,
    role: &str,
    type_name: &str,
    since: u64,
    claimed: &std::collections::HashSet<String>,
) -> Option<(String, std::path::PathBuf)> {
    let dir = brain_root
        .join(parent)
        .join(".system_generated")
        .join("subagents");
    if !dir.is_dir() {
        return None;
    }
    let after = since.saturating_sub(5_000);
    let mut best: Option<(u64, u64, String, std::path::PathBuf)> = None;
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let mtime = path
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64);
        if mtime < after {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(child_id) = text(&doc["conversationId"])
            .or_else(|| path.file_stem().and_then(|stem| stem.to_str()))
            .map(str::to_owned)
        else {
            continue;
        };
        if claimed.contains(&child_id) {
            continue;
        }
        let desc = &doc["subagentDescriptor"];
        let desc_role = desc["role"].as_str().unwrap_or("");
        let desc_type = desc["typeName"].as_str().unwrap_or("");
        let matches = match (!role.is_empty(), !type_name.is_empty()) {
            (true, true) => {
                desc_role.eq_ignore_ascii_case(role) && desc_type.eq_ignore_ascii_case(type_name)
            }
            (true, false) => desc_role.eq_ignore_ascii_case(role),
            (false, true) => desc_type.eq_ignore_ascii_case(type_name),
            (false, false) => true,
        };
        if !matches {
            continue;
        }
        let spawn_step = doc["spawnStepIndex"].as_u64().unwrap_or(u64::MAX);
        if best
            .as_ref()
            .is_none_or(|(best_step, best_mtime, _, _)| (spawn_step, mtime) < (*best_step, *best_mtime))
        {
            best = Some((spawn_step, mtime, child_id, path));
        }
    }
    best.map(|(_, _, child_id, path)| (child_id, path))
}

fn agy_descriptor_killed(path: &std::path::Path) -> bool {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .is_some_and(|doc| doc["state"].as_str() == Some("SUBAGENT_STATE_KILLED"))
}

/// Latest message delivered from `child_id` into `<parent>/.system_generated/messages/*.json`.
fn agy_parent_message_from(
    brain_root: &std::path::Path,
    parent: &str,
    child_id: &str,
) -> Option<String> {
    let dir = brain_root
        .join(parent)
        .join(".system_generated")
        .join("messages");
    if !dir.is_dir() {
        return None;
    }
    let mut best: Option<(u64, String)> = None;
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if doc["sender"].as_str() != Some(child_id) {
            continue;
        }
        let Some(content) = text(&doc["content"]) else {
            continue;
        };
        let mtime = path
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64);
        if best.as_ref().is_none_or(|(best_mtime, _)| mtime >= *best_mtime) {
            best = Some((mtime, content.trim().to_owned()));
        }
    }
    best.map(|(_, content)| content)
}

fn agy_model_context_window(model: &str) -> Option<u64> {
    let lower = model.trim().to_lowercase();
    if lower.contains("1m") {
        return Some(1_000_000);
    }
    if lower.starts_with("gemini-") {
        Some(1_048_576)
    } else if lower.starts_with("claude-") {
        Some(200_000)
    } else if lower.starts_with("gpt-oss-") {
        Some(128_000)
    } else {
        None
    }
}

#[cfg(test)]
mod dsh_discovery_tests {
    use super::*;

    fn write_log(path: &std::path::Path, lines: &[Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text: String = lines.iter().map(|value| format!("{value}\n")).collect();
        std::fs::write(path, zstd::stream::encode_all(text.as_bytes(), 0).unwrap()).unwrap();
    }

    #[test]
    fn a_header_names_only_a_subagents_parent_and_label() {
        let dir = std::env::temp_dir().join(format!("dsh-hdr-{}", crate::time::now_ms()));
        let child = dir.join("slug/c/session.v4.jsonl.zstd");
        write_log(
            &child,
            &[
                serde_json::json!({"type":"session","id":"c","parentSession":"lead","origin":"subagent"}),
                serde_json::json!({"type":"subagent/descriptor","data":{"label":"Judge it"}}),
            ],
        );
        assert_eq!(
            dsh_log_header(&child),
            Some(("lead".into(), "Judge it".into()))
        );
        // A top-level session is not a child and is never matched.
        let lead = dir.join("slug/lead/session.v4.jsonl.zstd");
        write_log(
            &lead,
            &[serde_json::json!({"type":"session","id":"lead","delegationDepth":0})],
        );
        assert_eq!(dsh_log_header(&lead), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_child_is_found_by_its_parent_and_label_and_claimed_once() {
        let root = std::env::temp_dir().join(format!("dsh-find-{}", crate::time::now_ms()));
        let descriptor = |label: &str| {
            [
                serde_json::json!({"type":"session","parentSession":"lead","origin":"subagent"}),
                serde_json::json!({"type":"subagent/descriptor","data":{"label":label}}),
            ]
        };
        let a = root.join("slug/a/session.v4.jsonl.zstd");
        let b = root.join("slug/b/session.v4.jsonl.zstd");
        let other = root.join("slug/x/session.v4.jsonl.zstd");
        write_log(&a, &descriptor("shared"));
        write_log(&b, &descriptor("shared"));
        write_log(
            &other,
            &[
                serde_json::json!({"type":"session","parentSession":"someone-else","origin":"subagent"}),
                serde_json::json!({"type":"subagent/descriptor","data":{"label":"shared"}}),
            ],
        );
        let none = std::collections::HashSet::new();
        let first = dsh_find_child_log_in(&root, "lead", "shared", 0, &none).unwrap();
        assert!(first == a || first == b, "a matching child is found");
        // The one already taken is skipped, so a sibling with the same label
        // resolves to the other child, never the wrong parent's.
        let mut claimed = std::collections::HashSet::new();
        claimed.insert(first.clone());
        let second = dsh_find_child_log_in(&root, "lead", "shared", 0, &claimed).unwrap();
        assert_ne!(second, first);
        assert_ne!(second, other);
        // No match for an unknown label.
        assert!(dsh_find_child_log_in(&root, "lead", "absent", 0, &none).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn protocol(kind: Kind) -> Protocol {
        Protocol::new(Request {
            kind,
            binary: "unused".into(),
            cwd: "/tmp".into(),
            prompt: "Hello".into(),
            provider_id: None,
            model: None,
            settings: Default::default(),
        })
    }
    fn tool(events: &[Event]) -> &ToolCall {
        events
            .iter()
            .rev()
            .find_map(|e| {
                if let Event::Tool(tool) = e {
                    Some(tool)
                } else {
                    None
                }
            })
            .unwrap()
    }
    fn spawn(p: &mut Protocol) {
        p.frame(json!({"method":"item/completed","params":{"threadId":"main","item":{"id":"spawn-id","type":"collabAgentToolCall","tool":"spawnAgent","status":"completed","receiverThreadIds":["child"],"prompt":"Audit correctness","model":"child-model"}}}), &mut Vec::new()).unwrap();
    }
    #[test]
    fn codex_path_titles_match_tauri_for_both_item_formats() {
        for kind in ["collabAgentToolCall", "subAgentActivity"] {
            for (key, path, expected) in [
                ("agentPath", "/root/explore-auth", "Explore Auth subagent"),
                (
                    "agent_path",
                    "\\root\\pairing__dialog-parity\\",
                    "Pairing Dialog Parity subagent",
                ),
            ] {
                let mut p = protocol(Kind::Codex);
                let mut item = json!({
                    "id":"spawn-id", "type":kind, "tool":"spawnAgent", "kind":"started",
                    "receiverThreadIds":["child"], "agentThreadId":"child",
                    "prompt":"Full instructions for the delegated task.", "model":"child-model"
                });
                item[key] = json!(path);
                let events = p
                    .frame(
                        json!({"method":"item/completed","params":{"threadId":"main","item":item}}),
                        &mut Vec::new(),
                    )
                    .unwrap();
                let Some(Panel::Agent(run)) = tool(&events).panel() else {
                    panic!()
                };
                assert_eq!(run.display_name(), expected);
                assert_eq!(run.display_brief(), expected);
                assert_eq!(run.model.as_deref(), Some("child-model"));
                assert_eq!(tool(&events).state, ToolState::Running);

                // Sparse completion and child work must retain the title.
                let events = p
                    .frame(
                        json!({"method":"item/completed","params":{"threadId":"main","item":{
                            "id":"spawn-id", "type":kind, "tool":"spawnAgent", "kind":"interacted",
                            "receiverThreadIds":["child"], "agentThreadId":"child"
                        }}}),
                        &mut Vec::new(),
                    )
                    .unwrap();
                let Some(Panel::Agent(run)) = tool(&events).panel() else {
                    panic!()
                };
                assert_eq!(run.display_name(), expected);
                let events = p.frame(
                    json!({"method":"item/completed","params":{"threadId":"child","item":{
                        "id":"read", "type":"commandExecution", "command":"cat source.rs", "status":"completed"
                    }}}), &mut Vec::new(),
                ).unwrap();
                let Some(Panel::Agent(run)) = tool(&events).panel() else {
                    panic!()
                };
                assert_eq!(run.display_name(), expected);
                assert_eq!(run.steps.len(), 1);
                // Desktop persistence carries the same label back to native.
                let restored = crate::tool::tasks::from_desktop(&json!({
                    "role":"tool", "agentRun":crate::tool::tasks::desktop_agent(&run)
                }))
                .unwrap();
                assert_eq!(restored, Panel::Agent(run));
            }
        }
    }
    #[test]
    fn codex_duplicate_path_items_keep_the_original_task_title() {
        let mut p = protocol(Kind::Codex);
        spawn(&mut p);
        let events = p
            .frame(
                json!({"method":"item/completed","params":{"threadId":"main","item":{
                    "id":"activity-id", "type":"subAgentActivity", "kind":"started",
                    "agentPath":"/root/explore-auth", "agentThreadId":"child"
                }}}),
                &mut Vec::new(),
            )
            .unwrap();
        assert_eq!(tool(&events).id, "spawn-id");
        let Some(Panel::Agent(run)) = tool(&events).panel() else {
            panic!()
        };
        assert_eq!(run.display_name(), "Audit correctness");
        assert!(!p.tools.contains_key("activity-id"));
    }
    #[test]
    fn codex_completed_spawn_wait_and_child_lifecycle_keep_actual_owner() {
        let mut p = protocol(Kind::Codex);
        spawn(&mut p);
        assert_eq!(p.tools["spawn-id"].state, ToolState::Running);
        p.active_turn = Some("parent-turn".into());
        let child = p.frame(json!({"method":"item/completed","params":{"threadId":"child","item":{"id":"child-answer","type":"agentMessage","text":"Only the child said this"}}}), &mut Vec::new()).unwrap();
        assert_eq!(child.len(), 1);
        assert_eq!(tool(&child).id, "spawn-id");
        let Some(Panel::Agent(run)) = tool(&child).panel() else {
            panic!()
        };
        assert_eq!(run.ids, vec!["child"]);
        assert_eq!(run.display_name(), "Audit correctness");
        assert_eq!(run.model.as_deref(), Some("child-model"));
        assert_eq!(run.steps[0].id, "child-answer");
        assert_eq!(run.steps[0].text, "Only the child said this");
        let completed = p.frame(json!({"method":"turn/completed","params":{"threadId":"child","turn":{"id":"child-turn","status":"completed"}}}), &mut Vec::new()).unwrap();
        assert_eq!(tool(&completed).state, ToolState::Completed);
        assert_eq!(p.active_turn.as_deref(), Some("parent-turn"));
        assert!(!p.done);
        let settled = p.frame(json!({"method":"item/completed","params":{"threadId":"main","item":{"id":"wait-id","type":"collabAgentToolCall","tool":"wait","agentsStates":{"child":{"status":"failed","message":"Provider failure"}}}}}), &mut Vec::new()).unwrap();
        assert_eq!(tool(&settled).id, "spawn-id");
        assert_eq!(tool(&settled).state, ToolState::Failed);
        assert_eq!(tool(&settled).output, "Provider failure");
        assert!(!p.tools.contains_key("wait-id"));
    }
    #[test]
    fn codex_early_child_snapshots_replay_and_do_not_finish_main_turn() {
        let mut p = protocol(Kind::Codex);
        p.activities.main_thread = Some("main".into());
        let events = p.frame(json!({"method":"item/completed","params":{"threadId":"child","item":{"id":"early","type":"agentMessage","text":"Early snapshot"}}}), &mut Vec::new()).unwrap();
        assert!(events.is_empty());
        spawn(&mut p);
        let Some(Panel::Agent(run)) = p.tools["spawn-id"].panel() else {
            panic!()
        };
        assert_eq!(run.steps[0].id, "early");
        assert!(p.activities.pending.is_empty());
        let approval = p.frame(json!({"id":88,"method":"item/commandExecution/requestApproval","params":{"threadId":"child","command":"write"}}), &mut Vec::new()).unwrap();
        assert!(approval
            .iter()
            .any(|event| matches!(event, Event::Approval(_))));
    }
    #[test]
    fn codex_plan_snapshots_update_one_real_turn_and_clear_explicitly() {
        let mut p = protocol(Kind::Codex);
        let a = p.frame(json!({"method":"turn/plan/updated","params":{"turnId":"real-turn","explanation":"Inspect first","plan":[{"step":"Inspect","status":"in_progress"}]}}), &mut Vec::new()).unwrap();
        assert_eq!(tool(&a).id, "plan:real-turn");
        let b = p
            .frame(
                json!({"method":"turn/plan/updated","params":{"turnId":"real-turn","plan":[]}}),
                &mut Vec::new(),
            )
            .unwrap();
        assert_eq!(tool(&a).id, tool(&b).id);
        let Some(Panel::Tasks(list)) = tool(&b).panel() else {
            panic!()
        };
        assert!(list.items.is_empty());
    }
    #[test]
    fn claude_child_work_never_leaks_into_parent_answer_or_metrics() {
        let mut p = protocol(Kind::Claude);
        p.frame(json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"agent-call","name":"Agent","input":{"description":"Correctness review","model":"requested"}}]}}), &mut Vec::new()).unwrap();
        let child = json!({"type":"assistant","parent_tool_use_id":"agent-call","message":{"id":"child-message","model":"actual-child-model","usage":{"input_tokens":999999},"content":[{"type":"text","text":"Child narration"},{"type":"tool_use","id":"child-tool","name":"Read","input":{"file_path":"source.rs"}}]}});
        let events = p.frame(child.clone(), &mut Vec::new()).unwrap();
        assert!(events.iter().all(|event| matches!(event, Event::Tool(_))));
        let Some(Panel::Agent(run)) = tool(&events).panel() else {
            panic!()
        };
        assert_eq!(run.model.as_deref(), Some("actual-child-model"));
        assert_eq!(run.steps.len(), 2);
        assert_eq!(run.steps[0].id, "child-message:0");
        p.frame(json!({"type":"user","parent_tool_use_id":"agent-call","message":{"content":[{"type":"tool_result","tool_use_id":"child-tool","content":"Read result"}]}}), &mut Vec::new()).unwrap();
        p.frame(child, &mut Vec::new()).unwrap();
        let Some(Panel::Agent(run)) = p.tools["agent-call"].panel() else {
            panic!()
        };
        assert_eq!(run.steps.len(), 2);
        assert_eq!(run.steps[1].state, Some(ToolState::Completed));
        assert_eq!(run.steps[1].detail, "Read result");
        assert!(p.tools["agent-call"].output.is_empty());
    }
    #[test]
    fn claude_task_descriptions_keep_the_name_after_child_work_starts() {
        let mut p = protocol(Kind::Claude);
        p.frame(
            json!({"type":"assistant","message":{"content":[{
                "type":"tool_use","id":"agent-call","name":"Agent",
                "input":{"description":"Review implementation"}
            }]}}),
            &mut Vec::new(),
        )
        .unwrap();
        // Task metadata can refine the name before the child starts working.
        p.frame(
            json!({"type":"system","subtype":"task_started","task_id":"review-task",
                "tool_use_id":"agent-call","description":"Correctness review"}),
            &mut Vec::new(),
        )
        .unwrap();
        p.frame(
            json!({"type":"assistant","parent_tool_use_id":"agent-call",
            "message":{"id":"child-message","content":[{
                "type":"tool_use","id":"child-read","name":"Read",
                "input":{"file_path":"source.rs"}
            }]}}),
            &mut Vec::new(),
        )
        .unwrap();

        for update in [
            json!({"type":"system","subtype":"task_progress","task_id":"review-task",
                "description":"Running cd /repo && cargo check",
                "summary":"Inspecting files"}),
            json!({"type":"system","subtype":"task_updated","task_id":"review-task",
                "patch":{"description":"Running Read phases."}}),
            json!({"type":"system","subtype":"task_notification","task_id":"review-task",
                "description":"Finished reviewing source.rs","status":"completed",
                "summary":"No regressions found."}),
        ] {
            let events = p.frame(update, &mut Vec::new()).unwrap();
            let call = tool(&events);
            let Some(Panel::Agent(run)) = call.panel() else {
                panic!()
            };
            assert_eq!(run.display_name(), "Correctness review");
            assert_eq!(run.display_brief(), "Correctness review");
            assert_eq!(run.status_line(&call.state), "1 step");
            assert!(run.steps.iter().any(|step| step.text == "Inspecting files"));
        }
        assert_eq!(p.tools["agent-call"].state, ToolState::Completed);
        assert_eq!(p.tools["agent-call"].output, "No regressions found.");
    }
    #[test]
    fn claude_runs_count_tokens_from_their_transcript_and_stop_by_their_task() {
        let dir = std::env::temp_dir().join(format!(
            "subagent-run-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("agent-task.jsonl");
        std::fs::write(
            &file,
            format!(
                "{}\n",
                json!({"type":"assistant","message":{"id":"m1","model":"claude-haiku-5-5",
                    "usage":{"input_tokens":10,"cache_read_input_tokens":100,"output_tokens":188},
                    "content":[]}})
            ),
        )
        .unwrap();
        let mut p = protocol(Kind::Claude);
        let run = |p: &Protocol| {
            let Some(Panel::Agent(run)) = p.tools["agent"].panel() else {
                panic!()
            };
            run
        };
        p.frame(
            json!({"type":"assistant","message":{"content":[{
                "type":"tool_use","id":"agent","name":"Agent",
                "input":{"description":"Review","run_in_background":true}
            }]}}),
            &mut Vec::new(),
        )
        .unwrap();
        p.frame(
            json!({"type":"system","subtype":"task_started","task_id":"task","tool_use_id":"agent",
                "description":"Review","prompt":"Review the whole diff",
                "subagent_type":"code-reviewer","is_backgrounded":true,"task_type":"local_agent"}),
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(run(&p).task_id.as_deref(), Some("task"));
        assert_eq!(run(&p).prompt.as_deref(), Some("Review the whole diff"));
        assert_eq!(run(&p).agent_type.as_deref(), Some("code-reviewer"));
        assert!(run(&p).started_at.is_some());

        // The mirrored message's output is an early snapshot, standing in for now.
        p.frame(
            json!({"type":"assistant","parent_tool_use_id":"agent","message":{
                "id":"m1","usage":{"input_tokens":10,"output_tokens":5},"content":[]}}),
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(run(&p).usage.unwrap().output, 5);
        p.frame(
            json!({"type":"system","subtype":"task_progress","task_id":"task",
                "usage":{"total_tokens":4242,"tool_uses":3,"duration_ms":9000}}),
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(run(&p).usage.unwrap().tool_uses, Some(3));

        // The launch receipt names the transcript; the next tick reads it.
        p.frame(
            json!({"type":"user","tool_use_result":{"agentId":"task","outputFile":file},
                "message":{"content":[{"type":"tool_result","tool_use_id":"agent","content":"ok"}]}}),
            &mut Vec::new(),
        )
        .unwrap();
        assert!(!p.subagent_tick().is_empty());
        let usage = run(&p).usage.unwrap();
        assert_eq!(usage.output, 188, "the file's final count wins");
        assert_eq!(usage.cache_read, 100);
        assert_eq!(usage.context_used, Some(298));
        assert_eq!(usage.duration_ms, Some(9000));
        assert!(run(&p).transcript_path.is_some());

        let mut stdin = Vec::new();
        p.stop_agent("agent", &mut stdin).unwrap();
        let sent: Value = serde_json::from_slice(&stdin).unwrap();
        assert_eq!(sent["request"]["subtype"], "stop_task");
        assert_eq!(sent["request"]["task_id"], "task");
        assert!(run(&p).stopped);
        assert!(!p.subagent_tick().is_empty(), "the stop is sent on");

        p.frame(
            json!({"type":"system","subtype":"task_notification","task_id":"task",
                "tool_use_id":"agent","status":"killed","summary":"Stopped"}),
            &mut Vec::new(),
        )
        .unwrap();
        assert!(run(&p).ended_at.is_some());
        assert_eq!(run(&p).status_line(&p.tools["agent"].state), "stopped");
        p.frame(
            json!({"type":"result","modelUsage":{"claude-haiku-5-5":{"contextWindow":200000}}}),
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(run(&p).usage.unwrap().context_window, Some(200000));
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn a_subagents_own_background_command_is_marked_as_nested() {
        let mut p = protocol(Kind::Claude);
        p.frame(
            json!({"type":"assistant","message":{"content":[{
                "type":"tool_use","id":"agent","name":"Agent","input":{"description":"Idle"}
            }]}}),
            &mut Vec::new(),
        )
        .unwrap();
        p.frame(
            json!({"type":"assistant","parent_tool_use_id":"agent","message":{"id":"m","content":[{
                "type":"tool_use","id":"child-bash","name":"Bash","input":{"command":"ping"}
            }]}}),
            &mut Vec::new(),
        )
        .unwrap();
        p.frame(
            json!({"type":"system","subtype":"task_started","task_id":"child",
            "tool_use_id":"child-bash","description":"Run ping","task_type":"local_bash"}),
            &mut Vec::new(),
        )
        .unwrap();
        p.frame(
            json!({"type":"system","subtype":"task_started","task_id":"own",
            "description":"Dev server","task_type":"local_bash"}),
            &mut Vec::new(),
        )
        .unwrap();
        let tasks = &p.activities.claude_tasks;
        assert!(tasks.iter().find(|task| task.id == "child").unwrap().nested);
        assert!(!tasks.iter().find(|task| task.id == "own").unwrap().nested);
    }
    #[test]
    fn claude_task_ids_progress_and_reports_come_from_task_events() {
        let mut p = protocol(Kind::Claude);
        p.tools
            .insert("agent".into(), ToolCall::new("agent", "Agent"));
        p.frame(json!({"type":"system","subtype":"task_started","task_id":"actual-task","tool_use_id":"agent","description":"Review","is_backgrounded":true}), &mut Vec::new()).unwrap();
        p.frame(json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"agent","content":"Background launch receipt"}]}}), &mut Vec::new()).unwrap();
        assert_eq!(p.tools["agent"].state, ToolState::Running);
        assert!(p.tools["agent"].output.is_empty());
        let progress = p.frame(json!({"type":"system","subtype":"task_progress","task_id":"actual-task","summary":"Inspecting files"}), &mut Vec::new()).unwrap();
        let Some(Panel::Agent(run)) = tool(&progress).panel() else {
            panic!()
        };
        assert_eq!(run.ids, vec!["actual-task"]);
        assert_eq!(run.steps[0].text, "Inspecting files");
        assert!(tool(&progress).output.is_empty());
        let done = p.frame(json!({"type":"system","subtype":"task_notification","task_id":"actual-task","status":"failed","summary":"Provider reported failure"}), &mut Vec::new()).unwrap();
        assert_eq!(tool(&done).state, ToolState::Failed);
        assert_eq!(tool(&done).output, "Provider reported failure");
        let orphan = p.frame(json!({"type":"assistant","parent_tool_use_id":"unknown","message":{"id":"x","content":[{"type":"text","text":"Unattributed child"}]}}), &mut Vec::new()).unwrap();
        assert!(orphan.is_empty());
    }
    #[test]
    fn claude_background_tasks_show_once_the_answer_yields_and_clear_as_they_finish() {
        let mut p = protocol(Kind::Claude);
        let tick = |p: &mut Protocol| {
            p.lifecycle_tick(Instant::now(), &mut Vec::new())
                .unwrap()
                .into_iter()
                .find_map(|event| match event {
                    Event::Background(tasks) => Some(tasks),
                    _ => None,
                })
        };
        p.frame(json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"dev-call","name":"Bash","input":{"command":"npm run dev","run_in_background":true}}]}}), &mut Vec::new()).unwrap();
        p.frame(json!({"type":"system","subtype":"task_started","task_id":"dev","tool_use_id":"dev-call","description":"Start dev server","task_type":"local_bash","is_backgrounded":true}), &mut Vec::new()).unwrap();
        p.frame(json!({"type":"system","subtype":"task_started","task_id":"review","description":"Review","task_type":"local_agent"}), &mut Vec::new()).unwrap();
        // Work the agent is still doing in the foreground is not background.
        assert_eq!(tick(&mut p), None);

        p.frame(
            json!({"type":"result","result":"Started it."}),
            &mut Vec::new(),
        )
        .unwrap();
        let tasks = tick(&mut p).unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].description, "Start dev server");
        assert_eq!(tasks[0].command.as_deref(), Some("npm run dev"));
        assert!(!tasks[0].agent && tasks[1].agent);
        assert_eq!(tick(&mut p), None, "an unchanged list is not sent again");

        p.frame(json!({"type":"system","subtype":"task_updated","task_id":"review","patch":{"status":"completed"}}), &mut Vec::new()).unwrap();
        let tasks = tick(&mut p).unwrap();
        assert_eq!(
            tasks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["dev"]
        );

        p.frame(
            json!({"type":"system","subtype":"background_tasks_changed","tasks":[]}),
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(tick(&mut p), Some(Vec::new()));
    }

    fn agy_protocol(session: &str, brain_root: &std::path::Path) -> Protocol {
        let mut p = protocol(Kind::Antigravity);
        p.acp.session = session.into();
        p.activities.agy_brain_override = Some(brain_root.to_path_buf());
        p
    }

    #[test]
    fn agy_invoke_subagent_holds_open_discovers_descriptor_streams_and_wakes() {
        let dir = std::env::temp_dir().join(format!(
            "agy-subagent-live-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        let parent = "parent-conv-1";
        let child = "child-conv-1";
        let subagents_dir = dir.join(parent).join(".system_generated").join("subagents");
        let child_logs = dir.join(child).join(".system_generated").join("logs");
        std::fs::create_dir_all(&subagents_dir).unwrap();
        std::fs::create_dir_all(&child_logs).unwrap();

        let mut p = agy_protocol(parent, &dir);
        let mut events = Vec::new();
        p.acp_update(
            &json!({"sessionUpdate":"usage_update","used":12000,"size":1048576}),
            &mut events,
        );
        // Spawn frame + immediate completed ack (as `agy acp` sends on spawn).
        p.acp_update(
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_sub_1",
                "name": "invoke_subagent",
                "title": "Run invoke_subagent",
                "kind": "other",
                "status": "in_progress",
                "rawInput": {
                    "Role": "Version Reader",
                    "TypeName": "research",
                    "Model": "flash",
                    "Prompt": "Read Cargo.toml and report the version."
                }
            }),
            &mut events,
        );
        p.acp_update(
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_sub_1",
                "status": "completed"
            }),
            &mut events,
        );
        let spawned = &p.tools["call_sub_1"];
        assert_eq!(spawned.state, ToolState::Running, "must hold open after spawn ack");
        assert_eq!(
            spawned.display.as_ref().and_then(|d| d["kind"].as_str()),
            Some("agent")
        );
        let Some(Panel::Agent(run)) = spawned.panel() else {
            panic!("expected agent panel");
        };
        assert_eq!(run.name.as_deref(), Some("Version Reader"));
        assert_eq!(run.agent_type.as_deref(), Some("research"));
        assert_eq!(
            run.prompt.as_deref(),
            Some("Read Cargo.toml and report the version.")
        );
        assert!(run.started_at.is_some());

        // Write descriptor and in-progress child transcript.
        std::fs::write(
            subagents_dir.join(format!("{child}.json")),
            serde_json::to_string(&json!({
                "conversationId": child,
                "subagentDescriptor": {"typeName": "research", "role": "Version Reader"},
                "state": "SUBAGENT_STATE_ALIVE",
                "spawnStepIndex": 2
            }))
            .unwrap(),
        )
        .unwrap();
        let transcript_path = child_logs.join("transcript.jsonl");
        let step1 = format!(
            "{}\n{}\n{}\n",
            json!({"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=parent-conv-1 content=Read Cargo.toml and report the version.\n</SYSTEM_MESSAGE>"}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-hydrogen-tiered-high","input_tokens":10000,"cache_read_tokens":500,"output_tokens":200,"thinking":"Inspecting Cargo.toml","tool_calls":[{"name":"read_file","args":{"Path":"\"/repo/Cargo.toml\""}}]}),
            json!({"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","content":"Created At: 2026-11-29\n1: version = \"1.2.3\""})
        );
        std::fs::write(&transcript_path, &step1).unwrap();

        p.activities.subagents_read_at = None;
        let tick_events = p.subagent_tick();
        assert!(!tick_events.is_empty());
        let live_tool = &p.tools["call_sub_1"];
        assert_eq!(live_tool.state, ToolState::Running);
        let Some(Panel::Agent(run)) = live_tool.panel() else {
            panic!();
        };
        assert_eq!(run.ids, vec![child]);
        assert_eq!(run.model.as_deref(), Some("gemini-4-hydrogen-tiered-high"));
        assert!(run.transcript_path.as_deref().is_some_and(|p| p.ends_with("transcript.jsonl")));
        assert_eq!(run.steps.len(), 2, "thinking + read_file step");
        let usage = run.usage.expect("usage populated from child transcript");
        assert_eq!(usage.uncached, 10000);
        assert_eq!(usage.cache_read, 500);
        assert_eq!(usage.output, 200);
        assert_eq!(usage.context_used, Some(10700));
        assert_eq!(usage.context_window, Some(1_048_576));
        assert_eq!(usage.tool_uses, Some(1));

        // Child delivers its message and finishes.
        let step2 = format!(
            "{step1}{}\n{}\n{}\n",
            json!({"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-hydrogen-tiered-high","input_tokens":1000,"cache_read_tokens":10000,"output_tokens":40,"tool_calls":[{"name":"send_message","args":{"Recipient":format!("\"{parent}\""),"Message":"\"Version is 1.2.3\""}}]}),
            json!({"step_index":4,"source":"MODEL","type":"GENERIC","status":"DONE","content":"Message sent."}),
            json!({"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-hydrogen-tiered-high","input_tokens":100,"cache_read_tokens":11000,"output_tokens":15,"content":"Sent the version."})
        );
        std::fs::write(&transcript_path, &step2).unwrap();
        p.activities.subagents_read_at = None;
        let done_events = p.subagent_tick();
        assert!(!done_events.is_empty());
        let finished = &p.tools["call_sub_1"];
        assert_eq!(finished.state, ToolState::Completed);
        assert_eq!(finished.output, "Version is 1.2.3");
        let Some(Panel::Agent(run)) = finished.panel() else {
            panic!();
        };
        assert!(run.ended_at.is_some());
        assert_eq!(run.response.as_deref(), Some("Version is 1.2.3"));

        // Parent wakes the same child with a follow-up send_message.
        let mut wake_events = Vec::new();
        p.acp_update(
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_msg_1",
                "name": "send_message",
                "title": "Run send_message",
                "status": "completed",
                "rawInput": {"Recipient": child, "Message": "Also check edition"}
            }),
            &mut wake_events,
        );
        assert_eq!(p.tools["call_sub_1"].state, ToolState::Running);
        let Some(Panel::Agent(woken)) = p.tools["call_sub_1"].panel() else {
            panic!();
        };
        assert!(woken.ended_at.is_none());
        // Polling before the child appends its next step must not re-settle immediately.
        p.activities.subagents_read_at = None;
        let _ = p.subagent_tick();
        assert_eq!(p.tools["call_sub_1"].state, ToolState::Running);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agy_parallel_siblings_killed_state_failed_spawn_and_turn_settlement() {
        let dir = std::env::temp_dir().join(format!(
            "agy-subagent-multi-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        let parent = "parent-multi";
        let subagents_dir = dir.join(parent).join(".system_generated").join("subagents");
        let messages_dir = dir.join(parent).join(".system_generated").join("messages");
        std::fs::create_dir_all(&subagents_dir).unwrap();
        std::fs::create_dir_all(messages_dir.join("undelivered")).unwrap();

        let mut p = agy_protocol(parent, &dir);
        let mut events = Vec::new();
        // Failed spawn must not remain running.
        p.acp_update(
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_fail",
                "name": "invoke_subagent",
                "status": "failed",
                "rawInput": {"Role": "Broken", "TypeName": "research", "Prompt": "x"}
            }),
            &mut events,
        );
        assert_eq!(p.tools["call_fail"].state, ToolState::Failed);
        assert!(p.tools.get_mut("call_fail").unwrap().agent_mut().unwrap().ended_at.is_some());

        // Two siblings sharing identical Role + TypeName.
        for call_id in ["call_a", "call_b"] {
            p.acp_update(
                &json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": call_id,
                    "name": "invoke_subagent",
                    "status": "completed",
                    "rawInput": {"Role": "Worker", "TypeName": "research", "Prompt": "Work"}
                }),
                &mut events,
            );
        }
        std::fs::write(
            subagents_dir.join("child-a.json"),
            serde_json::to_string(&json!({
                "conversationId": "child-a",
                "subagentDescriptor": {"typeName": "research", "role": "Worker"},
                "state": "SUBAGENT_STATE_ALIVE",
                "spawnStepIndex": 2
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            subagents_dir.join("child-b.json"),
            serde_json::to_string(&json!({
                "conversationId": "child-b",
                "subagentDescriptor": {"typeName": "research", "role": "Worker"},
                "state": "SUBAGENT_STATE_KILLED",
                "spawnStepIndex": 3
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            messages_dir.join("msg-1.json"),
            serde_json::to_string(&json!({
                "sender": "child-a",
                "content": "Delivered via messages dir"
            }))
            .unwrap(),
        )
        .unwrap();

        p.activities.subagents_read_at = None;
        let _ = p.subagent_tick();
        assert_eq!(
            p.tools.get_mut("call_a").unwrap().agent_mut().unwrap().ids,
            vec!["child-a"]
        );
        assert_eq!(
            p.tools.get_mut("call_b").unwrap().agent_mut().unwrap().ids,
            vec!["child-b"]
        );
        assert_eq!(
            p.tools["call_b"].state,
            ToolState::Cancelled,
            "SUBAGENT_STATE_KILLED settles child-b as Cancelled"
        );
        assert_eq!(p.tools["call_a"].state, ToolState::Running);

        // Parent turn settles: child-a resolves its fallback message and finishes.
        let mut settled_events = Vec::new();
        p.acp_turn_settled(&mut settled_events);
        assert!(p.done);
        assert_eq!(p.tools["call_a"].state, ToolState::Completed);
        assert_eq!(p.tools["call_a"].output, "Delivered via messages dir");
        assert!(settled_events.contains(&Event::Done));

        std::fs::remove_dir_all(dir).unwrap();
    }
}
