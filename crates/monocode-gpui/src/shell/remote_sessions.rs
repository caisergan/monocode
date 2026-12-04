//! Project indexes are fetched on workers; opening a row materializes the chat.
//! Hosts advertising `sessions.events` push live updates over `GET /events` SSE
//! (even across background remote projects); older hosts fall back to polling.
use super::*;
use monocode_core::remote::HostEvent;
use serde_json::json;
use std::collections::BTreeSet;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

/// Pending `agents.open` / `reveal` requests expire after 20 s so a delayed
/// refresh never hijacks focus unexpectedly.
pub(super) const PENDING_AGENT_REVEAL_TTL: Duration = Duration::from_secs(20);
/// Per-project exponential backoff for unknown host agent lookups.
const REMOTE_AGENT_LOOKUP_BACKOFF_SECS: &[u64] = &[3, 6, 12, 30, 60];

#[derive(Clone, Debug)]
pub(super) struct PendingAgentReveal {
    pub project: String,
    pub requested_at: Instant,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RemoteAgentLookupState {
    pub unknown_ids: BTreeSet<String>,
    pub attempts: usize,
    pub last_attempt: Instant,
}

impl RemoteAgentLookupState {
    pub(super) fn backoff(&self) -> Duration {
        let idx = self
            .attempts
            .saturating_sub(1)
            .min(REMOTE_AGENT_LOOKUP_BACKOFF_SECS.len() - 1);
        Duration::from_secs(REMOTE_AGENT_LOOKUP_BACKOFF_SECS[idx])
    }
}

/// Active `GET /events` SSE stream for one connected remote environment.
/// Dropping cancels the background reader thread cleanly.
pub(super) struct RemoteEventStream {
    pub machine_id: String,
    pub cancel: Arc<AtomicBool>,
    _task: gpui::Task<()>,
}

impl Drop for RemoteEventStream {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}

fn remote_env_of(cwd: &str) -> Option<&str> {
    cwd.strip_prefix("remote://")
        .and_then(|rest| rest.split('/').next())
        .filter(|env| !env.is_empty())
}

impl Shell {
    /// Periodic 3 s remote timer: maintains SSE subscriptions for capable hosts,
    /// refreshes the active remote project, and runs a lightweight background
    /// fallback poll for non-SSE hosts with active orchestrations or running
    /// sessions even when the user switched to another project.
    pub(super) fn tick_remote_projects(&mut self, cx: &mut Context<Self>) {
        self.remote_clock_tick = self.remote_clock_tick.wrapping_add(1);
        if !cfg!(test) {
            self.ensure_remote_event_streams(cx);
        }
        if self.workspace.project.starts_with("remote://") {
            let sse_live = remote_env_of(&self.workspace.project)
                .is_some_and(|env| self.remote_sse_streams.contains_key(env));
            // With a live SSE stream, keep a 30 s safety-net poll; without SSE,
            // preserve the 3 s polling cadence.
            let due = !sse_live || self.remote_clock_tick.is_multiple_of(10);
            if due
                && !self
                    .remote_refreshes_in_flight
                    .contains(&self.workspace.project)
            {
                self.refresh_remote_project(self.workspace.project.clone(), cx);
            }
        }
        // Lightweight 6 s fallback poll for older hosts (without SSE) that have
        // active orchestrations or running sessions in non-active projects.
        if self.remote_clock_tick.is_multiple_of(2) {
            for project_key in self.active_remote_background_projects() {
                let sse_live = remote_env_of(&project_key)
                    .is_some_and(|env| self.remote_sse_streams.contains_key(env));
                if !sse_live && !self.remote_refreshes_in_flight.contains(&project_key) {
                    self.refresh_remote_project(project_key, cx);
                }
            }
        }
    }

    /// Background remote projects (other than the active project) that have
    /// live orchestrations, active remote marks, or pending agent reveals.
    pub(super) fn active_remote_background_projects(&self) -> Vec<String> {
        let mut projects = BTreeSet::new();
        for (&lead, summary) in &self.orchestration_summaries {
            let live = summary.live
                || summary.tasks.iter().any(|t| {
                    t.open() && matches!(t.status.as_str(), "running" | "queued" | "blocked")
                });
            if live
                && let Some(cwd) = self.session_summaries.get(&lead).map(|s| &s.cwd)
                && cwd.starts_with("remote://")
                && cwd != &self.workspace.project
            {
                projects.insert(cwd.clone());
            }
        }
        for (&id, &(running, waiting)) in &self.remote_marks {
            if (running || waiting)
                && let Some(cwd) = self.session_summaries.get(&id).map(|s| &s.cwd)
                && cwd.starts_with("remote://")
                && cwd != &self.workspace.project
            {
                projects.insert(cwd.clone());
            }
        }
        for reveal in self.pending_agent_reveals.values() {
            if reveal.project.starts_with("remote://") && reveal.project != self.workspace.project {
                projects.insert(reveal.project.clone());
            }
        }
        projects.into_iter().collect()
    }

