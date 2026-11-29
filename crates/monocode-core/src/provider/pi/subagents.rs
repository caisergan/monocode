//! Pi and OMP subagent tool tracking for the native subagent dock, sheet, and
//! sidebar tree. Supports Pi's official subagent extension (single, parallel,
//! and chain modes with cumulative `details.results` snapshots) as well as
//! OMP's `task` tool (`details.progress`, `details.results`, and async runs).
use super::*;
use crate::tool::subagent_transcript::normalize_pi_tool_name;
use crate::tool::tasks::{AgentRun, AgentStep, AgentUsage, Panel};
use std::collections::HashMap;

const MAX_TOOL_OUTPUT: usize = 4_000;

impl Protocol {
    /// Handle `tool_execution_start`, `tool_execution_update`, and
    /// `tool_execution_end` for Pi/OMP subagent tools. Returns `true` when the
    /// frame was consumed by subagent tracking.
    pub(super) fn pi_subagent_tool(
        &mut self,
        kind: &str,
        frame: &Value,
        events: &mut Vec<Event>,
    ) -> bool {
        let Some(id) = frame["toolCallId"].as_str() else {
            return false;
        };
        let completed = kind == "tool_execution_end";
        let payload = &frame[if completed { "result" } else { "partialResult" }];
        let details = &payload["details"];
        let tool_name = frame["toolName"]
            .as_str()
            .or_else(|| self.tools.get(id).map(|tool| tool.name.as_str()))
            .unwrap_or("Tool")
            .to_owned();

        let existing_input = self
            .tools
            .get(id)
            .and_then(|tool| serde_json::from_str::<Value>(&tool.input).ok())
            .unwrap_or_else(|| json!({}));
        let merged_input = merge_input(&existing_input, frame);

        let already_tracked = self.pi.subagent_batches.contains_key(id)
            || self
                .tools
                .get(id)
                .is_some_and(|tool| matches!(tool.panel, Some(Panel::Agent(_))));
        if !already_tracked && !is_pi_subagent_tool(&tool_name, &merged_input, details) {
            return false;
        }

        // OMP can emit a late update after a terminal tool event.
        if kind == "tool_execution_update"
            && self
                .tools
                .get(id)
                .is_some_and(|tool| tool.state != ToolState::Running)
            && !self.pi.subagent_batches.contains_key(id)
        {
            return true;
        }

        if kind == "tool_execution_start" {
            self.pi_subagent_start(id, &tool_name, &merged_input, events);
            return true;
        }

        self.pi_subagent_snapshot(
            id,
            &tool_name,
            &merged_input,
            frame,
            payload,
            details,
            completed,
            events,
        );
        true
    }

    fn pi_subagent_start(
        &mut self,
        call_id: &str,
        tool_name: &str,
        input: &Value,
        events: &mut Vec<Event>,
    ) {
        let now = crate::time::now_ms();
        let batch_items = input
            .get("tasks")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
            .or_else(|| {
                input
                    .get("chain")
                    .and_then(Value::as_array)
                    .filter(|items| !items.is_empty())
            });

        if let Some(items) = batch_items {
            let parent = self
                .tools
                .entry(call_id.to_owned())
                .or_insert_with(|| ToolCall::new(call_id, tool_name));
            parent.input = serde_json::to_string_pretty(input).unwrap_or_default();
            parent.panel = None;
            parent.state = ToolState::Running;
            parent.display = Some(json!({
                "kind": "other",
                "title": "Delegate subagents",
                "cwd": self.request.cwd,
            }));
            events.push(Event::Tool(parent.clone()));

            let top_agent = str_field(input, "agent");
            let top_model =
                str_field(input, "model").filter(|m| !m.eq_ignore_ascii_case("inherit"));
            let mut child_ids = Vec::with_capacity(items.len());
            for (index, item) in items.iter().enumerate() {
                let row_id = format!("{call_id}:agent:{index}");
                child_ids.push(row_id.clone());
                let agent_type = str_field(item, "agent").or_else(|| top_agent.clone());
                let prompt = str_field(item, "task")
                    .or_else(|| str_field(item, "args"))
                    .or_else(|| str_field(item, "prompt"));
                let name = str_field(item, "description")
                    .or_else(|| str_field(item, "name"))
                    .or_else(|| str_field(item, "id"))
                    .or_else(|| agent_type.clone());
                let brief = str_field(item, "description")
                    .or_else(|| prompt.clone())
                    .or_else(|| agent_type.clone())
                    .unwrap_or_else(|| "Subagent".into());
                let model = str_field(item, "model")
                    .filter(|m| !m.eq_ignore_ascii_case("inherit"))
                    .or_else(|| top_model.clone());
                let title = name.clone().unwrap_or_else(|| brief.clone());

                let mut child = ToolCall::new(&row_id, tool_name);
                child.input = serde_json::to_string_pretty(item).unwrap_or_default();
                child.state = ToolState::Running;
                child.display = Some(json!({
                    "kind": "agent",
                    "title": title,
                    "cwd": self.request.cwd,
                }));
                child.panel = Some(Panel::Agent(Box::new(AgentRun {
                    name,
                    model,
                    agent_type,
                    brief,
                    prompt,
                    started_at: Some(now),
                    ..AgentRun::default()
                })));
                events.push(Event::Tool(child.clone()));
                self.tools.insert(row_id, child);
            }
            self.pi
                .subagent_batches
                .insert(call_id.to_owned(), child_ids);
            return;
        }

        // Single subagent invocation on `call_id`.
        let agent_type = str_field(input, "agent").or_else(|| str_field(input, "subagent_type"));
        let prompt = str_field(input, "task").or_else(|| str_field(input, "prompt"));
        let name = str_field(input, "name")
            .or_else(|| str_field(input, "description"))
            .or_else(|| agent_type.clone());
        let brief = str_field(input, "description")
            .or_else(|| prompt.clone())
            .or_else(|| agent_type.clone())
            .unwrap_or_else(|| "Subagent".into());
        let model = str_field(input, "model").filter(|m| !m.eq_ignore_ascii_case("inherit"));
        let title = name.clone().unwrap_or_else(|| brief.clone());

        let tool = self
            .tools
            .entry(call_id.to_owned())
            .or_insert_with(|| ToolCall::new(call_id, tool_name));
        tool.input = serde_json::to_string_pretty(input).unwrap_or_default();
        tool.state = ToolState::Running;
        tool.display = Some(json!({
            "kind": "agent",
            "title": title,
            "cwd": self.request.cwd,
        }));
        tool.panel = Some(Panel::Agent(Box::new(AgentRun {
            name,
            model,
            agent_type,
            brief,
            prompt,
            started_at: Some(now),
            ..AgentRun::default()
        })));
        events.push(Event::Tool(tool.clone()));
    }

