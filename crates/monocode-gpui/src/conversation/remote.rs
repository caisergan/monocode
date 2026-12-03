//! RemoteSession.tsx's host observation and composer restrictions.
use super::*;
use serde_json::{Value, json};
use std::collections::HashMap;

fn same_turn_identity(
    existing: &monocode_core::agent::TurnInfo,
    incoming: &monocode_core::agent::TurnInfo,
) -> bool {
    if let (Some(a), Some(b)) = (&existing.provider_turn_id, &incoming.provider_turn_id)
        && a != b
    {
        return false;
    }
    if let (Some(a), Some(b)) = (existing.started_at, incoming.started_at)
        && a != b
    {
        return false;
    }
    if incoming.joined_turn.is_some()
        && existing.joined_turn.is_none()
        && existing.started_at.is_some()
    {
        return false;
    }
    true
}

fn preserve_turn_output_rates(
    turns: &mut HashMap<usize, monocode_core::agent::TurnInfo>,
    sources: &[&HashMap<usize, monocode_core::agent::TurnInfo>],
) {
    for (&turn, info) in turns.iter_mut() {
        if let Some(rate) = info.output_rate.and_then(monocode_core::speed::valid_rate) {
            info.output_rate = Some(rate);
            continue;
        }
        info.output_rate = sources.iter().find_map(|existing| {
            existing
                .get(&turn)
                .filter(|old| same_turn_identity(old, info))
                .and_then(|old| old.output_rate)
                .and_then(monocode_core::speed::valid_rate)
        });
    }
}

