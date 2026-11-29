//! claudeSubagentTranscript.ts: Claude writes every subagent's conversation to
//! its own JSONL file and hands the path over as the task's `outputFile`. The
//! parent's stream mirrors the subagent's messages too, but with the usage each
//! one had when its first content block landed, so output counts there are a
//! fraction of the real ones. The file has every request's final usage, so it
//! is what a run's tokens are counted from and what its context view shows.
use super::{
    tasks::{AgentStep, AgentUsage},
    ToolCall, ToolState,
};
use crate::transcript::{Row, Transcript};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
};

/// The most of the conversation a context view holds on to.
const MAX_ENTRIES: usize = 600;
const MAX_TEXT: usize = 20_000;
const MAX_TOOL_OUTPUT: usize = 4_000;
/// How much one read takes in, so a huge file can't stall the provider thread.
const READ_CHUNK: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RequestUsage {
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
}
impl RequestUsage {
    /// One request's usage from a mirrored assistant message.
    pub fn from_value(usage: &Value) -> Option<Self> {
        let usage = usage.as_object()?;
        let count = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
        Some(Self {
            input: count("input_tokens"),
            cache_read: count("cache_read_input_tokens"),
            cache_write: count("cache_creation_input_tokens"),
            output: count("output_tokens"),
        })
    }
}

/// A request's records repeat its usage as it streams; keep the largest.
pub fn merge_request(requests: &mut HashMap<String, RequestUsage>, id: &str, next: RequestUsage) {
    let entry = requests.entry(id.to_owned()).or_default();
    entry.input = entry.input.max(next.input);
    entry.cache_read = entry.cache_read.max(next.cache_read);
    entry.cache_write = entry.cache_write.max(next.cache_write);
    entry.output = entry.output.max(next.output);
}

/// Every request's tokens, with the window as the latest one left it.
pub fn usage_from_requests(
    requests: &HashMap<String, RequestUsage>,
    last: Option<&str>,
) -> Option<AgentUsage> {
    if requests.is_empty() {
        return None;
    }
    let mut usage = AgentUsage::default();
    for request in requests.values() {
        usage.uncached += request.input + request.cache_write;
        usage.cache_read += request.cache_read;
        usage.cache_write += request.cache_write;
        usage.output += request.output;
    }
    usage.context_used = last
        .and_then(|id| requests.get(id))
        .map(|last| last.input + last.cache_read + last.cache_write + last.output);
    Some(usage)
}