    #[allow(clippy::too_many_arguments)]
    fn pi_subagent_snapshot(
        &mut self,
        call_id: &str,
        tool_name: &str,
        input: &Value,
        frame: &Value,
        payload: &Value,
        details: &Value,
        completed: bool,
        events: &mut Vec<Event>,
    ) {
        let now = crate::time::now_ms();
        let is_error = frame["isError"] == true;
        let is_cancelled = frame["isCancelled"] == true || frame["isCanceled"] == true;
        let payload_text = acp::content_text(&payload["content"]);

        let results = array_objects(&details["results"]);
        let progress = array_objects(&details["progress"]);
        let entries = if !progress.is_empty() {
            &progress
        } else {
            &results
        };

        if entries.is_empty() {
            if !completed {
                return;
            }
            let end_state = if is_cancelled {
                ToolState::Cancelled
            } else if is_error {
                ToolState::Failed
            } else {
                ToolState::Completed
            };
            if let Some(child_ids) = self.pi.subagent_batches.get(call_id).cloned() {
                if let Some(parent) = self.tools.get_mut(call_id) {
                    parent.state = end_state.clone();
                    if !payload_text.is_empty() {
                        parent.output = payload_text.clone();
                        parent.bound_output();
                    }
                    events.push(Event::Tool(parent.clone()));
                }
                for child_id in child_ids {
                    if let Some(child) = self.tools.get_mut(&child_id) {
                        if child.state == ToolState::Running {
                            child.state = end_state.clone();
                            if let Some(run) = child.agent_mut() {
                                run.ended_at.get_or_insert(now);
                            }
                            events.push(Event::Tool(child.clone()));
                        }
                    }
                }
            } else if let Some(tool) = self.tools.get_mut(call_id) {
                tool.state = end_state;
                if !payload_text.is_empty() {
                    tool.output = payload_text.clone();
                    tool.bound_output();
                }
                if let Some(run) = tool.agent_mut() {
                    run.ended_at.get_or_insert(now);
                    if !payload_text.trim().is_empty() {
                        run.response = Some(payload_text.trim().to_owned());
                    }
                }
                events.push(Event::Tool(tool.clone()));
            }
            return;
        }

        let batch = entries.len() > 1
            || input.get("tasks").is_some_and(Value::is_array)
            || input.get("chain").is_some_and(Value::is_array)
            || self.pi.subagent_batches.contains_key(call_id);

        if batch {
            let parent = self
                .tools
                .entry(call_id.to_owned())
                .or_insert_with(|| ToolCall::new(call_id, tool_name));
            if !input.as_object().is_none_or(serde_json::Map::is_empty) {
                parent.input = serde_json::to_string_pretty(input).unwrap_or_default();
            }
            parent.panel = None;
            parent.display = Some(json!({
                "kind": "other",
                "title": "Delegate subagents",
                "cwd": self.request.cwd,
            }));
            if completed {
                parent.state = if is_cancelled {
                    ToolState::Cancelled
                } else if is_error {
                    ToolState::Failed
                } else {
                    ToolState::Completed
                };
                if !payload_text.is_empty() {
                    parent.output = payload_text.clone();
                    parent.bound_output();
                }
            }
            events.push(Event::Tool(parent.clone()));
        }

        let background = details["async"]["state"].as_str() == Some("running");
        let top_agent = str_field(input, "agent");
        let mut seen_rows = std::collections::HashSet::new();

        for (index, entry) in entries.iter().enumerate() {
            let key = entry["index"]
                .as_u64()
                .map(|n| n.to_string())
                .or_else(|| entry["index"].as_str().map(str::to_owned))
                .unwrap_or_else(|| index.to_string());
            let row_id = if batch {
                format!("{call_id}:agent:{key}")
            } else {
                call_id.to_owned()
            };
            seen_rows.insert(row_id.clone());
            if batch {
                let batch_list = self
                    .pi
                    .subagent_batches
                    .entry(call_id.to_owned())
                    .or_default();
                if !batch_list.contains(&row_id) {
                    batch_list.push(row_id.clone());
                }
            }

            let final_entry: &Value = if !progress.is_empty() {
                results
                    .iter()
                    .find(|item| {
                        (!entry["id"].is_null() && item["id"] == entry["id"])
                            || (!entry["index"].is_null() && item["index"] == entry["index"])
                    })
                    .unwrap_or(entry)
            } else {
                entry
            };

            let state = entry_state(
                entry,
                final_entry,
                completed,
                background,
                is_error,
                is_cancelled,
            );
            let messages = array_objects(&final_entry["messages"]);

            let agent_type = str_field(entry, "agent")
                .or_else(|| str_field(final_entry, "agent"))
                .or_else(|| top_agent.clone());
            let prompt = str_field(entry, "task")
                .or_else(|| str_field(final_entry, "task"))
                .or_else(|| str_field(entry, "prompt"))
                .or_else(|| str_field(entry, "args"));
            let entry_name = str_field(entry, "description")
                .or_else(|| str_field(entry, "name"))
                .or_else(|| str_field(entry, "id"))
                .or_else(|| agent_type.clone());
            let entry_brief = str_field(entry, "description")
                .or_else(|| prompt.clone())
                .or_else(|| agent_type.clone());
            let model = str_field(entry, "model")
                .or_else(|| str_field(final_entry, "model"))
                .or_else(|| last_assistant_model(&messages))
                .filter(|m| !m.eq_ignore_ascii_case("inherit"));

            let last_text = last_assistant_text(&messages);
            let report = str_field(final_entry, "output")
                .or_else(|| str_field(final_entry, "errorMessage"))
                .or_else(|| str_field(final_entry, "error"))
                .or_else(|| last_text.clone())
                .or_else(|| {
                    (state == ToolState::Failed).then(|| {
                        str_field(final_entry, "stderr")
                            .unwrap_or_else(|| "Subagent failed.".into())
                    })
                })
                .or_else(|| {
                    (completed && !batch)
                        .then(|| payload_text.trim().to_owned())
                        .filter(|s| !s.is_empty())
                });

            let transcript_file =
                transcript_path_from(final_entry).or_else(|| transcript_path_from(entry));

            let usage = compute_usage(
                entry,
                final_entry,
                &messages,
                model.as_deref(),
                self.pi.active_model.as_deref(),
                self.pi.window,
                &self.pi.model_windows,
            );

            // When finished and the final assistant text-only block equals the
            // report shown at the bottom of Activity, omit that trailing step so
            // Activity doesn't show it twice; `context_rows` re-appends `response`.
            let omit_final_step_msg = (state != ToolState::Running)
                .then(|| {
                    let report_trimmed = report.as_deref()?.trim();
                    let (last_idx, msg) = messages
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, m)| m["role"].as_str() == Some("assistant"))?;
                    let has_tools_after = messages[last_idx + 1..]
                        .iter()
                        .any(|m| m["role"].as_str() == Some("toolResult"));
                    let has_tool_call =
                        msg["content"].as_array().into_iter().flatten().any(|part| {
                            matches!(part["type"].as_str(), Some("toolCall" | "tool_use"))
                        });
                    let msg_text = assistant_text(msg)?;
                    (!has_tools_after && !has_tool_call && msg_text.trim() == report_trimmed)
                        .then_some(last_idx)
                })
                .flatten();