    /// Refresh the active remote project immediately (or queue a follow-up if
    /// already in flight).
    pub(super) fn refresh_remote_projects(&mut self, cx: &mut Context<Self>) {
        if !self.workspace.project.starts_with("remote://") {
            return;
        }
        self.refresh_remote_project(self.workspace.project.clone(), cx);
    }

    /// Fetch one remote project's session index. Uses a single per-project
    /// in-flight set plus a queued re-run set so a reveal, SSE event, or
    /// project switch arriving mid-flight schedules one immediate follow-up
    /// refresh instead of dropping the update or running overlapping prunes.
    pub(super) fn refresh_remote_project(&mut self, project_key: String, cx: &mut Context<Self>) {
        if !project_key.starts_with("remote://") {
            return;
        }
        if !self.remote_refreshes_in_flight.insert(project_key.clone()) {
            self.remote_refresh_queued.insert(project_key);
            return;
        }
        let refreshed_key = project_key.clone();
        let store = self.store.clone();
        let client = self.remote.clone();
        let checked_envs = self.remote_checked_envs.clone();
        let work = cx.background_executor().spawn(async move {
            let project = locked(&store)?
                .remote_projects()?
                .into_values()
                .find(|p| p.key == project_key)
                .ok_or(
                    "Remote project identity is missing. Open this folder on its machine again.",
                )?;
            let machine = client.machine_for_environment(&project.environment_id)?;
            let capabilities = if !checked_envs.contains(&project.environment_id) {
                client
                    .describe(&machine.id, Duration::from_secs(30))
                    .ok()
                    .map(|descriptor| {
                        (
                            monocode_core::remote::descriptor_has_capability(
                                &descriptor,
                                monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY,
                            ),
                            monocode_core::remote::supports_events(&descriptor),
                        )
                    })
            } else {
                None
            };
            let response = client.request(
                &machine.id,
                "sessions.list",
                json!({"projectId":project.project_id}),
            )?;
            let values = response.as_array().ok_or("Invalid remote session list")?;
            let store = locked(&store)?;
            let mut summaries = Vec::new();
            let host_ids: HashSet<String> = values
                .iter()
                .filter_map(|value| value["id"].as_str().map(str::to_owned))
                .collect();
            store.prune_remote_sessions(&project, &host_ids)?;
            for value in values {
                let summary = store.register_remote_summary(&project, value)?;
                let state = store
                    .remote_session(summary.id)?
                    .ok_or("Remote session identity is missing")?;
                let status = value["status"].as_str().unwrap_or("idle").to_owned();
                summaries.push((
                    summary,
                    state.running,
                    state.needs_input,
                    status,
                    value["draft"] == true,
                    state.session_id,
                    state.agent_of,
                    state.orchestration,
                ));
            }
            let retained: HashSet<i64> = store
                .sessions()?
                .iter()
                .filter(|s| s.cwd == project.key)
                .map(|s| s.id)
                .collect();
            Ok::<_, String>((
                project.key,
                project.environment_id,
                project.project_id,
                machine.id,
                capabilities,
                summaries,
                retained,
            ))
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let reveal = this.update(cx, |this, cx| {
                this.remote_refreshes_in_flight.remove(&refreshed_key);
                let rerun = this.remote_refresh_queued.remove(&refreshed_key);
                let mut reveal = Vec::new();
                match result {
                    Ok((
                        project,
                        env_id,
                        project_id,
                        machine_id,
                        capabilities,
                        summaries,
                        retained,
                    )) => {
                        this.remote_project_keys
                            .insert((env_id.clone(), project_id), project.clone());
                        if let Some((host_orchestration, supports_events)) = capabilities {
                            this.remote_checked_envs.insert(env_id.clone());
                            if host_orchestration {
                                this.remote_host_orchestration_envs.insert(env_id.clone());
                            } else {
                                this.remote_host_orchestration_envs.remove(&env_id);
                            }
                            if supports_events {
                                this.remote_sse_unsupported_envs.remove(&env_id);
                                if !cfg!(test) {
                                    this.start_remote_event_stream(
                                        env_id.clone(),
                                        machine_id.clone(),
                                        cx,
                                    );
                                }
                            } else {
                                this.remote_sse_unsupported_envs.insert(env_id.clone());
                                this.remote_sse_streams.remove(&env_id);
                            }
                        }
                        let removed: Vec<_> = this
                            .order
                            .iter()
                            .copied()
                            .filter(|id| {
                                this.session_summaries
                                    .get(id)
                                    .is_some_and(|s| s.cwd == project && !retained.contains(id))
                            })
                            .collect();
                        let mut sidebar_activity_changed = !removed.is_empty();
                        for id in removed {
                            this.remote_marks.remove(&id);
                            this.remote_working_since.remove(&id);
                            this.busy_sessions.remove(&id);
                            this.unseen_finished.remove(&id);
                            this.remote_host_ids
                                .retain(|_, desktop_id| *desktop_id != id);
                            this.order.retain(|existing| *existing != id);
                            if let Some(view) = this.sessions.get(&id) {
                                view.update(cx, |view, cx| {
                                    view.remote_connection_error(
                                        "This conversation was deleted on the host.",
                                        cx,
                                    )
                                });
                            }
                            // Open tabs retain an explanatory placeholder. A stale
                            // tab must not be rebound to a new host conversation.
                            if this.workspace.tab_of(id).is_none() {
                                this.session_summaries.remove(&id);
                                this.sessions.remove(&id);
                            }
                        }
                        let mut mirrored_leads = Vec::new();
                        let mut mirrored_agents = Vec::new();
                        for (
                            summary,
                            running,
                            waiting,
                            status,
                            draft,
                            host_id,
                            agent_of,
                            orchestration,
                        ) in summaries
                        {
                            let id = summary.id;
                            if let Some(host_id) = host_id {
                                this.remote_host_ids.insert((env_id.clone(), host_id), id);
                            }
                            if draft {
                                this.draft_sessions.insert(id);
                            } else {
                                this.draft_sessions.remove(&id);
                            }
                            if !this.session_summaries.contains_key(&id) {
                                this.order.push(id);
                            }
                            this.session_summaries.insert(id, summary.clone());
                            if this.update_remote_mark(
                                id,
                                running,
                                waiting,
                                status != "interrupted",
                                cx,
                            ) {
                                sidebar_activity_changed = true;
                            }
                            if let Some(view) = this.sessions.get(&id) {
                                view.update(cx, |view, cx| {
                                    if let Some(orch) = orchestration.as_ref() {
                                        view.remote_state.orchestration = Some(orch.clone());
                                        if let Some(enabled) = orch["enabled"].as_bool() {
                                            view.settings.orchestrator_enabled = enabled;
                                        }
                                    }
                                    if !view.busy {
                                        view.summary = summary.clone();
                                        cx.notify();
                                    } else if view.summary.title != summary.title {
                                        // A running turn owns the rest; a host title is metadata.
                                        view.summary.title = summary.title.clone();
                                        cx.emit(crate::conversation::SessionChanged);
                                        cx.notify();
                                    }
                                });
                            }
                            if let Some(orch) = orchestration {
                                if orch["driver"].as_str() == Some("host") {
                                    this.remote_host_orchestration_envs.insert(env_id.clone());
                                }
                                mirrored_leads.push((id, orch));
                            }
                            if let Some(parent) = agent_of {
                                mirrored_agents.push((
                                    id,
                                    summary.clone(),
                                    running,
                                    waiting,
                                    parent,
                                ));
                            }
                        }
                        for (lead_id, orch) in mirrored_leads {
                            this.mirror_host_orchestration(lead_id, &orch, cx);
                        }
                        for (agent_id, summary, running, waiting, parent) in mirrored_agents {
                            this.mirror_host_agent_link(
                                &env_id, agent_id, &summary, running, waiting, &parent, cx,
                            );
                        }
                        if this.workspace.project == project {
                            this.refresh_sidebar_structure(cx);
                            this.invalidate_chrome(cx);
                        } else if sidebar_activity_changed {
                            // Working/Done card and project mascots span every project.
                            this.notify_activity_chrome(cx);
                        }
                        reveal = this.take_ready_agent_reveals(&env_id);
                        if rerun {
                            this.refresh_remote_project(refreshed_key, cx);
                        }
                    }
                    Err(error) => {
                        // A transient disconnect retains the last host index.
                        // The active conversation exposes the error and Retry.
                        if this.workspace.project == refreshed_key
                            && let Some(id) = this.workspace.active
                            && let Some(view) =
                                this.sessions.get(&this.workspace.session_for_pane(id))
                        {
                            view.update(cx, |view, cx| view.remote_connection_error(&error, cx));
                        }
                    }
                }
                cx.notify();
                reveal
            });
            if let Ok(reveal) = reveal
                && !reveal.is_empty()
            {
                let _ = this.update_in(cx, |this, window, cx| {
                    for id in reveal {
                        if this
                            .session_summaries
                            .get(&id)
                            .is_some_and(|s| s.cwd == this.workspace.project)
                        {
                            this.open(id, window, cx);
                        }
                    }
                });
            }
        })
        .detach();
    }