enum Entry {
    Said { role: &'static str, text: String },
    Tool(Box<ToolCall>),
}

/// An incremental reader of one run's transcript file.
pub struct SubagentTranscript {
    path: PathBuf,
    offset: u64,
    requests: HashMap<String, RequestUsage>,
    last_request: Option<String>,
    model: Option<String>,
    /// The conversation itself, kept only by readers that show it.
    entries: Option<Vec<Entry>>,
    tools: HashMap<String, usize>,
    /// A live log or agy transcript names a result by order rather than tool id:
    /// the calls still waiting for theirs, oldest first, with where each sits
    /// in `entries`.
    open_calls: Vec<(String, usize)>,
    /// The summary a live log closes with: the opening of the run's reply.
    summary: Option<String>,
    /// DSH writes its child sessions as a zstd-compressed v4 JSONL log that
    /// grows by appended frames, never over ACP. Such a reader decodes the
    /// whole file and rebuilds, rather than reading forward by byte offset.
    dsh: bool,
    /// How a DSH child's latest turn ended, once one has: a spawned child runs
    /// a single task, so its `turn/end` is the run's own outcome.
    dsh_outcome: Option<ToolState>,
    /// How an Antigravity (`agy`) child's latest turn ended, once a terminal
    /// `PLANNER_RESPONSE` (no tool calls) or error step has landed.
    agy_outcome: Option<ToolState>,
    /// Latest message an `agy` child sent back via `send_message`, preferred
    /// as its report over a closing acknowledgement.
    agy_sent_message: Option<String>,
    /// Counter for request ids in Pi/OMP JSONL transcripts (which have no
    /// per-request message id).
    pi_request_seq: u64,
}

impl SubagentTranscript {
    /// A reader that counts tokens only.
    pub fn usage_only(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            offset: 0,
            requests: HashMap::new(),
            last_request: None,
            model: None,
            entries: None,
            tools: HashMap::new(),
            open_calls: Vec::new(),
            summary: None,
            dsh: false,
            dsh_outcome: None,
            agy_outcome: None,
            agy_sent_message: None,
            pi_request_seq: 0,
        }
    }
    /// A reader that also keeps the conversation, for the context view.
    /// Automatically enables DSH zstd decoding for `.zstd` logs.
    pub fn conversation(path: impl Into<PathBuf>) -> Self {
        let path: PathBuf = path.into();
        let dsh = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("zstd"));
        Self {
            entries: Some(Vec::new()),
            dsh,
            ..Self::usage_only(path)
        }
    }
    /// A reader of one DSH child session's compressed v4 JSONL log. It keeps
    /// the conversation — a DSH child never streams over ACP, so this file is
    /// the only place its steps, reply and tokens are to be had.
    pub fn dsh(path: impl Into<PathBuf>) -> Self {
        Self {
            dsh: true,
            ..Self::conversation(path)
        }
    }
    /// A reader of one Antigravity (`agy`) child conversation's
    /// `transcript.jsonl`. Keeps the full conversation because `agy acp` does
    /// not stream child tool calls or tokens over the parent's wire.
    pub fn agy(path: impl Into<PathBuf>) -> Self {
        Self::conversation(path)
    }
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }
    pub fn model(&self) -> Option<&str> {
        self.model.as_deref()
    }
    pub fn usage(&self) -> Option<AgentUsage> {
        usage_from_requests(&self.requests, self.last_request.as_deref())
    }
    /// How many tool calls have been recorded in the conversation.
    pub fn tool_uses(&self) -> u64 {
        self.entries.as_ref().map_or(0, |entries| {
            entries
                .iter()
                .filter(|entry| matches!(entry, Entry::Tool(_)))
                .count() as u64
        })
    }

    /// Read whatever the run has written since the last read. Returns true
    /// when anything new arrived; only whole lines are taken, so a line still
    /// being written is left for next time.
    pub fn read(&mut self) -> std::io::Result<bool> {
        if self.dsh {
            return self.read_dsh();
        }
        // `outputFile` is a /tmp symlink into the session's own directory.
        if let Ok(path) = std::fs::canonicalize(&self.path) {
            self.path = path;
        }
        let mut file = std::fs::File::open(&self.path)?;
        let size = file.metadata()?.len();
        if size < self.offset {
            // The file was replaced; start it over rather than read past its end.
            self.reset();
        }
        let mut changed = false;
        while self.offset < size {
            file.seek(SeekFrom::Start(self.offset))?;
            let mut chunk = Vec::new();
            (&mut file).take(READ_CHUNK).read_to_end(&mut chunk)?;
            let Some(end) = chunk.iter().rposition(|byte| *byte == b'\n') else {
                // One line longer than a chunk is taken whole, or never ends.
                if chunk.len() as u64 == READ_CHUNK {
                    let mut rest = Vec::new();
                    file.read_to_end(&mut rest)?;
                    chunk.extend(rest);
                    if let Some(end) = chunk.iter().rposition(|byte| *byte == b'\n') {
                        changed |= self.feed(&chunk[..=end]);
                        self.offset += end as u64 + 1;
                        continue;
                    }
                }
                break;
            };
            changed |= self.feed(&chunk[..=end]);
            self.offset += end as u64 + 1;
        }
        Ok(changed)
    }

    fn reset(&mut self) {
        self.offset = 0;
        self.requests.clear();
        self.tools.clear();
        self.last_request = None;
        self.open_calls.clear();
        self.summary = None;
        self.dsh_outcome = None;
        self.agy_outcome = None;
        self.agy_sent_message = None;
        self.pi_request_seq = 0;
        if let Some(entries) = &mut self.entries {
            entries.clear();
        }
    }

    /// Decode the whole DSH child log and rebuild from it. A DSH log grows by
    /// appended zstd frames, so `offset` tracks its compressed length and a
    /// read redecodes only when it has grown.
    fn read_dsh(&mut self) -> std::io::Result<bool> {
        let compressed = std::fs::read(&self.path)?;
        let size = compressed.len() as u64;
        if size == self.offset && self.offset != 0 {
            return Ok(false);
        }
        let decoded = zstd::stream::decode_all(&compressed[..])?;
        self.reset();
        self.offset = size;
        self.dsh_feed(&decoded);
        Ok(true)
    }

    /// The outcome a DSH child's run has reached, or `None` while it still
    /// works. The tick finishes the parent's agent row once this is `Some`.
    pub fn dsh_outcome(&self) -> Option<ToolState> {
        self.dsh_outcome.clone()
    }

    /// The outcome an Antigravity (`agy`) child's run has reached, or `None`
    /// while it is still working.
    pub fn agy_outcome(&self) -> Option<ToolState> {
        self.agy_outcome.clone()
    }

    /// Latest message an `agy` child delivered via `send_message`, if any.
    pub fn agy_sent_message(&self) -> Option<&str> {
        self.agy_sent_message.as_deref()
    }

    /// Clear a settled Antigravity outcome when the parent wakes the child with
    /// another `send_message`, before the child writes its next step to disk.
    pub fn clear_agy_outcome(&mut self) {
        self.agy_outcome = None;
        self.agy_sent_message = None;
    }

    /// Take in a DSH child's committed v4 JSONL events: its reasoning and
    /// answer, the model it ran, the tools it called and their results, and
    /// each request's tokens. DSH commits whole messages, so there are no
    /// streaming repeats to merge away.
    fn dsh_feed(&mut self, bytes: &[u8]) {
        for line in bytes.split(|byte| *byte == b'\n') {
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(record) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            let data = &record["data"];
            match record["type"].as_str() {
                Some("subagent/descriptor") => {
                    if let Some(model) = trimmed(&data["agentModel"]) {
                        self.model = Some(model.to_owned());
                    }
                }
                Some("assistant/message") => self.dsh_assistant(&record),
                // A spawned child runs one task; its latest turn's end is the
                // run's own outcome. A fresh turn means it is working again.
                Some("turn/start") => self.dsh_outcome = None,
                Some("turn/end") => {
                    self.dsh_outcome = Some(match data["reason"]["kind"].as_str() {
                        Some("error") => ToolState::Failed,
                        Some("cancelled" | "canceled" | "aborted") => ToolState::Cancelled,
                        _ => ToolState::Completed,
                    });
                }
                Some("tool/call") => {
                    let Some(entries) = &mut self.entries else {
                        continue;
                    };
                    let Some(id) = data["callId"].as_str() else {
                        continue;
                    };
                    if self.tools.contains_key(id) {
                        continue;
                    }
                    let mut call = ToolCall::new(id, data["name"].as_str().unwrap_or("Tool"));
                    if let Some(input) = data["arguments"].as_str() {
                        call.input = input.to_owned();
                    }
                    call.state = ToolState::Running;
                    if push(entries, Entry::Tool(Box::new(call))) {
                        self.tools.insert(id.to_owned(), entries.len() - 1);
                    }
                }
                Some("tool/result") => {
                    let message = &data["message"];
                    let Some(entries) = &mut self.entries else {
                        continue;
                    };
                    let Some(index) = message["toolCallId"]
                        .as_str()
                        .and_then(|id| self.tools.get(id))
                    else {
                        continue;
                    };
                    let Some(Entry::Tool(call)) = entries.get_mut(*index) else {
                        continue;
                    };
                    call.state = if message["isError"] == true {
                        ToolState::Failed
                    } else {
                        ToolState::Completed
                    };
                    call.output = capped(result_text(&message["content"]).trim(), MAX_TOOL_OUTPUT);
                }
                _ => {}
            }
        }
    }

    fn dsh_assistant(&mut self, record: &Value) {
        let data = &record["data"];
        // DSH has no cache-write tokens; its `totalTokens` is the context size,
        // which equals input + cacheRead + output, so the shared window formula
        // lands on it. Each committed message is its own request.
        if let Some(usage) = data["usage"].as_object() {
            let count = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
            let id = record["seq"].as_u64().unwrap_or(0).to_string();
            merge_request(
                &mut self.requests,
                &id,
                RequestUsage {
                    input: count("inputTokens"),
                    cache_read: count("cacheReadTokens"),
                    cache_write: 0,
                    output: count("outputTokens"),
                },
            );
            self.last_request = Some(id);
        }
        let Some(entries) = &mut self.entries else {
            return;
        };
        for block in data["message"]["content"].as_array().into_iter().flatten() {
            let role = match block["type"].as_str() {
                Some("reasoning") => "reasoning",
                Some("text") => "assistant",
                _ => continue,
            };
            if let Some(text) = trimmed(&block["text"]) {
                push(
                    entries,
                    Entry::Said {
                        role,
                        text: capped(text, MAX_TEXT),
                    },
                );
            }
        }
    }

    /// Take in complete lines: Claude's JSONL records, Antigravity (`agy`)
    /// `transcript.jsonl` steps, Pi/OMP session JSONL records, or the lines of
    /// a Hermes live log. Returns true when anything was recorded.
    pub fn feed(&mut self, bytes: &[u8]) -> bool {
        let mut changed = false;
        for line in bytes.split(|byte| *byte == b'\n') {
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(record) = serde_json::from_slice::<Value>(line) else {
                if let Ok(text) = std::str::from_utf8(line) {
                    changed |= self.live_log_line(text);
                }
                continue;
            };
            if record["step_index"].is_u64() && record["type"].is_string() {
                changed |= self.agy_step(&record);
                continue;
            }
            match record["type"].as_str() {
                Some("assistant") => changed |= self.assistant(&record),
                Some("user") if record["isMeta"] != true => changed |= self.user(&record),
                Some("model_change") => {
                    if let Some(model) = pi_model_name(&record["provider"], &record["modelId"]) {
                        self.model = Some(model);
                        changed = true;
                    }
                }
                Some("message") if record["message"].is_object() => {
                    changed |= self.pi_message(&record["message"]);
                }
                None if matches!(
                    record["role"].as_str(),
                    Some("user" | "assistant" | "toolResult")
                ) =>
                {
                    changed |= self.pi_message(&record);
                }
                _ => {}
            }
        }
        changed
    }

    /// One step line of an Antigravity (`agy`) child's `transcript.jsonl`.
    fn agy_step(&mut self, record: &Value) -> bool {
        let step_type = record["type"].as_str().unwrap_or("");
        let status = record["status"].as_str();
        let step_index = record["step_index"].as_u64().unwrap_or(0);
        match step_type {
            "SYSTEM_MESSAGE" => {
                self.agy_outcome = None;
                self.agy_sent_message = None;
                let Some(entries) = &mut self.entries else {
                    return false;
                };
                let Some(raw) = trimmed(&record["content"]) else {
                    return false;
                };
                let text = extract_agy_system_message(raw);
                if text.is_empty() {
                    return false;
                }
                push(
                    entries,
                    Entry::Said {
                        role: "user",
                        text: capped(text, MAX_TEXT),
                    },
                )
            }
            "USER_INPUT" => {
                self.agy_outcome = None;
                self.agy_sent_message = None;
                let Some(entries) = &mut self.entries else {
                    return false;
                };
                let Some(raw) = trimmed(&record["content"]) else {
                    return false;
                };
                let text = extract_agy_user_text(raw);
                if text.is_empty() {
                    return false;
                }
                push(
                    entries,
                    Entry::Said {
                        role: "user",
                        text: capped(&text, MAX_TEXT),
                    },
                )
            }
            "PLANNER_RESPONSE" => {
                let mut changed = false;
                if let Some(model) = trimmed(&record["model"]) {
                    if self.model.as_deref() != Some(model) {
                        self.model = Some(model.to_owned());
                        changed = true;
                    }
                }
                let input = record["input_tokens"].as_u64().unwrap_or(0);
                let cache_read = record["cache_read_tokens"].as_u64().unwrap_or(0);
                let cache_write = record["cache_write_tokens"].as_u64().unwrap_or(0);
                let output = record["output_tokens"].as_u64().unwrap_or(0);
                if input + cache_read + cache_write + output > 0 {
                    let id = format!("agy-{step_index}");
                    merge_request(
                        &mut self.requests,
                        &id,
                        RequestUsage {
                            input,
                            cache_read,
                            cache_write,
                            output,
                        },
                    );
                    self.last_request = Some(id);
                    changed = true;
                }
                let tool_calls = record["tool_calls"].as_array();
                let has_tools = tool_calls.is_some_and(|calls| !calls.is_empty());
                if let Some(entries) = &mut self.entries {
                    if let Some(thought) = trimmed(&record["thinking"]) {
                        changed |= push(
                            entries,
                            Entry::Said {
                                role: "reasoning",
                                text: capped(thought, MAX_TEXT),
                            },
                        );
                    }
                    if let Some(text) = trimmed(&record["content"]) {
                        changed |= push(
                            entries,
                            Entry::Said {
                                role: "assistant",
                                text: capped(text, MAX_TEXT),
                            },
                        );
                    } else if matches!(status, Some("ERROR" | "FAILED")) {
                        if let Some(err) = trimmed(&record["error"]) {
                            changed |= push(
                                entries,
                                Entry::Said {
                                    role: "assistant",
                                    text: capped(err, MAX_TEXT),
                                },
                            );
                        }
                    }
                    for (idx, tc) in tool_calls.into_iter().flatten().enumerate() {
                        let raw_name = tc["name"].as_str().unwrap_or("Tool");
                        let args = unwrap_agy_args(&tc["args"]);
                        if raw_name == "send_message" {
                            if let Some(msg) = args
                                .get("Message")
                                .or_else(|| args.get("message"))
                                .and_then(trimmed)
                            {
                                self.agy_sent_message = Some(capped(msg, MAX_TEXT));
                            }
                        }
                        let call_id = format!("agy-{step_index}-tool-{idx}");
                        let call = agy_tool_call(&call_id, raw_name, &args);
                        if push(entries, Entry::Tool(Box::new(call))) {
                            self.open_calls
                                .push((raw_name.to_owned(), entries.len() - 1));
                            changed = true;
                        }
                    }
                } else {
                    for tc in tool_calls.into_iter().flatten() {
                        if tc["name"].as_str() == Some("send_message") {
                            let args = unwrap_agy_args(&tc["args"]);
                            if let Some(msg) = args
                                .get("Message")
                                .or_else(|| args.get("message"))
                                .and_then(trimmed)
                            {
                                self.agy_sent_message = Some(capped(msg, MAX_TEXT));
                            }
                        }
                    }
                }
                let next_outcome = match status {
                    Some("ERROR" | "FAILED") => Some(ToolState::Failed),
                    Some("CANCELED" | "CANCELLED" | "INTERRUPTED") => Some(ToolState::Cancelled),
                    Some("DONE") if !has_tools => Some(ToolState::Completed),
                    _ => None,
                };
                if self.agy_outcome != next_outcome {
                    self.agy_outcome = next_outcome;
                    changed = true;
                }
                changed
            }
            "ERROR_MESSAGE" => {
                let mut changed = self.agy_outcome != Some(ToolState::Failed);
                self.agy_outcome = Some(ToolState::Failed);
                if let Some(entries) = &mut self.entries {
                    if let Some(msg) = trimmed(&record["error"]).or_else(|| trimmed(&record["content"])) {
                        changed |= push(
                            entries,
                            Entry::Said {
                                role: "assistant",
                                text: capped(msg, MAX_TEXT),
                            },
                        );
                    }
                }
                changed
            }
            "CHECKPOINT" | "EPHEMERAL_MESSAGE" => false,
            _ => {
                if matches!(status, Some("RUNNING" | "PENDING" | "IN_PROGRESS")) {
                    return false;
                }
                let Some(entries) = &mut self.entries else {
                    return false;
                };
                if self.open_calls.is_empty() {
                    return false;
                }
                let (_, index) = self.open_calls.remove(0);
                let Some(Entry::Tool(call)) = entries.get_mut(index) else {
                    return false;
                };
                call.state = match status {
                    Some("ERROR" | "FAILED") => ToolState::Failed,
                    Some("CANCELED" | "CANCELLED" | "INTERRUPTED") => ToolState::Cancelled,
                    _ => ToolState::Completed,
                };
                let body = record["content"]
                    .as_str()
                    .map(strip_agy_step_headers)
                    .filter(|s| !s.is_empty())
                    .or_else(|| trimmed(&record["error"]))
                    .unwrap_or("");
                call.output = capped(body, MAX_TOOL_OUTPUT);
                true
            }
        }
    }

    /// One Pi / OMP message object from a session `.jsonl` or raw JSONL log.
    fn pi_message(&mut self, msg: &Value) -> bool {
        match msg["role"].as_str() {
            Some("user") => {
                let Some(entries) = &mut self.entries else {
                    return false;
                };
                let said = result_text(&msg["content"]);
                if said.trim().is_empty() {
                    return false;
                }
                push(
                    entries,
                    Entry::Said {
                        role: "user",
                        text: capped(said.trim(), MAX_TEXT),
                    },
                )
            }
            Some("assistant") => {
                let mut changed = false;
                if let Some(model) = pi_model_name(&msg["provider"], &msg["model"]) {
                    if self.model.as_deref() != Some(model.as_str()) {
                        self.model = Some(model);
                        changed = true;
                    }
                }
                if let Some(usage) = msg["usage"].as_object() {
                    let count = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
                    let input = count("input");
                    let output = count("output");
                    let cache_read = count("cacheRead");
                    let cache_write = count("cacheWrite");
                    if input + output + cache_read + cache_write > 0 {
                        self.pi_request_seq += 1;
                        let id = format!("pi-{}", self.pi_request_seq);
                        merge_request(
                            &mut self.requests,
                            &id,
                            RequestUsage {
                                input,
                                cache_read,
                                cache_write,
                                output,
                            },
                        );
                        self.last_request = Some(id);
                        changed = true;
                    }
                }
                let Some(entries) = &mut self.entries else {
                    return changed;
                };
                for block in msg["content"].as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("thinking") => {
                            if let Some(text) =
                                trimmed(&block["thinking"]).or_else(|| trimmed(&block["text"]))
                            {
                                changed |= push(
                                    entries,
                                    Entry::Said {
                                        role: "reasoning",
                                        text: capped(text, MAX_TEXT),
                                    },
                                );
                            }
                        }
                        Some("text") => {
                            if let Some(text) = trimmed(&block["text"]) {
                                changed |= push(
                                    entries,
                                    Entry::Said {
                                        role: "assistant",
                                        text: capped(text, MAX_TEXT),
                                    },
                                );
                            }
                        }
                        Some("toolCall" | "tool_use") => {
                            let Some(id) = block["id"].as_str() else {
                                continue;
                            };
                            if self.tools.contains_key(id) {
                                continue;
                            }
                            let raw_name = block["name"].as_str().unwrap_or("Tool");
                            let name = normalize_pi_tool_name(raw_name);
                            let mut call = ToolCall::new(id, name);
                            let args = block
                                .get("arguments")
                                .or_else(|| block.get("input"))
                                .filter(|v| !v.is_null());
                            if let Some(args) = args {
                                call.input = args
                                    .as_str()
                                    .map(str::to_owned)
                                    .unwrap_or_else(|| args.to_string());
                            }
                            call.state = ToolState::Running;
                            if push(entries, Entry::Tool(Box::new(call))) {
                                self.tools.insert(id.to_owned(), entries.len() - 1);
                                changed = true;
                            }
                        }
                        _ => {}
                    }
                }
                changed
            }
            Some("toolResult") => {
                let Some(entries) = &mut self.entries else {
                    return false;
                };
                let Some(index) = msg["toolCallId"]
                    .as_str()
                    .or_else(|| msg["tool_use_id"].as_str())
                    .and_then(|id| self.tools.get(id))
                else {
                    return false;
                };
                let Some(Entry::Tool(call)) = entries.get_mut(*index) else {
                    return false;
                };
                call.state = if msg["isError"] == true {
                    ToolState::Failed
                } else {
                    ToolState::Completed
                };
                call.output = capped(result_text(&msg["content"]).trim(), MAX_TOOL_OUTPUT);
                true
            }
            _ => false,
        }
    }

    /// One line of a Hermes subagent's live log, as its
    /// tools/delegation_live_log.py writes it: `HH:MM:SS role     | text`. The
    /// log is a preview of the run, not its record: every line is folded to
    /// one and cut short, and none of them carries a token count.
    fn live_log_line(&mut self, line: &str) -> bool {
        let Some((role, text)) = live_log_parts(line) else {
            return false;
        };
        let Some(entries) = &mut self.entries else {
            return false;
        };
        match role {
            "user" => {
                let brief = text.strip_prefix("kickoff:").map_or(text, str::trim);
                push(
                    entries,
                    Entry::Said {
                        role: "user",
                        text: capped(brief, MAX_TEXT),
                    },
                )
            }
            "think" => push(
                entries,
                Entry::Said {
                    role: "reasoning",
                    text: capped(text, MAX_TEXT),
                },
            ),
            "assistant" => {
                // A long reply is written a piece at a time, each cut short.
                if let Some(Entry::Said {
                    role: "assistant",
                    text: said,
                }) = entries.last_mut()
                {
                    if said.len() < MAX_TEXT {
                        *said = capped(&format!("{said}\n\n{text}"), MAX_TEXT);
                    }
                    true
                } else {
                    push(
                        entries,
                        Entry::Said {
                            role: "assistant",
                            text: capped(text, MAX_TEXT),
                        },
                    )
                }
            }
            "tool" => {
                let started = text.strip_prefix("->").map_or(text, str::trim);
                let (name, preview) = match started.split_once('(') {
                    Some((name, rest)) => (name.trim(), rest.strip_suffix(')').unwrap_or(rest)),
                    None => (started, ""),
                };
                let mut call = live_log_call(&format!("live-{}", entries.len()), name, preview);
                call.state = ToolState::Running;
                if !push(entries, Entry::Tool(Box::new(call))) {
                    return false;
                }
                self.open_calls.push((name.to_owned(), entries.len() - 1));
                true
            }
            "result" => {
                // `<tool> ok 0.4s: <result>`, or `ERROR` in place of `ok`.
                let (head, body) = text.split_once(": ").unwrap_or((text, ""));
                let mut head = head.split_whitespace();
                let name = head.next().unwrap_or("");
                let failed = head.next() == Some("ERROR");
                // Calls made together report back in any order.
                let waiting = self
                    .open_calls
                    .iter()
                    .position(|(open, _)| open == name)
                    .or((!self.open_calls.is_empty()).then_some(0));
                let Some(waiting) = waiting else {
                    return false;
                };
                let (_, index) = self.open_calls.remove(waiting);
                let Some(Entry::Tool(call)) = entries.get_mut(index) else {
                    return false;
                };
                call.state = if failed {
                    ToolState::Failed
                } else {
                    ToolState::Completed
                };
                call.output = capped(body, MAX_TOOL_OUTPUT);
                true
            }
            "final" => {
                // The run is over; a call still waiting never got its result.
                let mut changed = false;
                for (_, index) in self.open_calls.drain(..) {
                    if let Some(Entry::Tool(call)) = entries.get_mut(index) {
                        call.state = ToolState::Cancelled;
                        changed = true;
                    }
                }
                // `status=… duration=…s summary: …`, then `end status=… [error: …]`.
                let said = if text.starts_with("end ") {
                    text.split_once(" error: ").map(|(_, error)| error)
                } else {
                    let summary = text.split_once("summary: ").map(|(_, summary)| summary);
                    self.summary = summary
                        .map(str::trim)
                        .filter(|summary| !summary.is_empty())
                        .map(|summary| capped(summary, MAX_TEXT));
                    // It repeats the reply when the log already has that.
                    summary.filter(|_| {
                        !matches!(
                            entries.last(),
                            Some(Entry::Said {
                                role: "assistant",
                                ..
                            })
                        )
                    })
                };
                match said.map(str::trim).filter(|said| !said.is_empty()) {
                    Some(said) => {
                        push(
                            entries,
                            Entry::Said {
                                role: "assistant",
                                text: capped(said, MAX_TEXT),
                            },
                        ) || changed
                    }
                    None => changed,
                }
            }
            // `start` repeats the kickoff.
            _ => false,
        }
    }

    fn assistant(&mut self, record: &Value) -> bool {
        let message = &record["message"];
        if !message.is_object() {
            return false;
        }
        if let Some(model) = message["model"].as_str().filter(|m| *m != "<synthetic>") {
            self.model = Some(model.into());
        }
        let id = message["id"].as_str();
        let usage = RequestUsage::from_value(&message["usage"]);
        if let (Some(id), Some(usage)) = (id, usage) {
            merge_request(&mut self.requests, id, usage);
            self.last_request = Some(id.to_owned());
        }
        let Some(entries) = &mut self.entries else {
            return id.is_some() && usage.is_some();
        };
        for block in message["content"].as_array().into_iter().flatten() {
            match block["type"].as_str() {
                Some("thinking") => {
                    if let Some(text) = trimmed(&block["thinking"]) {
                        push(
                            entries,
                            Entry::Said {
                                role: "reasoning",
                                text: capped(text, MAX_TEXT),
                            },
                        );
                    }
                }
                Some("text") => {
                    if let Some(text) = trimmed(&block["text"]) {
                        push(
                            entries,
                            Entry::Said {
                                role: "assistant",
                                text: capped(text, MAX_TEXT),
                            },
                        );
                    }
                }
                Some("tool_use") => {
                    let Some(id) = block["id"].as_str() else {
                        continue;
                    };
                    if self.tools.contains_key(id) {
                        continue;
                    }
                    let mut call = ToolCall::new(id, block["name"].as_str().unwrap_or("Tool"));
                    call.input = block["input"].to_string();
                    if push(entries, Entry::Tool(Box::new(call))) {
                        self.tools.insert(id.to_owned(), entries.len() - 1);
                    }
                }
                _ => {}
            }
        }
        true
    }

    fn user(&mut self, record: &Value) -> bool {
        let Some(entries) = &mut self.entries else {
            return false;
        };
        let content = &record["message"]["content"];
        let mut changed = false;
        let said = content.as_str().map(str::to_owned).unwrap_or_else(|| {
            content
                .as_array()
                .into_iter()
                .flatten()
                .filter(|part| part["type"] == "text")
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        });
        if !said.trim().is_empty() {
            // The first thing a run is told is the brief its parent wrote.
            changed |= push(
                entries,
                Entry::Said {
                    role: "user",
                    text: capped(said.trim(), MAX_TEXT),
                },
            );
        }
        for part in content.as_array().into_iter().flatten() {
            if part["type"] != "tool_result" {
                continue;
            }
            let Some(index) = part["tool_use_id"]
                .as_str()
                .and_then(|id| self.tools.get(id))
            else {
                continue;
            };
            let Some(Entry::Tool(call)) = entries.get_mut(*index) else {
                continue;
            };
            call.state = if part["is_error"] == true {
                ToolState::Failed
            } else {
                ToolState::Completed
            };
            call.output = capped(result_text(&part["content"]).trim(), MAX_TOOL_OUTPUT);
            changed = true;
        }
        changed
    }

    /// The conversation as transcript rows, for a transcript view to show.
    pub fn rows(&self) -> Vec<Row> {
        let mut transcript = Transcript::default();
        for entry in self.entries.iter().flatten() {
            match entry {
                Entry::Said { role, text } => {
                    transcript.begin(role);
                    transcript.append(text);
                }
                Entry::Tool(call) => {
                    transcript.begin("tool");
                    transcript.append(&serde_json::to_string(call).unwrap_or_default());
                }
            }
        }
        transcript.rows
    }

    /// What the run thought and called, as steps of its trail.
    pub fn steps(&self) -> Vec<AgentStep> {
        self.entries
            .iter()
            .flatten()
            .enumerate()
            .filter_map(|(at, entry)| match entry {
                Entry::Said {
                    role: "reasoning",
                    text,
                } => Some(AgentStep {
                    id: format!("live-thought-{at}"),
                    kind: "thinking".into(),
                    text: text.clone(),
                    ..AgentStep::default()
                }),
                Entry::Tool(call) => Some(AgentStep::from_tool_call(call)),
                Entry::Said { .. } => None,
            })
            .collect()
    }

    /// What the run has to say for itself: a message the child sent back via
    /// `send_message`, the summary its log closed with, or the latest thing it
    /// said while it is still going. A long reply is logged in pieces, so its
    /// last piece alone is seldom its point.
    pub fn reply(&self) -> Option<&str> {
        self.agy_sent_message
            .as_deref()
            .or(self.summary.as_deref())
            .or_else(|| {
                self.entries
                    .iter()
                    .flatten()
                    .rev()
                    .find_map(|entry| match entry {
                        Entry::Said {
                            role: "assistant",
                            text,
                        } if !text.trim().is_empty() => Some(text.as_str()),
                        _ => None,
                    })
            })
    }
}