#[derive(Default)]
pub(crate) struct State {
    pub(super) client: Option<Arc<monocode_core::remote::Connections>>,
    clock: Option<gpui::Task<()>>,
    pub(super) refreshing: bool,
    pub(super) pending: bool,
    pub(crate) online: bool,
    /// Set when the remote poll loop detached after transient errors; keeps
    /// orchestration classification non-finished until reconnect confirms state.
    pub(crate) detached: bool,
    pub(super) error: Option<String>,
    rejected: Option<Value>,
    snapshot: Option<Arc<Value>>,
    /// The machine this conversation's host session lives on, once known.
    machine: Option<String>,
    /// When the last refresh started; opening the conversation refreshes it
    /// unless one just ran.
    last_refresh: Option<std::time::Instant>,
    /// A reload asked for while another refresh was running.
    reload_wanted: bool,
    /// Retry was pressed: the next refresh dials SSH again instead of
    /// reusing the failure the connection remembers for a few seconds.
    retry_dial: bool,
    /// A Retry is in flight; the card shows it until its refresh lands.
    pub(super) retrying: bool,
    pub(super) capabilities: std::collections::HashSet<String>,
    /// Providers whose running turn takes another message (`sessions.steer`).
    pub(super) steer_providers: std::collections::HashSet<String>,
    /// Latest host-published orchestration summary (`sessions.orchestration`).
    pub(crate) orchestration: Option<Value>,
}
impl State {
    fn legacy_recovery_error(&self) -> Option<&str> {
        self.rejected.as_ref().filter(|rejected| rejected["legacyRecovery"] == true)
            .map(|rejected| rejected["error"].as_str().unwrap_or("Older pending requests could not be linked to one conversation. Open the original desktop to recover them."))
    }
}
/// What the remote card under the composer says: a short heading, the
/// underlying detail, and whether Connections settings can fix it.
#[derive(Debug, PartialEq)]
pub(super) struct RemoteNotice {
    pub(super) title: String,
    pub(super) detail: String,
    pub(super) connections: bool,
    pub(super) warning: bool,
}
impl RemoteNotice {
    const CONNECTIONS_HINT: &'static str =
        "Open Settings → Connections and reconnect to check access.";
    fn pending() -> Self {
        Self {
            title: "A remote command needs confirmation".into(),
            detail: "Retry sends it again with its original command ID.".into(),
            connections: false,
            warning: true,
        }
    }
    /// Splits a host error into a heading and its detail; the Settings hint
    /// becomes a button instead of trailing text.
    pub(super) fn from_error(error: &str, rejected: bool) -> Self {
        let trimmed = error.trim();
        let connections = trimmed.contains(Self::CONNECTIONS_HINT);
        let detail = trimmed.replace(Self::CONNECTIONS_HINT, "");
        let detail = detail.trim().trim_end_matches('.').trim();
        let (title, detail) = if let Some(rest) = detail.strip_prefix("SSH connection failed:") {
            ("Can't reach the remote machine", rest.trim())
        } else if rejected {
            ("The host didn't accept this message", detail)
        } else {
            ("Remote session error", detail)
        };
        Self {
            title: title.into(),
            detail: detail.to_owned(),
            connections,
            warning: false,
        }
    }
}
impl Conversation {
    pub(crate) fn is_remote(&self) -> bool {
        self.summary.cwd.starts_with("remote://")
    }
    /// Whether this remote session runs on a host that owns orchestration
    /// autonomously (`sessions.orchestration`).
    pub(crate) fn has_host_orchestration(&self) -> bool {
        self.is_remote()
            && self
                .remote_state
                .capabilities
                .contains(monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY)
    }
    /// Whether this remote session's host advertises full Wave 3 orchestration
    /// parity (`sessions.orchestration.v2`).
    pub(crate) fn supports_remote_orchestration_v2(&self) -> bool {
        self.is_remote()
            && self
                .remote_state
                .capabilities
                .contains(monocode_core::remote::protocol::HOST_ORCHESTRATION_V2_CAPABILITY)
    }
    /// Whether this remote orchestrator thread is connected to an older host
    /// missing `sessions.orchestration.v2` and should recommend updating the host.
    pub(crate) fn remote_orchestration_needs_upgrade(&self) -> bool {
        self.is_remote()
            && self.remote_state.online
            && !self.remote_state.capabilities.is_empty()
            && !self.supports_remote_orchestration_v2()
            && (self.settings.orchestrator || self.settings.orchestrator_enabled)
    }
    /// Whether the running turn takes a message now. A remote one does when its
    /// host lists the provider under `steerProviders`; otherwise the message
    /// waits in the queue until the turn ends.
    pub(crate) fn turn_takes_steer(&self) -> bool {
        if self.is_remote() {
            self.remote_state.capabilities.contains("sessions.steer")
                && self
                    .remote_state
                    .steer_providers
                    .contains(&self.summary.provider)
        } else {
            Kind::from_id(&self.summary.provider).can_steer()
        }
    }
    /// Snapshot this remote conversation's host capabilities, steerable
    /// providers and online state, so a newly started remote agent on the same
    /// machine can inherit them before its own `refresh_remote_snapshot` runs.
    pub(crate) fn remote_capabilities(
        &self,
    ) -> (
        std::collections::HashSet<String>,
        std::collections::HashSet<String>,
        bool,
    ) {
        (
            self.remote_state.capabilities.clone(),
            self.remote_state.steer_providers.clone(),
            self.remote_state.online,
        )
    }
    /// Seed host capabilities and steerable providers from another session on
    /// the same remote machine (such as an orchestrator lead starting a worker),
    /// enabling Turn 1 steering before `refresh_remote_snapshot` populates them.
    pub(crate) fn seed_remote_capabilities(
        &mut self,
        capabilities: std::collections::HashSet<String>,
        steer_providers: std::collections::HashSet<String>,
        online: bool,
    ) {
        if !self.is_remote() {
            return;
        }
        if self.remote_state.capabilities.is_empty() {
            self.remote_state.capabilities = capabilities;
        }
        if self.remote_state.steer_providers.is_empty() {
            self.remote_state.steer_providers = steer_providers;
        }
        if online {
            self.remote_state.online = true;
        }
    }
    pub(crate) fn remote_connection_error(&mut self, error: &str, cx: &mut Context<Self>) {
        if self.is_remote() && !self.busy {
            self.remote_state.online = false;
            self.remote_state.error = Some(error.into());
            self.status = error.into();
            cx.notify();
        }
    }
    pub(super) fn load_remote(&mut self, cx: &mut Context<Self>) {
        if self.remote_state.clock.is_none() && !cfg!(test) {
            self.remote_state.clock = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor()
                        .timer(std::time::Duration::from_secs(3))
                        .await;
                    if this
                        .update(cx, |this, cx| {
                            // Live turns have their own 750 ms sync and control loop.
                            if !this.busy && !this.stopping && !this.history_unloaded {
                                this.refresh_remote_snapshot(cx);
                            }
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            }));
        }
        if !self.loaded || self.history_unloaded {
            self.refresh_remote_snapshot(cx);
        } else if !self.busy
            && self
                .remote_state
                .last_refresh
                .is_none_or(|at| at.elapsed() >= std::time::Duration::from_secs(1))
        {
            // Opening a loaded conversation shows what changed since its last
            // background refresh instead of waiting up to three seconds.
            self.refresh_remote_snapshot(cx);
        }
    }
    /// Refreshes this idle remote conversation in response to a live host SSE
    /// event. When `force_when_unloaded` is true (e.g. a running turn or a
    /// pending approval/question), evicted `history_unloaded` views reload too.
    pub(crate) fn refresh_remote_from_event(
        &mut self,
        force_when_unloaded: bool,
        cx: &mut Context<Self>,
    ) {
        if !self.is_remote() || self.busy || self.stopping {
            return;
        }
        if !force_when_unloaded && self.history_unloaded {
            return;
        }
        self.refresh_remote_snapshot(cx);
    }
    #[cfg(test)]
    pub(crate) fn test_set_history_unloaded(&mut self, unloaded: bool) {
        self.history_unloaded = unloaded;
    }
    pub(super) fn refresh_remote_snapshot(&mut self, cx: &mut Context<Self>) {
        let initial = !self.loaded || self.history_unloaded;
        if self.remote_state.refreshing {
            // The running refresh read the old state; reload once it lands.
            self.remote_state.reload_wanted |= initial;
            return;
        }
        if self.busy || self.stopping {
            return;
        }
        self.remote_state.refreshing = true;
        self.remote_state.last_refresh = Some(std::time::Instant::now());
        let retry = std::mem::take(&mut self.remote_state.retry_dial);
        if initial {
            self.loading = true;
        }
        // A turn launched before this refresh lands owns the conversation's
        // state: its outbox, status and rows are newer than what this reads.
        let generation = self.submission_generation;
        let store = self.store.clone();
        let id = self.summary.id;
        let known = self.remote_state.snapshot.clone();
        if self.remote_state.client.is_none() {
            self.remote_state.client = monocode_core::remote::default_connections().ok();
        }
        let client = self.remote_state.client.clone();
        let work = cx.background_executor().spawn(async move {
            let (mut remote, mut settings) = {
                let store = locked(&store)?;
                (
                    store
                        .remote_session(id)?
                        .ok_or("Remote session no longer exists")?,
                    store.agent_settings(id)?.unwrap_or_default(),
                )
            };
            let client = client.ok_or("Remote connections are unavailable")?;
            let machine = remote.machine(&client)?;
            if retry {
                client.retry_machine(&machine.id);
            }
            // A recent descriptor is reused; a later one keeps capabilities
            // current after the host is updated.
            let (descriptor, snapshot) = std::thread::scope(|scope| {
                let described = scope.spawn(|| {
                    client.describe(
                        &machine.id,
                        std::time::Duration::from_secs(if initial { 30 } else { 60 }),
                    )
                });
                let snapshot = remote
                    .session_id
                    .as_deref()
                    .map(|session| client.load_session(&machine.id, session, known.as_deref()))
                    .transpose();
                let described = described
                    .join()
                    .unwrap_or_else(|_| Err("Remote host check failed".into()));
                (described, snapshot)
            });
            let descriptor = if initial {
                Some(descriptor?)
            } else {
                descriptor.ok()
            };
            let snapshot = snapshot?;
            if let Some(snapshot) = snapshot.as_ref() {
                let store = locked(&store)?;
                let summary = store.register_remote_summary(&remote.project, snapshot)?;
                remote = store
                    .remote_session(summary.id)?
                    .ok_or("Remote session identity is missing")?;
                settings = store.agent_settings(summary.id)?.unwrap_or_default();
            }
            let changed = initial
                || known.as_ref().map(|s| &s["revision"])
                    != snapshot.as_ref().map(|s| &s["revision"]);
            let history = if changed {
                let qualified = snapshot.as_ref().map(|snapshot| {
                    let mut snapshot = snapshot.clone();
                    if let Some(id) = remote.session_id.as_deref() {
                        monocode_core::remote::attachments::qualify_snapshot(
                            &mut snapshot,
                            &remote.project.environment_id,
                            id,
                        );
                    }
                    snapshot
                });
                let (history, turns) = qualified
                    .as_ref()
                    .map(monocode_core::store::Store::project_remote_history)
                    .transpose()?
                    .unwrap_or_default();
                Some((
                    crate::transcript::PreparedHistory::new(history.rows, false),
                    turns,
                ))
            } else {
                None
            };
            Ok::<_, String>((remote, settings, snapshot, history, descriptor, machine.id))
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.remote_state.refreshing = false;
                let reload = std::mem::take(&mut this.remote_state.reload_wanted);
                if initial {
                    this.loading = false;
                }
                match result {
                    Ok((remote, settings, snapshot, history, descriptor, machine)) => {
                        this.remote_state.retry_dial = false;
                        this.remote_state.retrying = false;
                        this.remote_state.online = true;
                        this.remote_state.detached = false;
                        this.remote_state.machine = Some(machine);
                        if let Some(descriptor) = descriptor {
                            this.apply_remote_descriptor(&descriptor);
                        }
                        let snapshot = snapshot.map(Arc::new);
                        if this.busy || this.stopping || this.submission_generation != generation {
                            // Its run started from this state and keeps it.
                            if let Some(snapshot) = snapshot {
                                this.stash_remote_snapshot(snapshot, cx);
                            }
                            cx.notify();
                            return;
                        }
                        if this.history_unloaded && history.is_none() {
                            // The view released its rows while this ran; a
                            // reload restores them from the kept copy.
                            if let Some(snapshot) = snapshot {
                                this.stash_remote_snapshot(snapshot, cx);
                            }
                            if reload {
                                this.refresh_remote_snapshot(cx);
                            }
                            cx.notify();
                            return;
                        }
                        this.remote_state.orchestration = remote.orchestration.clone();
                        if let Some(enabled) = remote
                            .orchestration
                            .as_ref()
                            .and_then(|o| o["enabled"].as_bool())
                        {
                            this.settings.orchestrator_enabled = enabled;
                        }
                        this.remote_state.error = remote
                            .rejected
                            .as_ref()
                            .and_then(|rejected| rejected["error"].as_str().map(str::to_owned));
                        this.remote_state.rejected = remote.rejected;
                        this.remote_state.pending = !remote.outbox.is_empty()
                            || this.remote_state.legacy_recovery_error().is_some();
                        this.summary = remote.summary;
                        let update_settings = settings.revision > this.settings.revision
                            || (initial && settings.revision >= this.settings.revision);
                        if update_settings || history.is_some() {
                            let existing_transcript_turns = this.transcript.read(cx).window_turns();
                            let existing_settings_turns = this.settings.turns.clone();
                            if update_settings {
                                this.settings = settings;
                                preserve_turn_output_rates(
                                    &mut this.settings.turns,
                                    &[&existing_transcript_turns, &existing_settings_turns],
                                );
                                this.model = this.settings.model.clone();
                            }
                            if let Some((history, mut turns)) = history {
                                let sources = [
                                    &existing_transcript_turns,
                                    &existing_settings_turns,
                                    &this.settings.turns,
                                ];
                                preserve_turn_output_rates(&mut turns, &sources);
                                for source in sources {
                                    for (&turn, old) in source {
                                        let same_prompt = match (
                                            old.started_at,
                                            history.turn_prompt_sent_at(turn),
                                        ) {
                                            (Some(a), Some(b)) => a == b,
                                            _ => true,
                                        };
                                        if !turns.contains_key(&turn)
                                            && history.has_turn(turn)
                                            && same_prompt
                                            && let Some(rate) = old
                                                .output_rate
                                                .and_then(monocode_core::speed::valid_rate)
                                        {
                                            let mut preserved = old.clone();
                                            preserved.output_rate = Some(rate);
                                            turns.insert(turn, preserved);
                                        }
                                    }
                                }
                                this.settings.turns = turns.clone();
                                this.transcript.update(cx, |view, cx| {
                                    view.set_turns(turns);
                                    view.install_prepared_history(history, cx);
                                });
                            }
                        }
                        this.loaded = true;
                        this.history_unloaded = false;
                        this.status = "Ready".into();
                        let running = snapshot.as_ref().is_some_and(|s| s["status"] == "running");
                        if let Some(snapshot) = &snapshot {
                            this.context = snapshot["session"]
                                .get("context")
                                .cloned()
                                .and_then(|context| serde_json::from_value(context).ok());
                            if let Some(title) = snapshot["session"]["title"].as_str() {
                                this.summary.title = title.into();
                            }
                            this.summary.provider_id = snapshot["session"]["providerSessionId"]
                                .as_str()
                                .map(str::to_owned);
                            this.summary.has_messages = snapshot["session"]["blocks"]
                                .as_array()
                                .is_some_and(|b| !b.is_empty());
                            this.install_remote_draft(snapshot, cx);
                            this.install_remote_plans(snapshot, cx);
                        }
                        this.remote_state.snapshot = snapshot;
                        if reload && this.history_unloaded {
                            this.refresh_remote_snapshot(cx);
                        }
                        if initial {
                            this.refresh_catalog(cx);
                            this.refresh_git(cx);
                        }
                        if let Some((row, query)) = this.pending_search.take() {
                            this.reveal_search(row, query, cx);
                        }
                        if running && !this.busy && !this.stopping {
                            this.settings.remote_action = Some(json!({"type":"attach"}));
                            this.launch_prompt(String::new(), cx);
                        } else {
                            if initial && this.summary.work_item.is_none() {
                                this.link_created_pull_requests(cx);
                            }
                            this.run_history_actions(cx);
                        }
                    }
                    Err(error) => {
                        this.remote_connection_error(&error, cx);
                        if this.remote_state.retry_dial {
                            // Retry came while a refresh that predates it ran.
                            this.refresh_remote_snapshot(cx);
                        } else {
                            this.remote_state.retrying = false;
                        }
                    }
                }
                cx.emit(SessionChanged);
                cx.notify();
            });
        })
        .detach();
    }
    fn apply_remote_descriptor(&mut self, descriptor: &Value) {
        let strings = |key: &str| {
            descriptor[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect::<std::collections::HashSet<_>>()
        };
        if descriptor["capabilities"].is_array() {
            self.remote_state.capabilities = strings("capabilities");
            self.remote_state.steer_providers = strings("steerProviders");
        }
    }
    /// Hands the host transcript to the connection's bounded cache, so the
    /// next load of this session fetches only what changed.
    fn stash_remote_snapshot(&self, snapshot: Arc<Value>, cx: &mut Context<Self>) {
        let (Some(client), Some(machine)) = (
            self.remote_state.client.clone(),
            self.remote_state.machine.clone(),
        ) else {
            return;
        };
        let Some(session) = snapshot["session"]["id"].as_str().map(str::to_owned) else {
            return;
        };
        cx.background_executor()
            .spawn(async move { client.remember_snapshot(&machine, &session, snapshot) })
            .detach();
    }
    /// The conversation's transcript copy and its machine, for a run that
    /// starts now: it seeds the connection's cache so the run's first sync
    /// asks only for what changed.
    pub(super) fn take_remote_seed(&mut self) -> Option<(String, Arc<Value>)> {
        let machine = self.remote_state.machine.clone()?;
        Some((machine, self.remote_state.snapshot.take()?))
    }
    fn install_remote_draft(&mut self, snapshot: &Value, cx: &mut Context<Self>) {
        let draft = snapshot["session"]["blocks"]
            .as_array()
            .and_then(|blocks| blocks.iter().find(|b| b["draft"] == true))
            .map(|block| monocode_core::follow_up::Message {
                id: block["id"].as_str().unwrap_or("").into(),
                text: block["text"].as_str().unwrap_or("").into(),
                at: self.transcript.read(cx).source_rows().len(),
                ..Default::default()
            });
        self.follow_ups.state.draft = draft.clone();
        self.transcript
            .update(cx, |view, cx| view.set_saved_draft(draft, cx));
    }
    pub(super) fn remote_send_guard(&mut self, cx: &mut Context<Self>) -> bool {
        let error = if !self.loaded {
            Some("Wait for this remote conversation to load.")
        } else if !self.remote_state.online {
            Some("The machine is offline. Reconnect in Settings → Connections, then Retry.")
        } else if self.remote_state.pending && !self.busy {
            // A running turn takes the message into its queue; its observer
            // sends any command still waiting for a receipt first.
            Some(self.remote_state.legacy_recovery_error().unwrap_or(
                "A remote command needs confirmation. Choose Retry before sending another message.",
            ))
        } else if self.stopping {
            Some("Wait for this remote turn to stop before sending another message.")
        } else {
            None
        };
        if let Some(error) = error {
            self.status = error.into();
            cx.notify();
            return true;
        }
        if self.settings.new_worktree && self.settings.worktree_cwd.is_none() {
            if !self.preparing_worktree {
                self.prepare_worktree(cx);
            }
            return true;
        }
        if !self.attachments.is_empty()
            && !self
                .remote_state
                .capabilities
                .contains("attachments.upload")
        {
            self.status =
                "Update MonoCode Host in Connections settings to send attachments.".into();
            cx.notify();
            return true;
        }
        if self.settings.plan && !self.remote_state.capabilities.contains("sessions.plan") {
            self.status = "Update MonoCode Host in Connections settings to use Plan mode.".into();
            cx.notify();
            return true;
        }
        if self.draft_active(cx) && !self.remote_state.capabilities.contains("sessions.draft") {
            self.status = "Update MonoCode Host in Connections settings to save drafts.".into();
            cx.notify();
            return true;
        }
        let text = self.input.read(cx).content.trim();
        if text == "/compact" {
            self.input
                .update(cx, |input, cx| input.set_text(String::new(), cx));
            self.launch_prompt("/compact".into(), cx);
            return true;
        }
        if text.starts_with('/')
            && !["/plan", "/draft", "/orchestrator"]
                .iter()
                .any(|command| text == *command || text.starts_with(&format!("{command} ")))
        {
            self.status =
                "Only /plan, /orchestrator, /compact and saved drafts are supported by this remote host."
                    .into();
            cx.notify();
            return true;
        }
        // A remote lead's agents run on its machine; Operator stays local.
        if self.settings.operator {
            self.status = "Operator is not available on remote projects.".into();
            cx.notify();
            return true;
        }
        let orchestrating = self.settings.orchestrator
            || text == "/orchestrator"
            || text.starts_with("/orchestrator ");
        if orchestrating
            && !self
                .remote_state
                .capabilities
                .contains(monocode_core::remote::protocol::HOST_APP_ACCESS_CAPABILITY)
            && !self
                .remote_state
                .capabilities
                .contains(monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY)
        {
            self.status =
                "Update MonoCode Host in Connections settings to use Orchestrator on this machine."
                    .into();
            cx.notify();
            return true;
        }
        false
    }
    pub(super) fn remote_draft_action(&mut self, send: bool, cx: &mut Context<Self>) {
        if self.busy || self.stopping || self.remote_state.pending || !self.remote_state.online {
            return;
        }
        let Some(draft) = self.follow_ups.state.draft.as_ref() else {
            return;
        };
        let prompt = if send {
            draft.text.clone()
        } else {
            String::new()
        };
        self.settings.remote_action = Some(if send {
            json!({"type":"send","draftBlockId":draft.id,"intent":"default"})
        } else {
            json!({"type":"removeDraft","draftBlockId":draft.id})
        });
        self.launch_prompt(prompt, cx);
    }
    pub(super) fn remote_save_draft(&mut self, cx: &mut Context<Self>) {
        if self.remote_send_guard(cx) {
            return;
        }
        let raw = self.input.read(cx).content.to_string();
        let prompt = monocode_core::composer::consume_command(&raw, "draft")
            .unwrap_or(&raw)
            .to_owned();
        if prompt.trim().is_empty() && self.attachments.is_empty() {
            return;
        }
        self.input
            .update(cx, |input, cx| input.set_text(String::new(), cx));
        self.follow_ups.draft_selected = false;
        self.settings.remote_action = Some(json!({"type":"draft"}));
        self.launch_prompt(prompt, cx);
    }
    /// Whether the remote card under the composer is showing, so the
    /// footer status doesn't repeat its message.
    pub(super) fn remote_notice_shown(&self) -> bool {
        self.is_remote()
            && !self.busy
            && (self.remote_state.error.is_some()
                || self.remote_state.pending
                || self.remote_orchestration_needs_upgrade())
    }
    pub(super) fn remote_notice(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.remote_notice_shown() {
            return None;
        }
        let legacy = self.remote_state.legacy_recovery_error();
        let rejected = self.remote_state.rejected.is_some();
        let outdated_orch = legacy.is_none()
            && !self.remote_state.pending
            && self.remote_state.error.is_none()
            && self.remote_orchestration_needs_upgrade();
        let notice = if let Some(error) = legacy {
            RemoteNotice::from_error(error, false)
        } else if self.remote_state.pending {
            RemoteNotice::pending()
        } else if outdated_orch {
            RemoteNotice {
                title: "Update MonoCode Host for full Orchestrator support".into(),
                detail: "This host is running an older orchestration runtime. Update it in Settings → Connections for live events, MCP tools, and read-only worker support.".into(),
                connections: true,
                warning: true,
            }
        } else {
            RemoteNotice::from_error(
                self.remote_state.error.as_deref().unwrap_or_default(),
                rejected,
            )
        };
        let accent = if notice.warning { AMBER_400 } else { 0xf43f5e };
        let retrying = self.remote_state.retrying && !rejected && !self.remote_state.pending;
        let action = if rejected {
            "Restore message"
        } else if retrying {
            "Retrying…"
        } else {
            "Retry"
        };
        Some(
            div()
                .id("remote-notice")
                .debug_selector(|| "remote-notice".into())
                .role(Role::Alert)
                .aria_label(format!("{}. {}", notice.title, notice.detail))
                .mx_2()
                .mt_2()
                .px_3()
                .py(px(10.))
                .rounded_lg()
                .border_1()
                .border_color(tint(accent, 0.28))
                .bg(tint(accent, 0.07))
                .flex()
                .items_center()
                .gap(px(10.))
                .child(icon("circle-alert", 15.).text_color(tint(accent, 0.9)))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.))
                        .child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .text_color(content(0.92))
                                .child(notice.title),
                        )
                        .when(!notice.detail.is_empty(), |d| {
                            d.child(
                                div()
                                    .text_size(px(11.5))
                                    .line_height(px(17.))
                                    .text_color(content(0.55))
                                    .child(notice.detail),
                            )
                        }),
                )
                .child(
                    div()
                        .flex()
                        .flex_shrink_0()
                        .items_center()
                        .gap_1p5()
                        .when(notice.connections, |d| {
                            d.child(
                                crate::settings::widgets::secondary_button(
                                    "remote-open-connections",
                                    "Open Connections settings",
                                    false,
                                    false,
                                )
                                .debug_selector(|| "remote-open-connections".into())
                                .child("Connections")
                                .on_click(|_, window, cx| {
                                    window.dispatch_action(
                                        Box::new(crate::shell::OpenConnections),
                                        cx,
                                    );
                                }),
                            )
                        })
                        .when(legacy.is_none() && !outdated_orch, |d| {
                            d.child(
                                crate::settings::widgets::secondary_button(
                                    "remote-retry",
                                    action,
                                    false,
                                    retrying,
                                )
                                .debug_selector(|| "remote-retry".into())
                                .child(action)
                                .when(!retrying, |button| {
                                    button.on_click(cx.listener(|this, _, _, cx| {
                                        if this.remote_state.rejected.is_some() {
                                            this.restore_remote_message(cx);
                                        } else {
                                            this.retry_remote(cx);
                                        }
                                    }))
                                }),
                            )
                        }),
                )
                .into_any_element(),
        )
    }
    fn retry_remote(&mut self, cx: &mut Context<Self>) {
        if let Some(error) = self.remote_state.legacy_recovery_error() {
            self.status = error.to_owned();
            cx.notify();
            return;
        }
        if self.busy || self.stopping {
            return;
        }
        if self.remote_state.pending {
            self.settings.remote_action = Some(json!({"type": "retry"}));
            self.launch_prompt(String::new(), cx);
        } else {
            self.remote_state.retry_dial = true;
            self.remote_state.retrying = true;
            self.refresh_remote_snapshot(cx);
            cx.notify();
        }
    }
    /// Releases the transcript with the view's rows, keeping a bounded copy
    /// in the connection so reopening asks the host only for what changed.
    pub(super) fn release_remote_snapshot(&mut self, cx: &mut Context<Self>) {
        if let Some(snapshot) = self.remote_state.snapshot.take() {
            self.stash_remote_snapshot(snapshot, cx);
        }
    }
    fn restore_remote_message(&mut self, cx: &mut Context<Self>) {
        if let Some(error) = self.remote_state.legacy_recovery_error() {
            self.status = error.to_owned();
            cx.notify();
            return;
        }
        if !self.input.read(cx).content.trim().is_empty() || !self.attachments.is_empty() {
            self.status = "Clear the composer before restoring the rejected message.".into();
            cx.notify();
            return;
        }
        if let Some(rejected) = self.remote_state.rejected.as_ref() {
            let message = rejected["commands"]
                .as_array()
                .into_iter()
                .flatten()
                .rev()
                .find(|command| {
                    matches!(command["type"].as_str(), Some("send" | "draft" | "compact"))
                });
            if let Some(message) = message {
                let text = if message["type"] == "compact" {
                    "/compact"
                } else {
                    message["text"].as_str().unwrap_or("")
                };
                self.input
                    .update(cx, |input, cx| input.set_text(text.to_owned(), cx));
                self.attachments = rejected["uploads"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|upload| upload["path"].as_str().map(std::path::PathBuf::from))
                    .collect();
            }
        }
        cx.notify();
    }
}

#[cfg(test)]
#[path = "remote_tests.rs"]
mod tests;