    /// Updates `remote_marks[id]` and tracks working -> finished transitions
    /// for unloaded remote sessions so the sidebar Working/Done card and finish
    /// notifications stay accurate without requiring the tab to be open first.
    /// Returns `true` if visible activity state changed.
    pub(super) fn update_remote_mark(
        &mut self,
        id: i64,
        running: bool,
        waiting: bool,
        announce_finished: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        let prev = self.remote_marks.insert(id, (running, waiting));
        let changed = prev != Some((running, waiting));
        let loaded_live = self
            .sessions
            .get(&id)
            .is_some_and(|view| view.read(cx).history_loaded());
        if loaded_live {
            return changed;
        }
        let active_now = running || waiting;
        let was_active = prev.is_some_and(|(r, w)| r || w) || self.busy_sessions.contains(&id);
        if active_now {
            self.busy_sessions.insert(id);
            self.remote_working_since
                .entry(id)
                .or_insert_with(monocode_core::time::now_ms);
            self.unseen_finished.remove(&id);
            return changed || !was_active;
        }
        let started = self.remote_working_since.remove(&id);
        let was_busy = self.busy_sessions.remove(&id);
        if (was_active || was_busy)
            && announce_finished
            && !self.deleting.contains(&id)
            && let Some(summary) = self.session_summaries.get(&id).cloned()
            && !summary.archived
        {
            let now = monocode_core::time::now_ms();
            let duration_ms = started.map(|at| now.saturating_sub(at));
            self.workspace.record_done(crate::workspace::DoneTurn {
                id,
                finished_at: now,
                duration_ms,
            });
            let focused = !self.app_view_open() && self.workspace.active == Some(id);
            if !focused {
                self.unseen_finished.insert(id);
            }
            self.save_state(cx);
            self.deliver_session_notice(
                &summary,
                "agentFinished",
                "",
                Some(crate::sound::Cue::Finished),
                cx,
            );
            return true;
        }
        changed
    }