/// The role and text of a live log line, or nothing for its header lines.
fn live_log_parts(line: &str) -> Option<(&str, &str)> {
    let line = line.trim_end();
    let bytes = line.as_bytes();
    let clocked = bytes.len() > 9
        && bytes[8] == b' '
        && bytes[..8].iter().enumerate().all(|(at, byte)| {
            if at == 2 || at == 5 {
                *byte == b':'
            } else {
                byte.is_ascii_digit()
            }
        });
    if !clocked {
        return None;
    }
    let (role, text) = line[9..].split_once('|')?;
    let text = text.trim();
    (!text.is_empty()).then_some((role.trim(), text))
}

/// A call as the live log names it, `tool(preview)`, as the tool row it is.
/// The preview is Hermes's own short form of the arguments, not the arguments.
fn live_log_call(id: &str, name: &str, preview: &str) -> ToolCall {
    let preview = preview.trim();
    let (native, input) = match name {
        "terminal" | "process" => ("Bash", serde_json::json!({ "command": preview })),
        "read_file" => {
            // `PROGRESS.md L1557-1856`: the lines read follow the path.
            let path = preview
                .rsplit_once(" L")
                .filter(|(_, lines)| {
                    !lines.is_empty() && lines.bytes().all(|b| b.is_ascii_digit() || b == b'-')
                })
                .map_or(preview, |(path, _)| path);
            ("Read", serde_json::json!({ "file_path": path }))
        }
        "write_file" => ("Write", serde_json::json!({ "file_path": preview })),
        "patch" => ("Edit", serde_json::json!({ "file_path": preview })),
        "search_files" => ("Grep", serde_json::json!({ "pattern": preview })),
        "web_search" => ("WebSearch", serde_json::json!({ "query": preview })),
        "web_extract" | "browser_navigate" => ("WebFetch", serde_json::json!({ "url": preview })),
        _ => (name, Value::Null),
    };
    let mut call = ToolCall::new(id, if native.is_empty() { "Tool" } else { native });
    if !input.is_null() {
        call.input = input.to_string();
    }
    call.display = Some(serde_json::json!({
        "title": if preview.is_empty() {
            name.to_owned()
        } else {
            format!("{name}: {preview}")
        },
    }));
    call
}