            let steps = build_steps(&row_id, entry, &messages, &state, omit_final_step_msg);
            let inline_context = transcript_file.is_none() && !messages.is_empty();

            let tool = self
                .tools
                .entry(row_id.clone())
                .or_insert_with(|| ToolCall::new(&row_id, tool_name));
            if tool.panel.is_none() {
                tool.panel = Some(Panel::Agent(Box::default()));
            }
            tool.state = state.clone();
            if let Some(run) = tool.agent_mut() {
                run.started_at.get_or_insert(now);
                if state != ToolState::Running {
                    run.ended_at.get_or_insert(now);
                }
                if let Some(name) = entry_name {
                    if run.name.is_none() {
                        run.name = Some(name);
                    }
                }
                if let Some(agent_type) = agent_type {
                    run.agent_type = Some(agent_type);
                }
                if let Some(brief) = entry_brief {
                    if run.brief.is_empty() {
                        run.brief = brief;
                    }
                }
                if let Some(prompt) = prompt {
                    run.prompt = Some(prompt);
                }
                if let Some(model) = model {
                    run.model = Some(model);
                }
                if let Some(id) = str_field(entry, "id").or_else(|| str_field(final_entry, "id")) {
                    if !run.ids.contains(&id) {
                        run.ids.push(id.clone());
                    }
                    run.task_id.get_or_insert(id);
                }
                if let Some(usage) = usage {
                    run.usage = Some(usage);
                }
                if let Some(path) = &transcript_file {
                    run.transcript_path = Some(path.clone());
                    run.inline_context = false;
                } else if inline_context {
                    run.inline_context = true;
                }
                for step in steps {
                    run.upsert(step);
                }
                if let Some(report) = &report {
                    run.response = Some(report.clone());
                }
            }
            let display_title = tool
                .agent_mut()
                .map(|run| run.title().to_owned())
                .unwrap_or_else(|| tool.name.clone());
            tool.display = Some(json!({
                "kind": "agent",
                "title": display_title,
                "cwd": self.request.cwd,
            }));
            if state != ToolState::Running {
                if let Some(report) = report {
                    tool.output = report;
                    tool.bound_output();
                }
            }
            let snapshot = tool.clone();
            events.push(Event::Tool(snapshot));
            if let Some(path) = transcript_file {
                self.watch_transcript(&row_id, &path);
                if state != ToolState::Running {
                    self.finish_agent_run(&row_id, events);
                }
            }
        }

        // If a chain ended early (e.g. step 0 failed before step 1 started),
        // settle any unreached child rows so none stay stranded as Running.
        if completed && !background && batch {
            if let Some(child_ids) = self.pi.subagent_batches.get(call_id).cloned() {
                for child_id in child_ids {
                    if seen_rows.contains(&child_id) {
                        continue;
                    }
                    if let Some(child) = self.tools.get_mut(&child_id) {
                        if child.state == ToolState::Running {
                            child.state = ToolState::Cancelled;
                            if let Some(run) = child.agent_mut() {
                                run.ended_at.get_or_insert(now);
                            }
                            events.push(Event::Tool(child.clone()));
                        }
                    }
                }
            }
        }
    }
}