    /// Starts `GET /events` SSE streams for any connected remote machine whose
    /// descriptor advertises `sessions.events` and that is not yet streaming.
    pub(super) fn ensure_remote_event_streams(&mut self, cx: &mut Context<Self>) {
        let snapshot = self.remote.cached_snapshot();
        let active_envs: HashSet<String> = snapshot
            .machines
            .iter()
            .map(|m| m.environment_id.clone())
            .collect();
        self.remote_sse_streams
            .retain(|env, _| active_envs.contains(env));
        self.remote_sse_unsupported_envs
            .retain(|env| active_envs.contains(env));
        for machine in snapshot.machines {
            let env_id = machine.environment_id.clone();
            let Some(descriptor) = self.remote.cached_descriptor(&machine.id) else {
                continue;
            };
            if monocode_core::remote::descriptor_has_capability(
                &descriptor,
                monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY,
            ) {
                self.remote_host_orchestration_envs.insert(env_id.clone());
            } else {
                self.remote_host_orchestration_envs.remove(&env_id);
            }
            if monocode_core::remote::supports_events(&descriptor) {
                self.remote_sse_unsupported_envs.remove(&env_id);
                if !self.remote_sse_streams.contains_key(&env_id) {
                    self.start_remote_event_stream(env_id, machine.id, cx);
                }
            } else {
                self.remote_sse_unsupported_envs.insert(env_id.clone());
                self.remote_sse_streams.remove(&env_id);
            }
        }
    }