fn push(entries: &mut Vec<Entry>, entry: Entry) -> bool {
    if entries.len() >= MAX_ENTRIES {
        return false;
    }
    entries.push(entry);
    true
}

fn trimmed(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn capped(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let mut at = limit;
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    format!("{}…", &text[..at])
}

fn result_text(content: &Value) -> String {
    content.as_str().map(str::to_owned).unwrap_or_else(|| {
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    })
}

/// Extract the inner message content from an Antigravity `<SYSTEM_MESSAGE>` block.
fn extract_agy_system_message(raw: &str) -> &str {
    let inner = if let Some(end) = raw.rfind("</SYSTEM_MESSAGE>") {
        let before = &raw[..end];
        if let Some(start) = before.rfind("<SYSTEM_MESSAGE>") {
            before[start + "<SYSTEM_MESSAGE>".len()..].trim()
        } else {
            raw.trim()
        }
    } else {
        raw.trim()
    };
    inner
        .split_once(" content=")
        .map(|(_, body)| body.trim())
        .filter(|body| !body.is_empty())
        .unwrap_or(inner)
}

/// Extract the human prompt from an Antigravity `USER_INPUT` step, dropping
/// wrapper tags like `<ADDITIONAL_METADATA>` and `<USER_REQUEST>`.
fn extract_agy_user_text(raw: &str) -> String {
    if let (Some(start), Some(end)) = (raw.find("<USER_REQUEST>"), raw.rfind("</USER_REQUEST>")) {
        let after = start + "<USER_REQUEST>".len();
        if after <= end {
            return raw[after..end].trim().to_owned();
        }
    }
    let mut text = raw.to_owned();
    for tag in [
        "ADDITIONAL_METADATA",
        "USER_SETTINGS_CHANGE",
        "monocode_agents",
    ] {
        let open = format!("<{tag}>");
        let close = format!("</{tag}>");
        while let Some(start) = text.find(&open) {
            if let Some(rel_end) = text[start..].find(&close) {
                text.replace_range(start..start + rel_end + close.len(), "");
            } else {
                break;
            }
        }
    }
    text.trim().to_owned()
}

/// Antigravity encodes each tool-call argument value as a JSON string inside
/// `args` (e.g. `{"Path": "\"/a/b\""}`). Unwrap each value when it parses as JSON.
fn unwrap_agy_args(args: &Value) -> Value {
    let Some(obj) = args.as_object() else {
        return args.clone();
    };
    let mut out = serde_json::Map::with_capacity(obj.len());
    for (key, value) in obj {
        let decoded = value
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or_else(|| value.clone());
        out.insert(key.clone(), decoded);
    }
    Value::Object(out)
}

/// Build a MonoCode `ToolCall` from an Antigravity `PLANNER_RESPONSE.tool_calls`
/// entry, normalizing native tool names and argument keys for tool presentation.
fn agy_tool_call(id: &str, raw_name: &str, args: &Value) -> ToolCall {
    let mut normalized = args.as_object().cloned().unwrap_or_default();
    let copy_first = |map: &mut serde_json::Map<String, Value>, from: &[&str], to: &str| {
        if map.contains_key(to) {
            return;
        }
        if let Some(val) = from.iter().find_map(|key| map.get(*key)).cloned() {
            map.insert(to.to_owned(), val);
        }
    };
    let name = match raw_name {
        "read_file" | "view_file" => {
            copy_first(&mut normalized, &["Path", "AbsolutePath", "TargetFile"], "file_path");
            copy_first(&mut normalized, &["StartLine"], "startLine");
            "Read"
        }
        "write_file" | "write_to_file" => {
            copy_first(&mut normalized, &["Path", "TargetFile", "AbsolutePath"], "file_path");
            "Write"
        }
        "edit_file" | "replace_file_content" | "multi_replace_file_content" => {
            copy_first(&mut normalized, &["Path", "TargetFile", "AbsolutePath"], "file_path");
            "Edit"
        }
        "run_command" => {
            copy_first(&mut normalized, &["CommandLine"], "command");
            copy_first(&mut normalized, &["Cwd"], "cwd");
            "Bash"
        }
        "grep_search" => {
            copy_first(&mut normalized, &["Query", "Pattern"], "pattern");
            copy_first(&mut normalized, &["SearchPath"], "path");
            "Grep"
        }
        "find_by_name" | "list_dir" => {
            copy_first(&mut normalized, &["Pattern"], "pattern");
            copy_first(
                &mut normalized,
                &["SearchDirectory", "DirectoryPath", "Path"],
                "path",
            );
            "Glob"
        }
        "search_web" => {
            copy_first(&mut normalized, &["Query"], "query");
            "WebSearch"
        }
        "read_url_content" => {
            copy_first(&mut normalized, &["Url"], "url");
            "WebFetch"
        }
        "invoke_subagent" | "browser_subagent" => "Agent",
        _ => raw_name,
    };
    let mut call = ToolCall::new(id, if name.is_empty() { "Tool" } else { name });
    if !normalized.is_empty() {
        call.input = Value::Object(normalized).to_string();
    }
    call.state = ToolState::Running;
    call
}

/// Strip Antigravity's `Created At:` / `Completed At:` header lines from tool output.
fn strip_agy_step_headers(content: &str) -> &str {
    let mut rest = content.trim_start_matches(['\r', '\n']);
    loop {
        if let Some(after) = rest
            .strip_prefix("Created At:")
            .or_else(|| rest.strip_prefix("Completed At:"))
        {
            rest = after
                .find('\n')
                .map_or("", |nl| &after[nl + 1..]);
        } else {
            break;
        }
    }
    rest.trim()
}

fn pi_model_name(provider: &Value, model: &Value) -> Option<String> {
    let model = trimmed(model)?;
    if model.contains('/') {
        return Some(model.to_owned());
    }
    match trimmed(provider) {
        Some(provider) => Some(format!("{provider}/{model}")),
        None => Some(model.to_owned()),
    }
}

pub(crate) fn normalize_pi_tool_name(name: &str) -> &str {
    match name.trim() {
        "read" | "Read" => "Read",
        "write" | "Write" => "Write",
        "edit" | "Edit" | "patch" => "Edit",
        "bash" | "Bash" | "shell" | "execute" => "Bash",
        "grep" | "Grep" => "Grep",
        "find" | "ls" | "glob" | "Glob" => "Glob",
        "web_search" | "webSearch" => "WebSearch",
        "web_fetch" | "webFetch" | "fetch" => "WebFetch",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(value: Value) -> String {
        format!("{value}\n")
    }

    #[test]
    fn requests_keep_their_largest_usage_and_the_window_follows_the_last() {
        let mut transcript = SubagentTranscript::usage_only("/nowhere");
        let request = |id: &str, output: u64| {
            line(
                json!({"type":"assistant","message":{"id":id,"model":"claude-haiku-5-5",
                "usage":{"input_tokens":10,"cache_read_input_tokens":100,
                         "cache_creation_input_tokens":20,"output_tokens":output},
                "content":[]}}),
            )
        };
        let text = request("a", 5) + &request("a", 188) + &request("b", 7);
        assert!(transcript.feed(text.as_bytes()));
        let usage = transcript.usage().unwrap();
        assert_eq!(usage.uncached, 60);
        assert_eq!(usage.cache_read, 200);
        assert_eq!(usage.cache_write, 40);
        assert_eq!(usage.output, 195);
        assert_eq!(usage.context_used, Some(137));
        assert_eq!(transcript.model(), Some("claude-haiku-5-5"));
    }

    #[test]
    fn the_conversation_reads_as_rows_with_tools_settled_by_their_results() {
        let mut transcript = SubagentTranscript::conversation("/nowhere");
        let text = line(json!({"type":"user","message":{"content":"Review the diff"}}))
            + &line(json!({"type":"user","isMeta":true,"message":{"content":"hidden"}}))
            + &line(json!({"type":"assistant","message":{"id":"m","content":[
                {"type":"thinking","thinking":"Plan"},
                {"type":"text","text":"Looking"},
                {"type":"tool_use","id":"t","name":"Read","input":{"file_path":"a.rs"}}]}}))
            + &line(json!({"type":"user","message":{"content":[
                {"type":"tool_result","tool_use_id":"t","content":[{"type":"text","text":"body"}]}]}}));
        transcript.feed(text.as_bytes());
        let rows = transcript.rows();
        let roles: Vec<_> = rows.iter().map(|row| row.role.as_str()).collect();
        assert_eq!(roles, ["user", "reasoning", "assistant", "tool"]);
        assert_eq!(rows[0].text, "Review the diff");
        let call: ToolCall = serde_json::from_str(&rows[3].text).unwrap();
        assert_eq!(call.state, ToolState::Completed);
        assert_eq!(call.output, "body");
    }

    #[test]
    fn reading_takes_whole_lines_and_starts_over_when_the_file_is_replaced() {
        let dir = std::env::temp_dir().join(format!(
            "subagent-transcript-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("agent.jsonl");
        let request = |id: &str| {
            line(json!({"type":"assistant","message":{"id":id,
                "usage":{"input_tokens":1,"output_tokens":1},"content":[]}}))
        };
        let first = request("a");
        std::fs::write(&path, format!("{first}{{\"type\":\"assis")).unwrap();
        let mut transcript = SubagentTranscript::usage_only(&path);
        assert!(transcript.read().unwrap());
        assert_eq!(transcript.usage().unwrap().output, 1);
        assert!(!transcript.read().unwrap(), "the partial line waits");

        std::fs::write(&path, first.clone() + &request("b")).unwrap();
        assert!(transcript.read().unwrap());
        assert_eq!(transcript.usage().unwrap().output, 2);

        std::fs::write(&path, "\n").unwrap();
        transcript.read().unwrap();
        assert!(transcript.usage().is_none(), "a replaced file starts over");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The lines are the ones Hermes 0.23's tools/delegation_live_log.py writes.
    #[test]
    fn a_hermes_live_log_reads_as_the_runs_conversation() {
        let mut transcript = SubagentTranscript::conversation("/nowhere/task-0.log");
        let log = "\
=== Hermes subagent live transcript ===
delegation: deleg_e2310619   task: 0
goal: Audit the provider
started: 2026-11-10 01:26:07
(append-only; streams while the subagent runs — tail -f me)
========================================
01:26:07 user     | kickoff: Audit the provider | context: Only read.
01:26:07 start    | Audit the provider
01:26:12 think    | Reading the adapter first
01:26:13 tool     | -> read_file(PLAN.md)
01:26:13 tool     | -> read_file(PROGRESS.md L1557-1856)
01:26:13 tool     | -> terminal(git log --oneline -30 + 3 commands)
01:26:14 result   | terminal ok 0.3s: {\"output\": \"e9f7fe1 Record Step 9\"}
01:26:14 result   | read_file ok 0.0s: {\"content\": \"1|# Plan\"}
01:26:14 result   | read_file ERROR 0.0s: File not found: PROGRESS.md
01:26:15 tool     | -> skill_view(senior-agentic-engineer)
01:26:20 assistant| The adapter is sound.
01:26:21 assistant| Two tests are missing.
01:26:21 final    | status=completed duration=14.2s summary: The adapter is sound.
01:26:21 final    | end status=completed exit_reason=completed
";
        assert!(transcript.feed(log.as_bytes()));
        assert!(transcript.usage().is_none(), "a live log counts no tokens");
        assert!(transcript.model().is_none());
        let rows = transcript.rows();
        let roles: Vec<_> = rows.iter().map(|row| row.role.as_str()).collect();
        assert_eq!(
            roles,
            [
                "user",
                "reasoning",
                "tool",
                "tool",
                "tool",
                "tool",
                "assistant"
            ]
        );
        assert_eq!(rows[0].text, "Audit the provider | context: Only read.");
        let calls: Vec<ToolCall> = rows
            .iter()
            .filter(|row| row.role == "tool")
            .map(|row| serde_json::from_str(&row.text).unwrap())
            .collect();
        // Calls made together are matched to their own results, in any order.
        assert_eq!(
            (calls[0].name.as_str(), &calls[0].state),
            ("Read", &ToolState::Completed)
        );
        assert_eq!(calls[0].output, "{\"content\": \"1|# Plan\"}");
        assert_eq!(calls[1].state, ToolState::Failed);
        assert_eq!(calls[1].output, "File not found: PROGRESS.md");
        assert!(
            calls[1].input.contains("\"PROGRESS.md\""),
            "{}",
            calls[1].input
        );
        assert_eq!(calls[2].name, "Bash");
        assert_eq!(calls[2].state, ToolState::Completed);
        assert!(calls[2].input.contains("git log --oneline -30"));
        // A call with no result by the end was never answered.
        assert_eq!(calls[3].name, "skill_view");
        assert_eq!(calls[3].state, ToolState::Cancelled);
        // The reply's pieces are one message, and the summary does not repeat
        // it as another: it is what the run has to say for itself.
        assert_eq!(
            rows.last().unwrap().text,
            "The adapter is sound.\n\nTwo tests are missing."
        );
        assert_eq!(transcript.reply(), Some("The adapter is sound."));
        let steps = transcript.steps();
        assert_eq!(steps.len(), 5);
        assert_eq!(steps[0].kind, "thinking");
        assert_eq!(steps[0].text, "Reading the adapter first");
        assert_eq!(steps[3].state, Some(ToolState::Completed));
        assert_eq!(steps[3].to_tool_call().name, "Bash");
    }

    #[test]
    fn a_live_log_that_ends_in_an_error_says_so() {
        let mut transcript = SubagentTranscript::conversation("/nowhere/task-1.log");
        let log = "\
02:00:00 user     | kickoff: Fix it
02:00:05 final    | status=failed duration=5.0s
02:00:05 final    | end status=failed exit_reason=error error: provider refused the request
";
        assert!(transcript.feed(log.as_bytes()));
        assert_eq!(transcript.reply(), Some("provider refused the request"));
        // Lines that are not log lines are left alone.
        assert!(!transcript.feed(b"not a log line\n12:00 | nor this\n"));
    }

    /// The events are the shapes a DSH child commits to its v4 session log.
    #[test]
    fn a_dsh_child_log_reads_as_the_runs_conversation_and_tokens() {
        let dir = std::env::temp_dir().join(format!(
            "dsh-child-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.v4.jsonl.zstd");
        let working = line(json!({"type":"session","id":"c","parentSession":"lead","origin":"subagent"}))
            + &line(json!({"type":"subagent/descriptor","data":{"label":"Audit it","agentModel":"deepseek-v4.1-flash"}}))
            + &line(json!({"type":"turn/start","data":{"turn":1}}))
            + &line(json!({"type":"assistant/message","seq":14,"data":{"usage":{"inputTokens":100,"cacheReadTokens":900,"outputTokens":50,"totalTokens":1050},"message":{"role":"assistant","content":[
                {"type":"reasoning","text":"Reading first"},
                {"type":"text","text":"Here is a partial note"}]}}}))
            + &line(json!({"type":"tool/call","data":{"callId":"t1","name":"read","arguments":"{\"path\":\"a.rs\"}"}}));
        let compress = |text: &str| zstd::stream::encode_all(text.as_bytes(), 0).unwrap();
        std::fs::write(&path, compress(&working)).unwrap();

        let mut transcript = SubagentTranscript::dsh(&path);
        assert!(transcript.read().unwrap(), "the log is read");
        assert!(!transcript.read().unwrap(), "an unchanged log is not re-read");
        assert_eq!(transcript.model(), Some("deepseek-v4.1-flash"));
        assert_eq!(transcript.dsh_outcome(), None, "it is still working");
        let steps = transcript.steps();
        assert_eq!(steps.len(), 2, "one thought and one running call");
        assert_eq!(steps[0].kind, "thinking");
        assert_eq!(steps[0].text, "Reading first");
        assert_eq!(steps[1].state, Some(ToolState::Running));
        let usage = transcript.usage().unwrap();
        assert_eq!(usage.output, 50);
        assert_eq!(usage.cache_read, 900);
        // input + cacheRead + output is the DSH totalTokens, the context size.
        assert_eq!(usage.context_used, Some(1050));

        // The child finishes: its call returns, it answers, its turn ends.
        let finished = working
            + &line(json!({"type":"tool/result","data":{"message":{"toolCallId":"t1","isError":false,"content":[{"type":"text","text":"file body"}]}}}))
            + &line(json!({"type":"assistant/message","seq":20,"data":{"usage":{"inputTokens":200,"cacheReadTokens":1000,"outputTokens":80,"totalTokens":1280},"message":{"role":"assistant","content":[
                {"type":"text","text":"The audit is done."}]}}}))
            + &line(json!({"type":"turn/end","data":{"turn":1,"reason":{"kind":"completed"}}}));
        std::fs::write(&path, compress(&finished)).unwrap();
        assert!(transcript.read().unwrap(), "the grown log is read again");
        assert_eq!(transcript.dsh_outcome(), Some(ToolState::Completed));
        let steps = transcript.steps();
        assert_eq!(steps[1].state, Some(ToolState::Completed), "the call settled");
        assert_eq!(transcript.reply(), Some("The audit is done."));
        assert_eq!(transcript.usage().unwrap().context_used, Some(1280));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A failed turn is the run's outcome, not a completion.
    #[test]
    fn a_dsh_child_that_errors_reads_as_failed() {
        let dir = std::env::temp_dir().join(format!(
            "dsh-child-fail-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.v4.jsonl.zstd");
        let log = line(json!({"type":"session","id":"c","parentSession":"lead","origin":"subagent"}))
            + &line(json!({"type":"turn/end","data":{"turn":1,"reason":{"kind":"error","error":{"message":"boom"}}}}));
        std::fs::write(&path, zstd::stream::encode_all(log.as_bytes(), 0).unwrap()).unwrap();
        let mut transcript = SubagentTranscript::dsh(&path);
        transcript.read().unwrap();
        assert_eq!(transcript.dsh_outcome(), Some(ToolState::Failed));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn conversation_auto_detects_dsh_zstd_files() {
        let dir = std::env::temp_dir().join(format!(
            "dsh-auto-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("child.v4.jsonl.zstd");
        let log = line(json!({"type":"assistant/message","seq":1,"data":{"message":{"role":"assistant","content":[{"type":"text","text":"Hi from zstd"}]}}}));
        std::fs::write(&path, zstd::stream::encode_all(log.as_bytes(), 0).unwrap()).unwrap();
        let mut transcript = SubagentTranscript::conversation(&path);
        assert!(transcript.read().unwrap());
        assert_eq!(transcript.reply(), Some("Hi from zstd"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_agy_child_transcript_reads_conversation_tokens_and_outcome() {
        let dir = std::env::temp_dir().join(format!(
            "agy-child-{}-{}",
            std::process::id(),
            crate::time::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("transcript.jsonl");
        let part1 = line(json!({
            "step_index": 0,
            "source": "SYSTEM",
            "type": "SYSTEM_MESSAGE",
            "status": "DONE",
            "content": "The following is a <SYSTEM_MESSAGE> from another agent.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-29T05:10:00Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Read Cargo.toml and report the version.\n</SYSTEM_MESSAGE>"
        })) + &line(json!({
            "step_index": 1,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "model": "gemini-4-hydrogen-tiered-high",
            "input_tokens": 13520,
            "cache_read_tokens": 0,
            "output_tokens": 267,
            "thinking": "I will read Cargo.toml first.",
            "tool_calls": [
                {"name": "read_file", "args": {"Path": "\"/repo/Cargo.toml\"", "StartLine": "1"}},
                {"name": "read_file", "args": {"Path": "\"/repo/missing.toml\""}}
            ]
        })) + &line(json!({
            "step_index": 2,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "content": "Created At: 2026-11-29T05:10:01Z\nCompleted At: 2026-11-29T05:10:01Z\nShowing lines 1-2 of 2\n1: [package]\n2: version = \"0.9.1\""
        })) + &line(json!({
            "step_index": 3,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "ERROR",
            "error": "file does not exist",
            "content": "Created At: 2026-11-29T05:10:01Z\nEncountered error in step execution: file does not exist"
        }));
        std::fs::write(&path, &part1).unwrap();

        let mut transcript = SubagentTranscript::agy(&path);
        assert!(transcript.read().unwrap());
        assert_eq!(transcript.model(), Some("gemini-4-hydrogen-tiered-high"));
        assert_eq!(transcript.agy_outcome(), None, "planner requested tools");
        assert_eq!(transcript.tool_uses(), 2);
        let usage = transcript.usage().unwrap();
        assert_eq!(usage.uncached, 13520);
        assert_eq!(usage.output, 267);
        assert_eq!(usage.context_used, Some(13787));

        // Append send_message and terminal PLANNER_RESPONSE.
        let part2 = part1
            + &line(json!({
                "step_index": 4,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "model": "gemini-4-hydrogen-tiered-high",
                "input_tokens": 2329,
                "cache_read_tokens": 11866,
                "output_tokens": 90,
                "tool_calls": [
                    {"name": "send_message", "args": {"Recipient": "\"parent-1\"", "Message": "\"The version is 0.9.1.\""}}
                ]
            }))
            + &line(json!({
                "step_index": 5,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "DONE",
                "content": "Created At: 2026-11-29T05:10:02Z\nCompleted At: 2026-11-29T05:10:02Z\nMessage sent."
            }))
            + &line(json!({
                "step_index": 6,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "model": "gemini-4-hydrogen-tiered-high",
                "input_tokens": 100,
                "cache_read_tokens": 14195,
                "output_tokens": 20,
                "content": "Sent the version to the caller."
            }));
        std::fs::write(&path, &part2).unwrap();
        assert!(transcript.read().unwrap());
        assert_eq!(transcript.agy_outcome(), Some(ToolState::Completed));
        assert_eq!(transcript.tool_uses(), 3);
        assert_eq!(transcript.agy_sent_message(), Some("The version is 0.9.1."));
        assert_eq!(
            transcript.reply(),
            Some("The version is 0.9.1."),
            "prefer delivered send_message over closing acknowledgement"
        );
        let final_usage = transcript.usage().unwrap();
        assert_eq!(final_usage.uncached, 13520 + 2329 + 100);
        assert_eq!(final_usage.cache_read, 11866 + 14195);
        assert_eq!(final_usage.output, 267 + 90 + 20);
        assert_eq!(final_usage.context_used, Some(100 + 14195 + 20));

        let rows = transcript.rows();
        assert_eq!(rows[0].role, "user");
        assert_eq!(rows[0].text, "Read Cargo.toml and report the version.");
        let calls: Vec<ToolCall> = rows
            .iter()
            .filter(|row| row.role == "tool")
            .map(|row| serde_json::from_str(&row.text).unwrap())
            .collect();
        assert_eq!(calls[0].name, "Read");
        assert_eq!(calls[0].state, ToolState::Completed);
        assert!(calls[0].input.contains("\"file_path\":\"/repo/Cargo.toml\""));
        assert!(calls[0].output.starts_with("Showing lines 1-2 of 2"));
        assert_eq!(calls[1].state, ToolState::Failed);
        assert_eq!(
            calls[1].output,
            "Encountered error in step execution: file does not exist"
        );
        assert_eq!(calls[2].name, "send_message");
        assert_eq!(calls[2].state, ToolState::Completed);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_pi_session_jsonl_reads_conversation_and_tokens() {
        let mut transcript = SubagentTranscript::conversation("/nowhere/pi-subagent.jsonl");
        let text = line(json!({"type":"session","version":3,"id":"s1","cwd":"/repo"}))
            + &line(json!({"type":"model_change","provider":"anthropic","modelId":"claude-sonnet-4-5"}))
            + &line(json!({"type":"message","id":"m1","message":{
                "role":"user",
                "content":[{"type":"text","text":"Inspect src/main.rs"}]
            }}))
            + &line(json!({"type":"message","id":"m2","message":{
                "role":"assistant",
                "provider":"anthropic",
                "model":"claude-sonnet-4-5",
                "usage":{"input":120,"output":45,"cacheRead":800,"cacheWrite":30,"totalTokens":995},
                "content":[
                    {"type":"thinking","thinking":"Checking entry point"},
                    {"type":"toolCall","id":"tc-1","name":"read","arguments":{"path":"src/main.rs"}}
                ]
            }}))
            + &line(json!({"type":"message","id":"m3","message":{
                "role":"toolResult",
                "toolCallId":"tc-1",
                "isError":false,
                "content":[{"type":"text","text":"fn main() {}"}]
            }}))
            + &line(json!({"role":"assistant","model":"claude-sonnet-4-5","usage":{"input":200,"output":60,"cacheRead":900,"cacheWrite":0},"content":[
                {"type":"text","text":"src/main.rs has an empty main."}
            ]}));
        assert!(transcript.feed(text.as_bytes()));
        assert_eq!(transcript.model(), Some("claude-sonnet-4-5"));
        let usage = transcript.usage().unwrap();
        assert_eq!(usage.uncached, 120 + 30 + 200);
        assert_eq!(usage.cache_read, 800 + 900);
        assert_eq!(usage.cache_write, 30);
        assert_eq!(usage.output, 45 + 60);
        assert_eq!(usage.context_used, Some(200 + 900 + 60));
        assert_eq!(transcript.tool_uses(), 1);
        assert_eq!(transcript.reply(), Some("src/main.rs has an empty main."));
        let rows = transcript.rows();
        let roles: Vec<_> = rows.iter().map(|r| r.role.as_str()).collect();
        assert_eq!(roles, ["user", "reasoning", "tool", "assistant"]);
        let call: ToolCall = serde_json::from_str(&rows[2].text).unwrap();
        assert_eq!(call.name, "Read");
        assert_eq!(call.state, ToolState::Completed);
        assert_eq!(call.output, "fn main() {}");
    }
}