fn is_pi_subagent_tool(tool_name: &str, input: &Value, details: &Value) -> bool {
    let lower = tool_name.trim().to_lowercase();
    if lower == "subagent" {
        return true;
    }
    if matches!(lower.as_str(), "task" | "agent")
        && (input.get("agent").is_some()
            || input.get("tasks").is_some_and(Value::is_array)
            || input.get("chain").is_some_and(Value::is_array)
            || input.get("task").is_some()
            || input.get("prompt").is_some()
            || input.get("description").is_some())
    {
        return true;
    }
    has_subagent_records(&details["results"]) || has_subagent_records(&details["progress"])
}

fn has_subagent_records(value: &Value) -> bool {
    value.as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item.get("agent").and_then(Value::as_str).is_some()
                && (item.get("task").is_some()
                    || item.get("messages").is_some()
                    || item.get("toolCount").is_some()
                    || item.get("status").is_some()
                    || item.get("exitCode").is_some())
        })
    })
}

fn merge_input(existing: &Value, frame: &Value) -> Value {
    let mut base = existing.as_object().cloned().unwrap_or_default();
    if let Some(raw) = frame.get("args").or_else(|| frame.get("arguments")) {
        let parsed = raw
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or_else(|| raw.clone());
        if let Some(obj) = parsed.as_object() {
            base.extend(obj.clone());
        }
    }
    Value::Object(base)
}

fn array_objects(value: &Value) -> Vec<&Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item.is_object())
        .collect()
}

fn str_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn transcript_path_from(value: &Value) -> Option<String> {
    for key in [
        "sessionFile",
        "transcriptPath",
        "transcript_path",
        "outputFile",
        "output_file",
    ] {
        if let Some(path) = str_field(value, key) {
            return Some(path);
        }
    }
    None
}

fn entry_state(
    entry: &Value,
    final_entry: &Value,
    completed: bool,
    background: bool,
    is_error: bool,
    is_cancelled: bool,
) -> ToolState {
    let entry_status = entry["status"].as_str().map(str::to_lowercase);
    let stop_reason = final_entry["stopReason"].as_str().map(str::to_lowercase);
    let exit_code = final_entry["exitCode"].as_i64();

    if matches!(
        entry_status.as_deref(),
        Some("aborted" | "cancelled" | "canceled")
    ) || final_entry["aborted"] == true
        || stop_reason.as_deref() == Some("aborted")
        || (completed
            && is_cancelled
            && entry_status.as_deref() != Some("completed")
            && exit_code != Some(0))
    {
        return ToolState::Cancelled;
    }
    if matches!(entry_status.as_deref(), Some("failed" | "error"))
        || stop_reason.as_deref() == Some("error")
        || exit_code.is_some_and(|code| code > 0)
        || (completed && is_error && exit_code.is_none() && entry_status.is_none())
    {
        return ToolState::Failed;
    }
    if exit_code == Some(-1) && !completed {
        return ToolState::Running;
    }
    if entry_status.as_deref() == Some("completed")
        || (completed && !background)
        || (exit_code == Some(0)
            && matches!(
                stop_reason.as_deref(),
                Some("stop" | "end" | "end_turn" | "length")
            ))
    {
        return ToolState::Completed;
    }
    ToolState::Running
}

fn last_assistant_model(messages: &[&Value]) -> Option<String> {
    messages.iter().rev().find_map(|msg| {
        if msg["role"].as_str() != Some("assistant") {
            return None;
        }
        let model = str_field(msg, "model")?;
        if model.contains('/') {
            return Some(model);
        }
        match str_field(msg, "provider") {
            Some(provider) => Some(format!("{provider}/{model}")),
            None => Some(model),
        }
    })
}