    /// Spawns a persistent `GET /events` SSE reader for `(env_id, machine_id)`.
    /// Incoming `session` and `app_pending` events wake active turn observers
    /// directly on the reader thread (<10 ms) and notify `Shell` on the UI
    /// thread so rosters and background projects stay live immediately.
    pub(super) fn start_remote_event_stream(
        &mut self,
        env_id: String,
        machine_id: String,
        cx: &mut Context<Self>,
    ) {
        if self.remote_sse_unsupported_envs.contains(&env_id) {
            return;
        }
        if self
            .remote_sse_streams
            .get(&env_id)
            .is_some_and(|stream| stream.machine_id == machine_id)
        {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let unsupported = Arc::new(AtomicBool::new(false));
        let (tx, rx) = async_channel::unbounded::<HostEvent>();
        let remote = self.remote.clone();
        let thread_machine_id = machine_id.clone();
        let thread_cancel = cancel.clone();
        let thread_unsupported = unsupported.clone();
        std::thread::spawn(move || {
            let wake_remote = remote.clone();
            let wake_machine_id = thread_machine_id.clone();
            let result = remote.stream_events(&thread_machine_id, thread_cancel, move |event| {
                match &event {
                    HostEvent::Session(ev) => {
                        wake_remote.notify_session_wake(&wake_machine_id, &ev.session_id);
                    }
                    HostEvent::AppPending { session_id } => {
                        wake_remote.notify_session_wake(&wake_machine_id, session_id);
                    }
                    HostEvent::Orchestration { .. } => {}
                }
                let _ = tx.send_blocking(event);
            });
            if let Err(error) = result
                && error.contains("does not support event stream")
            {
                thread_unsupported.store(true, Ordering::Relaxed);
            }
        });
        let task_env_id = env_id.clone();
        let task_machine_id = machine_id.clone();
        let task = cx.spawn(async move |this, cx| {
            while let Ok(event) = rx.recv().await {
                if this
                    .update(cx, |this, cx| {
                        this.handle_host_event(&task_env_id, event, cx)
                    })
                    .is_err()
                {
                    break;
                }
            }
            let _ = this.update(cx, |this, _| {
                if this
                    .remote_sse_streams
                    .get(&task_env_id)
                    .is_some_and(|s| s.machine_id == task_machine_id)
                {
                    this.remote_sse_streams.remove(&task_env_id);
                }
                if unsupported.load(Ordering::Relaxed) {
                    this.remote_sse_unsupported_envs.insert(task_env_id);
                }
            });
        });
        self.remote_sse_streams.insert(
            env_id,
            RemoteEventStream {
                machine_id,
                cancel,
                _task: task,
            },
        );
    }

    fn resolve_remote_project_key(&mut self, env_id: &str, project_id: &str) -> Option<String> {
        if project_id.is_empty() {
            return None;
        }
        let key = (env_id.to_owned(), project_id.to_owned());
        if let Some(found) = self.remote_project_keys.get(&key) {
            return Some(found.clone());
        }
        if let Ok(projects) = locked(&self.store).and_then(|s| s.remote_projects()) {
            for project in projects.into_values() {
                self.remote_project_keys
                    .insert((project.environment_id, project.project_id), project.key);
            }
        }
        self.remote_project_keys.get(&key).cloned()
    }

    /// Processes a live `HostEvent` received from `GET /events` SSE, triggering
    /// immediate cross-project roster/session sync and blocked-agent loading.
    pub(super) fn handle_host_event(
        &mut self,
        env_id: &str,
        event: HostEvent,
        cx: &mut Context<Self>,
    ) {
        match event {
            HostEvent::Orchestration {
                lead_session_id,
                project_id,
            } => {
                let project_key = self.resolve_remote_project_key(env_id, &project_id);
                self.reset_remote_agent_lookup_backoff(env_id, project_key.as_deref());
                if let Some(&desktop_id) = self
                    .remote_host_ids
                    .get(&(env_id.to_owned(), lead_session_id))
                    && let Some(view) = self.sessions.get(&desktop_id).cloned()
                {
                    view.update(cx, |v, cx| v.refresh_remote_from_event(false, cx));
                }
                if let Some(project_key) = project_key {
                    self.refresh_remote_project(project_key, cx);
                }
            }
            HostEvent::Session(ev) => {
                let desktop_id = self
                    .remote_host_ids
                    .get(&(env_id.to_owned(), ev.session_id.clone()))
                    .copied();
                let running = ev.status == "running";
                let needs_input = ev.has_pending_approval || ev.has_pending_question;
                let mut should_refresh_project = desktop_id.is_none() || ev.status == "deleted";
                if let Some(id) = desktop_id {
                    if let Some(view) = self.sessions.get(&id).cloned() {
                        view.update(cx, |v, cx| {
                            v.refresh_remote_from_event(running || needs_input, cx)
                        });
                    } else if needs_input && let Some(view) = self.ensure_session(id, cx) {
                        view.update(cx, |v, cx| v.load(cx));
                    }
                    let prev_mark = self.remote_marks.get(&id).copied();
                    if prev_mark != Some((running, needs_input)) {
                        should_refresh_project = true;
                        if ev.status != "deleted"
                            && self.update_remote_mark(
                                id,
                                running,
                                needs_input,
                                ev.status == "idle",
                                cx,
                            )
                        {
                            self.notify_activity_chrome(cx);
                        }
                    } else if needs_input {
                        should_refresh_project = true;
                    }
                }
                let project_key = if should_refresh_project {
                    self.resolve_remote_project_key(env_id, &ev.project_id)
                } else {
                    None
                };
                if desktop_id.is_none() {
                    self.reset_remote_agent_lookup_backoff(env_id, project_key.as_deref());
                }
                if let Some(project_key) = project_key {
                    self.refresh_remote_project(project_key, cx);
                }
            }
            HostEvent::AppPending { session_id } => {
                if let Some(&desktop_id) =
                    self.remote_host_ids.get(&(env_id.to_owned(), session_id))
                    && let Some(view) = self.sessions.get(&desktop_id).cloned()
                {
                    view.update(cx, |v, cx| v.refresh_remote_from_event(false, cx));
                }
            }
        }
    }

    /// The chats of revealed host agents this desktop now knows, pruned by
    /// `PENDING_AGENT_REVEAL_TTL` (20 s) and guarded by the active project so
    /// delayed refreshes never hijack focus after the user switched away.
    pub(super) fn take_ready_agent_reveals(&mut self, env_id: &str) -> Vec<i64> {
        self.take_ready_agent_reveals_at(env_id, Instant::now())
    }

    pub(super) fn take_ready_agent_reveals_at(&mut self, env_id: &str, now: Instant) -> Vec<i64> {
        self.pending_agent_reveals.retain(|_, reveal| {
            now.saturating_duration_since(reveal.requested_at) <= PENDING_AGENT_REVEAL_TTL
        });
        let ready: Vec<_> = self
            .pending_agent_reveals
            .iter()
            .filter(|((env, _), _)| env == env_id)
            .filter_map(|(key, reveal)| {
                let id = *self.remote_host_ids.get(key)?;
                Some((key.clone(), id, reveal.project.clone()))
            })
            .collect();
        let mut to_open = Vec::new();
        for (key, id, expected_project) in ready {
            self.pending_agent_reveals.remove(&key);
            if self.workspace.project == expected_project {
                to_open.push(id);
            }
        }
        to_open
    }

    /// Resets per-project unknown-agent lookup backoff for `project_key` when
    /// known, falling back to all projects under `env_id`.
    fn reset_remote_agent_lookup_backoff(&mut self, env_id: &str, project_key: Option<&str>) {
        if let Some(project) = project_key {
            self.remote_agent_lookups.remove(project);
        } else {
            self.reset_remote_agent_lookup_backoff_for_env(env_id);
        }
    }

    /// Resets per-project unknown-agent lookup backoff for `env_id` when fresh
    /// host events arrive over SSE.
    pub(super) fn reset_remote_agent_lookup_backoff_for_env(&mut self, env_id: &str) {
        let prefix = format!("remote://{env_id}/");
        self.remote_agent_lookups
            .retain(|project, _| !project.starts_with(&prefix));
    }

    /// Evaluates and updates the per-project exponential backoff
    /// (`3s -> 6s -> 12s -> 30s -> 60s`) for `unknown_ids`. Resets immediately
    /// when the set of unknown host session IDs changes.
    pub(super) fn should_lookup_remote_agents_at(
        &mut self,
        project: &str,
        unknown_ids: BTreeSet<String>,
        now: Instant,
    ) -> bool {
        if unknown_ids.is_empty() {
            self.remote_agent_lookups.remove(project);
            return false;
        }
        if let Some(state) = self.remote_agent_lookups.get_mut(project)
            && state.unknown_ids == unknown_ids
        {
            if now.saturating_duration_since(state.last_attempt) < state.backoff() {
                return false;
            }
            state.attempts = state.attempts.saturating_add(1);
            state.last_attempt = now;
            return true;
        }
        self.remote_agent_lookups.insert(
            project.to_owned(),
            RemoteAgentLookupState {
                unknown_ids,
                attempts: 1,
                last_attempt: now,
            },
        );
        true
    }

    /// Fetch the lead's project when its host roster names agents this desktop
    /// has no chat for yet, with per-project exponential backoff keyed by the
    /// set of unknown host session IDs.
    pub(super) fn look_up_remote_agents(
        &mut self,
        lead: i64,
        unknown_ids: BTreeSet<String>,
        cx: &mut Context<Self>,
    ) {
        let Some(project) = self
            .session_summaries
            .get(&lead)
            .map(|s| s.cwd.clone())
            .filter(|cwd| cwd.starts_with("remote://"))
        else {
            return;
        };
        if !self.should_lookup_remote_agents_at(&project, unknown_ids, Instant::now()) {
            return;
        }
        self.refresh_remote_project(project, cx);
    }
}

#[cfg(test)]
#[path = "remote_title_tests.rs"]
mod remote_title_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;
    use monocode_core::remote::HostSessionEvent;
    use monocode_core::store::Store;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    #[gpui::test]
    fn handle_host_event_scopes_lookup_backoff_reset_to_orchestration_and_new_sessions(
        cx: &mut TestAppContext,
    ) {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let project_a_rec = store
            .remember_remote_project(
                "env-scope",
                &json!({"id": "proj-a", "cwd": "/work/a", "name": "A"}),
            )
            .unwrap();
        let project_b_rec = store
            .remember_remote_project(
                "env-scope",
                &json!({"id": "proj-b", "cwd": "/work/b", "name": "B"}),
            )
            .unwrap();
        let project_a = project_a_rec.key.as_str();
        let project_b = project_b_rec.key.as_str();
        let known_summary = store.create("codex", project_a).unwrap();
        let known_id = known_summary.id;
        let summaries = store.sessions().unwrap();
        let store = Arc::new(Mutex::new(store));
        let dir = std::env::temp_dir().join(format!(
            "monocode-sse-scope-test-{}-{}",
            std::process::id(),
            monocode_core::time::now_ms()
        ));
        let client = Arc::new(monocode_core::remote::Connections::new(&dir));
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| {
                    let mut shell = Shell::new(store, summaries, "/work/local".into(), None, cx);
                    shell.remote = client;
                    shell
                })
            })
            .unwrap()
        });
        cx.refresh().unwrap();

        window
            .update(cx, |shell, _, cx| {
                shell
                    .remote_project_keys
                    .insert(("env-scope".into(), "proj-a".into()), project_a.into());
                shell
                    .remote_project_keys
                    .insert(("env-scope".into(), "proj-b".into()), project_b.into());
                shell
                    .remote_host_ids
                    .insert(("env-scope".into(), "host-known".into()), known_id);
                // Prevent background HTTP refreshes during the unit test.
                shell.remote_refreshes_in_flight.insert(project_a.into());
                shell.remote_refreshes_in_flight.insert(project_b.into());

                let seed_backoff = |shell: &mut Shell| {
                    let now = Instant::now();
                    for project in [project_a, project_b] {
                        shell.remote_agent_lookups.insert(
                            project.into(),
                            RemoteAgentLookupState {
                                unknown_ids: ["host-missing".to_owned()].into_iter().collect(),
                                attempts: 3,
                                last_attempt: now,
                            },
                        );
                    }
                };

                seed_backoff(shell);

                // 1. Routine `event: session` for a known session must NOT reset backoff.
                shell.handle_host_event(
                    "env-scope",
                    HostEvent::Session(HostSessionEvent {
                        session_id: "host-known".into(),
                        project_id: "proj-a".into(),
                        status: "running".into(),
                        version: 2,
                        has_pending_approval: false,
                        has_pending_question: false,
                    }),
                    cx,
                );
                assert!(shell.remote_agent_lookups.contains_key(project_a));
                assert!(shell.remote_agent_lookups.contains_key(project_b));

                // 2. `event: app_pending` must NOT reset backoff.
                shell.handle_host_event(
                    "env-scope",
                    HostEvent::AppPending {
                        session_id: "host-known".into(),
                    },
                    cx,
                );
                assert!(shell.remote_agent_lookups.contains_key(project_a));
                assert!(shell.remote_agent_lookups.contains_key(project_b));

                // 3. `event: session` for a newly appearing unknown session resets ONLY its project.
                shell.handle_host_event(
                    "env-scope",
                    HostEvent::Session(HostSessionEvent {
                        session_id: "host-new-agent".into(),
                        project_id: "proj-a".into(),
                        status: "running".into(),
                        version: 1,
                        has_pending_approval: false,
                        has_pending_question: false,
                    }),
                    cx,
                );
                assert!(!shell.remote_agent_lookups.contains_key(project_a));
                assert!(shell.remote_agent_lookups.contains_key(project_b));

                // 4. `event: orchestration` resets ONLY its resolved project.
                seed_backoff(shell);
                shell.handle_host_event(
                    "env-scope",
                    HostEvent::Orchestration {
                        lead_session_id: "host-known".into(),
                        project_id: "proj-a".into(),
                    },
                    cx,
                );
                assert!(!shell.remote_agent_lookups.contains_key(project_a));
                assert!(shell.remote_agent_lookups.contains_key(project_b));
            })
            .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[gpui::test]
    fn ensure_remote_event_streams_clears_sticky_unsupported_after_host_upgrade_and_skips_401(
        cx: &mut TestAppContext,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let env_id = "env-upgrade-sse".to_owned();
        let upgraded = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let server_upgraded = upgraded.clone();
        let server_stop = stop.clone();
        let server_env = env_id.clone();
        let server = std::thread::spawn(move || {
            while !server_stop.load(Ordering::Relaxed) {
                let (mut stream, _) = match listener.accept() {
                    Ok(v) => v,
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(_) => break,
                };
                stream.set_nonblocking(false).unwrap();
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).is_err() {
                    continue;
                }
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() || line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':')
                        && k.eq_ignore_ascii_case("content-length")
                    {
                        length = v.trim().parse().unwrap_or(0);
                    }
                }
                if req_line.starts_with("POST /rpc") {
                    let mut body = vec![0; length];
                    let _ = reader.read_exact(&mut body);
                    let caps = if server_upgraded.load(Ordering::Relaxed) {
                        json!(["sessions", "sessions.events", "sessions.orchestration"])
                    } else {
                        json!(["sessions"])
                    };
                    let resp = json!({
                        "result": {
                            "protocolVersion": 1,
                            "environmentId": server_env,
                            "name": "Upgradeable Host",
                            "providers": ["codex"],
                            "capabilities": caps
                        }
                    })
                    .to_string();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                        resp.len(),
                        resp
                    );
                } else if req_line.starts_with("GET /events") {
                    let frame = ": connected\n\n";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n",
                        frame.len(),
                        frame
                    );
                    let _ = stream.flush();
                    while !server_stop.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "monocode-sse-upgrade-test-{}-{}",
            std::process::id(),
            monocode_core::time::now_ms()
        ));
        let client = Arc::new(monocode_core::remote::Connections::new(&dir));
        let machine = client.connect(String::new(), url, "e".repeat(43)).unwrap();

        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let summaries = store.sessions().unwrap();
        let store = Arc::new(Mutex::new(store));
        let shell_client = client.clone();
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| {
                    let mut shell = Shell::new(store, summaries, "/work/local".into(), None, cx);
                    shell.remote = shell_client;
                    shell
                })
            })
            .unwrap()
        });
        cx.refresh().unwrap();

        // 1. Old host lacks `sessions.events` -> marked unsupported, no SSE stream.
        window
            .update(cx, |shell, _, cx| {
                shell.ensure_remote_event_streams(cx);
                assert!(shell.remote_sse_unsupported_envs.contains(&env_id));
                assert!(!shell.remote_host_orchestration_envs.contains(&env_id));
                assert!(!shell.remote_sse_streams.contains_key(&env_id));
            })
            .unwrap();

        // 2. Host upgrades and a fresh describe updates the cached descriptor ->
        // `ensure_remote_event_streams` clears the sticky unsupported entry,
        // refreshes `remote_host_orchestration_envs`, and starts SSE immediately.
        upgraded.store(true, Ordering::Relaxed);
        client.probe_health(&machine.id, &["codex"]).unwrap();
        window
            .update(cx, |shell, _, cx| {
                shell.ensure_remote_event_streams(cx);
                assert!(
                    !shell.remote_sse_unsupported_envs.contains(&env_id),
                    "sticky unsupported flag must clear once host advertises sessions.events"
                );
                assert!(
                    shell.remote_host_orchestration_envs.contains(&env_id),
                    "orchestration capability must refresh after host upgrade"
                );
                assert!(
                    shell.remote_sse_streams.contains_key(&env_id),
                    "SSE stream must start immediately after host upgrade"
                );
                shell.remote_sse_streams.clear();
            })
            .unwrap();

        // 3. When the host later rejects credentials (401 -> offline), `ensure_remote_event_streams`
        // must NOT restart SSE in a reconnect loop until a fresh online descriptor arrives.
        stop.store(true, Ordering::Relaxed);
        let _ = server.join();
        assert!(client.probe_health(&machine.id, &["codex"]).is_err());
        assert!(client.cached_descriptor(&machine.id).is_none());
        window
            .update(cx, |shell, _, cx| {
                shell.ensure_remote_event_streams(cx);
                assert!(
                    !shell.remote_sse_streams.contains_key(&env_id),
                    "offline/revoked host must not restart SSE stream"
                );
            })
            .unwrap();

        client.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