fn assistant_text(msg: &Value) -> Option<String> {
    let joined = msg["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"].as_str() == Some("text"))
        .filter_map(|part| part["text"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    (!joined.is_empty()).then_some(joined)
}

fn last_assistant_text(messages: &[&Value]) -> Option<String> {
    messages.iter().rev().find_map(|msg| {
        (msg["role"].as_str() == Some("assistant"))
            .then(|| assistant_text(msg))
            .flatten()
    })
}

fn has_readable_text(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

fn build_steps(
    row_id: &str,
    entry: &Value,
    messages: &[&Value],
    run_state: &ToolState,
    omit_final_step_msg: Option<usize>,
) -> Vec<AgentStep> {
    let mut steps = Vec::new();
    if !messages.is_empty() {
        let tool_results: HashMap<&str, &Value> = messages
            .iter()
            .filter(|msg| msg["role"].as_str() == Some("toolResult"))
            .filter_map(|msg| {
                let id = msg["toolCallId"]
                    .as_str()
                    .or_else(|| msg["tool_use_id"].as_str())?;
                Some((id, *msg))
            })
            .collect();

        for (msg_idx, msg) in messages.iter().enumerate() {
            if msg["role"].as_str() != Some("assistant") {
                continue;
            }
            for (part_idx, part) in msg["content"].as_array().into_iter().flatten().enumerate() {
                match part["type"].as_str() {
                    Some("thinking") => {
                        let Some(text) =
                            str_field(part, "thinking").or_else(|| str_field(part, "text"))
                        else {
                            continue;
                        };
                        steps.push(AgentStep {
                            id: format!("{row_id}:msg:{msg_idx}:{part_idx}"),
                            kind: "reasoning".into(),
                            text,
                            ..AgentStep::default()
                        });
                    }
                    Some("text") => {
                        if omit_final_step_msg == Some(msg_idx) {
                            continue;
                        }
                        let Some(text) = str_field(part, "text") else {
                            continue;
                        };
                        if !has_readable_text(&text) {
                            continue;
                        }
                        steps.push(AgentStep {
                            id: format!("{row_id}:msg:{msg_idx}:{part_idx}"),
                            kind: "message".into(),
                            text,
                            ..AgentStep::default()
                        });
                    }
                    Some("toolCall" | "tool_use") => {
                        let tc_id = part["id"].as_str();
                        let step_id = format!(
                            "{row_id}:tool:{}",
                            tc_id
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("{msg_idx}:{part_idx}"))
                        );
                        let raw_name = part["name"].as_str().unwrap_or("Tool");
                        let norm_name = normalize_pi_tool_name(raw_name);
                        let mut child = ToolCall::new(&step_id, norm_name);
                        if let Some(args) = part
                            .get("arguments")
                            .or_else(|| part.get("input"))
                            .filter(|v| !v.is_null())
                        {
                            child.input = args
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| args.to_string());
                        }
                        if let Some(outcome) = tc_id.and_then(|id| tool_results.get(id)) {
                            child.state = if outcome["isError"] == true {
                                ToolState::Failed
                            } else {
                                ToolState::Completed
                            };
                            let mut out = acp::content_text(&outcome["content"]);
                            crate::tool::tasks::bound(&mut out, MAX_TOOL_OUTPUT);
                            child.output = out;
                        } else {
                            child.state = run_state.clone();
                        }
                        steps.push(AgentStep::from_tool_call(&child));
                    }
                    _ => {}
                }
            }
        }
        return steps;
    }

    // OMP progress fallback: newest-first `recentTools` + `currentTool` + `recentOutput`.
    let count = entry["toolCount"].as_u64().unwrap_or(0);
    let current = str_field(entry, "currentTool");
    let recent: Vec<&Value> = array_objects(&entry["recentTools"])
        .into_iter()
        .rev()
        .collect();
    let recent_len = recent.len() as u64;
    let base = count
        .saturating_sub(if current.is_some() { 1 } else { 0 })
        .saturating_sub(recent_len);
    for (idx, item) in recent.iter().enumerate() {
        let Some(raw_name) = str_field(item, "tool") else {
            continue;
        };
        let number = base + idx as u64 + 1;
        let args = str_field(item, "args").unwrap_or_default();
        steps.push(omp_progress_tool_step(
            &format!("{row_id}:tool:{number}"),
            &raw_name,
            &args,
            ToolState::Completed,
        ));
    }
    if let Some(current) = current {
        let args = str_field(entry, "currentToolArgs").unwrap_or_default();
        steps.push(omp_progress_tool_step(
            &format!("{row_id}:tool:{count}"),
            &current,
            &args,
            run_state.clone(),
        ));
    }
    if let Some(lines) = entry["recentOutput"].as_array() {
        let output: String = lines
            .iter()
            .filter_map(Value::as_str)
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        if !output.trim().is_empty() {
            let seq = entry["requests"].as_u64().unwrap_or(count);
            steps.push(AgentStep {
                id: format!("{row_id}:output:{seq}"),
                kind: "message".into(),
                text: output,
                ..AgentStep::default()
            });
        }
    }
    steps
}

fn omp_progress_tool_step(id: &str, raw_name: &str, args: &str, state: ToolState) -> AgentStep {
    let norm = normalize_pi_tool_name(raw_name);
    let mut call = ToolCall::new(id, norm);
    if !args.is_empty() {
        let input = match norm {
            "Read" | "Write" | "Edit" => json!({ "file_path": args }),
            "Bash" => json!({ "command": args }),
            "Grep" | "Glob" => json!({ "pattern": args }),
            "WebSearch" => json!({ "query": args }),
            "WebFetch" => json!({ "url": args }),
            _ => json!({ "args": args }),
        };
        call.input = input.to_string();
    }
    call.state = state;
    AgentStep::from_tool_call(&call)
}

fn compute_usage(
    entry: &Value,
    final_entry: &Value,
    messages: &[&Value],
    model: Option<&str>,
    active_model: Option<&str>,
    active_window: Option<u64>,
    model_windows: &HashMap<String, u64>,
) -> Option<AgentUsage> {
    let usage_obj = final_entry
        .get("usage")
        .filter(|v| v.is_object())
        .or_else(|| entry.get("usage").filter(|v| v.is_object()));

    let mut input = 0u64;
    let mut output = 0u64;
    let mut cache_read = 0u64;
    let mut cache_write = 0u64;
    let mut context_used: Option<u64> = None;

    if let Some(obj) = usage_obj.and_then(Value::as_object) {
        let pick = |key: &str| obj.get(key).and_then(Value::as_u64).unwrap_or(0);
        input = pick("input");
        output = pick("output");
        cache_read = pick("cacheRead");
        cache_write = pick("cacheWrite");
        context_used = obj
            .get("contextTokens")
            .or_else(|| obj.get("totalTokens"))
            .and_then(Value::as_u64)
            .filter(|n| *n > 0);
    }

    if input + output + cache_read + cache_write == 0 && !messages.is_empty() {
        for msg in messages {
            if msg["role"].as_str() != Some("assistant") {
                continue;
            }
            let Some(obj) = msg["usage"].as_object() else {
                continue;
            };
            let pick = |key: &str| obj.get(key).and_then(Value::as_u64).unwrap_or(0);
            let m_in = pick("input");
            let m_out = pick("output");
            let m_read = pick("cacheRead");
            let m_write = pick("cacheWrite");
            input += m_in;
            output += m_out;
            cache_read += m_read;
            cache_write += m_write;
            let total = obj
                .get("totalTokens")
                .and_then(Value::as_u64)
                .filter(|n| *n > 0)
                .unwrap_or(m_in + m_out + m_read + m_write);
            if total > 0 {
                context_used = Some(total);
            }
        }
    } else if context_used.is_none() && !messages.is_empty() {
        context_used = messages.iter().rev().find_map(|msg| {
            if msg["role"].as_str() != Some("assistant") {
                return None;
            }
            let obj = msg["usage"].as_object()?;
            let pick = |key: &str| obj.get(key).and_then(Value::as_u64).unwrap_or(0);
            let total = obj
                .get("totalTokens")
                .and_then(Value::as_u64)
                .filter(|n| *n > 0)
                .unwrap_or_else(|| {
                    pick("input") + pick("output") + pick("cacheRead") + pick("cacheWrite")
                });
            (total > 0).then_some(total)
        });
    }

    let tool_uses = entry["toolCount"]
        .as_u64()
        .or_else(|| final_entry["toolCount"].as_u64())
        .filter(|n| *n > 0)
        .or_else(|| {
            let calls = messages
                .iter()
                .filter(|m| m["role"].as_str() == Some("assistant"))
                .flat_map(|m| m["content"].as_array().into_iter().flatten())
                .filter(|part| matches!(part["type"].as_str(), Some("toolCall" | "tool_use")))
                .count() as u64;
            (calls > 0).then_some(calls)
        });
    let duration_ms = entry["durationMs"]
        .as_u64()
        .or_else(|| final_entry["durationMs"].as_u64())
        .filter(|n| *n > 0);

    let has_tokens = input + output + cache_read + cache_write > 0 || context_used.is_some();
    if !has_tokens && tool_uses.is_none() && duration_ms.is_none() {
        return None;
    }

    let context_window = resolve_context_window(model, active_model, active_window, model_windows);
    Some(AgentUsage {
        uncached: input + cache_write,
        cache_read,
        cache_write,
        output,
        context_used,
        context_window,
        tool_uses,
        duration_ms,
    })
}

fn resolve_context_window(
    model: Option<&str>,
    active_model: Option<&str>,
    active_window: Option<u64>,
    model_windows: &HashMap<String, u64>,
) -> Option<u64> {
    if let Some(model) = model {
        if let Some(&w) = model_windows.get(model) {
            return Some(w);
        }
        if let Some((_, bare)) = model.split_once('/') {
            if let Some(&w) = model_windows.get(bare) {
                return Some(w);
            }
        }
        if active_model.is_some_and(|active| same_model(model, active)) {
            return active_window;
        }
        None
    } else {
        active_window
    }
}

fn same_model(a: &str, b: &str) -> bool {
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    fn bare(s: &str) -> &str {
        s.split_once('/').map_or(s, |(_, id)| id)
    }
    bare(a).eq_ignore_ascii_case(bare(b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pi_protocol(kind: Kind) -> Protocol {
        let mut p = Protocol::new(Request {
            kind,
            binary: "unused".into(),
            cwd: "/repo".into(),
            prompt: "Run agents".into(),
            provider_id: None,
            model: None,
            settings: Default::default(),
        });
        let mut out = Vec::new();
        p.pi_start(&mut out).unwrap();
        p.frame(
            json!({
                "type": "response",
                "id": "native-state",
                "success": true,
                "data": {
                    "sessionId": "pi-sess-1",
                    "model": {
                        "provider": "anthropic",
                        "id": "claude-sonnet-4-5",
                        "contextWindow": 200000
                    }
                }
            }),
            &mut out,
        )
        .unwrap();
        p
    }

    #[test]
    fn pi_single_subagent_streams_steps_tokens_and_inline_context() {
        let mut p = pi_protocol(Kind::Pi);
        let mut out = Vec::new();

        // Start
        let start_events = p
            .frame(
                json!({
                    "type": "tool_execution_start",
                    "toolCallId": "tc-1",
                    "toolName": "subagent",
                    "args": {
                        "agent": "scout",
                        "task": "Inspect src/lib.rs for exports"
                    }
                }),
                &mut out,
            )
            .unwrap();
        assert_eq!(start_events.len(), 1);
        let Some(Panel::Agent(run)) = p.tools["tc-1"].panel() else {
            panic!("expected agent panel on start");
        };
        assert_eq!(p.tools["tc-1"].state, ToolState::Running);
        assert_eq!(run.name.as_deref(), Some("scout"));
        assert_eq!(run.agent_type.as_deref(), Some("scout"));
        assert_eq!(
            run.prompt.as_deref(),
            Some("Inspect src/lib.rs for exports")
        );
        assert!(run.started_at.is_some());

        // Live streaming update while child runs (`exitCode: 0`, `stopReason: "toolUse"`).
        p.frame(
            json!({
                "type": "tool_execution_update",
                "toolCallId": "tc-1",
                "toolName": "subagent",
                "partialResult": {
                    "content": [{"type": "text", "text": "Working..."}],
                    "details": {
                        "mode": "single",
                        "results": [{
                            "agent": "scout",
                            "task": "Inspect src/lib.rs for exports",
                            "exitCode": 0,
                            "stopReason": "toolUse",
                            "model": "claude-sonnet-4-5",
                            "usage": {
                                "input": 1200,
                                "output": 80,
                                "cacheRead": 5000,
                                "cacheWrite": 300,
                                "contextTokens": 6580,
                                "turns": 1
                            },
                            "messages": [
                                {
                                    "role": "assistant",
                                    "model": "claude-sonnet-4-5",
                                    "content": [
                                        {"type": "thinking", "thinking": "Reading lib.rs first."},
                                        {"type": "text", "text": "..."},
                                        {"type": "toolCall", "id": "sub-r1", "name": "read", "arguments": {"path": "src/lib.rs"}}
                                    ]
                                },
                                {
                                    "role": "toolResult",
                                    "toolCallId": "sub-r1",
                                    "isError": false,
                                    "content": [{"type": "text", "text": "pub mod api;"}]
                                }
                            ]
                        }]
                    }
                }
            }),
            &mut out,
        )
        .unwrap();
        assert_eq!(
            p.tools["tc-1"].state,
            ToolState::Running,
            "stopReason=toolUse must keep run Running even when exitCode is 0"
        );
        let Some(Panel::Agent(run)) = p.tools["tc-1"].panel() else {
            panic!();
        };
        assert!(
            run.inline_context,
            "no sessionFile -> inline context enabled"
        );
        assert_eq!(run.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(
            run.steps.len(),
            2,
            "thinking + Read tool call (punctuation-only '...' filtered out)"
        );
        assert_eq!(run.steps[0].kind, "reasoning");
        assert_eq!(run.steps[1].kind, "tool");
        assert_eq!(run.steps[1].to_tool_call().name, "Read");
        assert_eq!(run.steps[1].state, Some(ToolState::Completed));
        let usage = run.usage.expect("usage present");
        assert_eq!(usage.uncached, 1500);
        assert_eq!(usage.cache_read, 5000);
        assert_eq!(usage.cache_write, 300);
        assert_eq!(usage.output, 80);
        assert_eq!(usage.context_used, Some(6580));
        assert_eq!(usage.context_window, Some(200_000));
        assert_eq!(usage.tool_uses, Some(1));

        // Completion
        p.frame(
            json!({
                "type": "tool_execution_end",
                "toolCallId": "tc-1",
                "toolName": "subagent",
                "isError": false,
                "result": {
                    "content": [{"type": "text", "text": "Exports: `pub mod api;`"}],
                    "details": {
                        "mode": "single",
                        "results": [{
                            "agent": "scout",
                            "task": "Inspect src/lib.rs for exports",
                            "exitCode": 0,
                            "stopReason": "stop",
                            "model": "claude-sonnet-4-5",
                            "usage": {
                                "input": 1400,
                                "output": 140,
                                "cacheRead": 6500,
                                "cacheWrite": 300,
                                "contextTokens": 8340,
                                "turns": 2
                            },
                            "messages": [
                                {
                                    "role": "assistant",
                                    "model": "claude-sonnet-4-5",
                                    "content": [
                                        {"type": "thinking", "thinking": "Reading lib.rs first."},
                                        {"type": "toolCall", "id": "sub-r1", "name": "read", "arguments": {"path": "src/lib.rs"}}
                                    ]
                                },
                                {
                                    "role": "toolResult",
                                    "toolCallId": "sub-r1",
                                    "isError": false,
                                    "content": [{"type": "text", "text": "pub mod api;"}]
                                },
                                {
                                    "role": "assistant",
                                    "model": "claude-sonnet-4-5",
                                    "content": [
                                        {"type": "text", "text": "Exports: `pub mod api;`"}
                                    ]
                                }
                            ]
                        }]
                    }
                }
            }),
            &mut out,
        )
        .unwrap();
        assert_eq!(p.tools["tc-1"].state, ToolState::Completed);
        assert_eq!(p.tools["tc-1"].output, "Exports: `pub mod api;`");
        let Some(Panel::Agent(done)) = p.tools["tc-1"].panel() else {
            panic!();
        };
        assert!(done.ended_at.is_some());
        assert_eq!(done.response.as_deref(), Some("Exports: `pub mod api;`"));
        let rows = done.context_rows(done.started_at);
        let roles: Vec<_> = rows.iter().map(|r| r.role.as_str()).collect();
        assert_eq!(roles, ["user", "reasoning", "tool", "assistant"]);
        assert_eq!(rows.last().unwrap().text, "Exports: `pub mod api;`");
    }

    #[test]
    fn pi_parallel_batch_splits_children_and_tracks_independent_completion_and_failure() {
        let mut p = pi_protocol(Kind::Pi);
        let mut out = Vec::new();

        p.frame(
            json!({
                "type": "tool_execution_start",
                "toolCallId": "batch-1",
                "toolName": "subagent",
                "args": {
                    "tasks": [
                        {"agent": "scout", "task": "Check API"},
                        {"agent": "reviewer", "task": "Audit auth"}
                    ]
                }
            }),
            &mut out,
        )
        .unwrap();
        // Parent is a non-agent wrapper so only the 2 children appear as subagents.
        assert!(p.tools["batch-1"].panel().is_none());
        assert_eq!(p.tools["batch-1:agent:0"].state, ToolState::Running);
        assert_eq!(p.tools["batch-1:agent:1"].state, ToolState::Running);

        // Agent 0 finishes while Agent 1 is still placeholder `exitCode: -1`.
        p.frame(
            json!({
                "type": "tool_execution_update",
                "toolCallId": "batch-1",
                "toolName": "subagent",
                "partialResult": {
                    "details": {
                        "mode": "parallel",
                        "results": [
                            {
                                "agent": "scout",
                                "task": "Check API",
                                "exitCode": 0,
                                "stopReason": "stop",
                                "messages": [
                                    {"role": "assistant", "content": [{"type": "text", "text": "API ok"}]}
                                ]
                            },
                            {
                                "agent": "reviewer",
                                "task": "Audit auth",
                                "exitCode": -1,
                                "messages": []
                            }
                        ]
                    }
                }
            }),
            &mut out,
        )
        .unwrap();
        assert_eq!(p.tools["batch-1:agent:0"].state, ToolState::Completed);
        assert_eq!(p.tools["batch-1:agent:0"].output, "API ok");
        assert_eq!(p.tools["batch-1:agent:1"].state, ToolState::Running);

        // Batch ends with Agent 1 failing (`exitCode: 1`).
        p.frame(
            json!({
                "type": "tool_execution_end",
                "toolCallId": "batch-1",
                "toolName": "subagent",
                "isError": false,
                "result": {
                    "content": [{"type": "text", "text": "1/2 succeeded"}],
                    "details": {
                        "mode": "parallel",
                        "results": [
                            {
                                "agent": "scout",
                                "task": "Check API",
                                "exitCode": 0,
                                "stopReason": "stop",
                                "messages": [
                                    {"role": "assistant", "content": [{"type": "text", "text": "API ok"}]}
                                ]
                            },
                            {
                                "agent": "reviewer",
                                "task": "Audit auth",
                                "exitCode": 1,
                                "stderr": "permission denied",
                                "messages": []
                            }
                        ]
                    }
                }
            }),
            &mut out,
        )
        .unwrap();
        assert_eq!(p.tools["batch-1:agent:0"].state, ToolState::Completed);
        assert_eq!(p.tools["batch-1:agent:1"].state, ToolState::Failed);
        assert_eq!(p.tools["batch-1:agent:1"].output, "permission denied");
    }

    #[test]
    fn omp_task_progress_and_background_async_are_tracked() {
        let mut p = pi_protocol(Kind::Omp);
        let mut out = Vec::new();

        p.frame(
            json!({
                "type": "tool_execution_start",
                "toolCallId": "omp-1",
                "toolName": "task",
                "args": {
                    "agent": "explore",
                    "tasks": [
                        {"id": "auth", "description": "Audit auth module", "args": "Check tokens"}
                    ]
                }
            }),
            &mut out,
        )
        .unwrap();
        assert!(p.tools["omp-1"].panel().is_none());
        let Some(Panel::Agent(child)) = p.tools["omp-1:agent:0"].panel() else {
            panic!("expected omp child agent");
        };
        assert_eq!(child.name.as_deref(), Some("Audit auth module"));
        assert_eq!(child.agent_type.as_deref(), Some("explore"));

        // Progress update with recentTools + currentTool + async running
        p.frame(
            json!({
                "type": "tool_execution_end",
                "toolCallId": "omp-1",
                "toolName": "task",
                "isError": false,
                "result": {
                    "details": {
                        "async": {"state": "running"},
                        "progress": [{
                            "index": 0,
                            "id": "auth",
                            "agent": "explore",
                            "description": "Audit auth module",
                            "status": "running",
                            "toolCount": 2,
                            "recentTools": [{"tool": "read", "args": "src/auth.rs"}],
                            "currentTool": "grep",
                            "currentToolArgs": "JWT",
                            "recentOutput": ["Checking token signing"]
                        }],
                        "results": []
                    }
                }
            }),
            &mut out,
        )
        .unwrap();
        assert_eq!(
            p.tools["omp-1:agent:0"].state,
            ToolState::Running,
            "async.state=running keeps OMP background subagent Running"
        );
        let Some(Panel::Agent(child)) = p.tools["omp-1:agent:0"].panel() else {
            panic!();
        };
        assert_eq!(child.steps.len(), 3);
        assert_eq!(child.steps[0].to_tool_call().name, "Read");
        assert_eq!(child.steps[0].state, Some(ToolState::Completed));
        assert_eq!(child.steps[1].to_tool_call().name, "Grep");
        assert_eq!(child.steps[1].state, Some(ToolState::Running));
        assert_eq!(child.steps[2].kind, "message");
        assert_eq!(child.usage.as_ref().and_then(|u| u.tool_uses), Some(2));
    }

    #[test]
    fn pi_chain_mode_cancels_unreached_steps_when_earlier_step_fails() {
        let mut p = pi_protocol(Kind::Pi);
        let mut out = Vec::new();
        p.frame(
            json!({
                "type": "tool_execution_start",
                "toolCallId": "chain-1",
                "toolName": "subagent",
                "args": {
                    "chain": [
                        {"agent": "scout", "task": "Find files"},
                        {"agent": "planner", "task": "Draft plan from {previous}"}
                    ]
                }
            }),
            &mut out,
        )
        .unwrap();
        assert_eq!(p.tools["chain-1:agent:0"].state, ToolState::Running);
        assert_eq!(p.tools["chain-1:agent:1"].state, ToolState::Running);

        // Step 0 fails and chain ends without running step 1.
        p.frame(
            json!({
                "type": "tool_execution_end",
                "toolCallId": "chain-1",
                "toolName": "subagent",
                "isError": true,
                "result": {
                    "details": {
                        "mode": "chain",
                        "results": [{
                            "agent": "scout",
                            "task": "Find files",
                            "exitCode": 1,
                            "stopReason": "error",
                            "errorMessage": "rate limited",
                            "messages": []
                        }]
                    }
                }
            }),
            &mut out,
        )
        .unwrap();
        assert_eq!(p.tools["chain-1:agent:0"].state, ToolState::Failed);
        assert_eq!(p.tools["chain-1:agent:0"].output, "rate limited");
        assert_eq!(
            p.tools["chain-1:agent:1"].state,
            ToolState::Cancelled,
            "unreached chain step settles as Cancelled instead of staying Running"
        );
    }
}
