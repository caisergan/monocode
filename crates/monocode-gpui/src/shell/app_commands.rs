//! Operator's project actions. Monos share the launch/request helpers but keep
//! their own project grants, visibility preference and completion bookkeeping.
use super::*;
use monocode_core::{
    agent::Settings,
    app_access as app,
    mono::bridge::{Call, Server},
};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

type Placement = Option<(i64, Edge)>;
enum Effect {
    None,
    Start(Box<(Session, Settings, bool, bool, Placement)>),
    Groups(String, monocode_core::session_groups::Groups),
    Archive(i64),
}
impl Shell {
    pub(super) fn init_app_bridge(&mut self, cx: &mut Context<Self>) {
        if cx.is_test() {
            return;
        }
        match Server::start() {
            Ok((server, calls)) => {
                // Agents of remote turns reach the app through this bridge too.
                monocode_core::mono::bridge::set_remote_relay(&server);
                self.app_bridge = Some(server);
                cx.spawn(async move |this, cx| {
                    while let Ok(call) = calls.recv().await {
                        if this
                            .update_in(cx, |this, window, cx| {
                                this.handle_app_call(call, window, cx)
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                })
                .detach();
            }
            Err(error) => self.error = Some(format!("Operator app access: {error}")),
        }
    }
    pub(super) fn finish_app_call(
        &mut self,
        call: Call,
        result: Result<Value, String>,
        cx: &mut Context<Self>,
    ) {
        if !mutating(&call.action) {
            self.app_pending
                .remove(&(call.session, call.request_id.clone()));
            let _ = call.reply.send(result);
            return;
        }
        let fingerprint = app::fingerprint(&call.action, &call.input);
        if self.app_results.len() >= 256
            && let Some(key) = self.app_results.keys().next().cloned()
        {
            self.app_results.remove(&key);
        }
        self.app_results.insert(
            (call.session, call.request_id.clone()),
            (fingerprint.clone(), result.clone()),
        );
        let store = self.store.clone();
        let key = app::receipt_key(call.session, &call.request_id);
        let receipt = json!([fingerprint, result]).to_string();
        // A successful reply is sent only after its receipt reaches durable storage.
        let saved = cx
            .background_executor()
            .spawn(async move { locked(&store)?.save_setting(&key, &receipt) });
        cx.spawn(async move |this, cx| {
            let saved = saved.await;
            let _ = this.update(cx, |this, _| {
                this.app_pending
                    .remove(&(call.session, call.request_id.clone()));
            });
            let _ = call.reply.send(saved.and(result));
        })
        .detach();
    }
    fn app_background<F>(&mut self, call: Call, work: F, cx: &mut Context<Self>)
    where
        F: FnOnce(Database) -> Result<(Value, Effect), String> + Send + 'static,
    {
        let store = self.store.clone();
        let work = cx.background_executor().spawn(async move { work(store) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let result = result.map(|(value, effect)| {
                    match effect {
                        Effect::None => (),
                        Effect::Start(start) => {
                            let (summary, settings, draft, reveal, placement) = *start;
                            let id = summary.id;
                            this.draft_sessions.insert(id);
                            this.sidebar_hidden_sessions.remove(&id);
                            this.session_worktrees
                                .insert(id, settings.worktree_cwd.clone());
                            this.add(summary, cx);
                            this.started_by.insert(id, call.session);
                            if let Some(view) = this.sessions.get(&id) {
                                view.update(cx, |v, cx| v.install_app_launch(settings, !draft, cx));
                            }
                            this.app_place_launch(id, placement, reveal, window, cx);
                        }
                        Effect::Groups(project, groups) => {
                            this.groups.insert(project, groups);
                        }
                        Effect::Archive(id) => {
                            if let Some(summary) = this.session_summaries.get_mut(&id) {
                                summary.archived = true;
                            }
                            if let Some(view) = this.sessions.get(&id) {
                                view.update(cx, |v, _| v.summary.archived = true);
                            }
                            this.refresh_session_mark(id, cx);
                            if this.workspace.tab_of(id).is_some() {
                                this.close_pane_for_app(id, window, cx);
                            }
                        }
                    }
                    this.invalidate_chrome(cx);
                    cx.notify();
                    value
                });
                this.finish_app_call(call, result, cx);
            });
        })
        .detach();
    }
    fn authorize_app_call(&self, call: &Call, cx: &App) -> Result<(), String> {
        // Master reaches sessions only through its own actions, which keep it
        // inside the user's plan; nothing else may use them.
        if call.action.starts_with("master.") {
            return self.authorize_master_call(call);
        }
        if self.is_master_session(call.session) {
            return Err(
                "Master reaches sessions through master.* actions only; run master.help".into(),
            );
        }
        let agents = call.action.starts_with("agents.");
        if agents {
            monocode_core::orchestration::validate(&call.action, &call.input)?;
        } else {
            app::validate_operator(&call.action, &call.input)?;
        }
        if call.request_id.is_empty()
            || call.request_id.len() > 128
            || !call
                .request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("request ID must use letters, digits, underscores or hyphens".into());
        }
        let caller = self
            .sessions
            .get(&call.session)
            .map(|v| v.read(cx))
            .ok_or("Operator is not enabled for this thread.")?;
        if self.orchestration_worker(call.session) {
            return Err(
                "Agents cannot use MonoCode app actions or start agents of their own; report back to your lead instead."
                    .into(),
            );
        }
        // Any thread may hand work to agents when the user asks (its first
        // agents.start makes it their lead) and inspect local projects,
        // sessions, notes, folders, models and worktrees. Mutating session,
        // folder, note and worktree actions still require Operator/Orchestrator.
        let open_action = (agents
            || matches!(
                call.action.as_str(),
                "projects.list"
                    | "models.list"
                    | "worktrees.list"
                    | "sessions.list"
                    | "sessions.search"
                    | "sessions.read"
                    | "folders.list"
                    | "notes.list"
                    | "notes.read"
            ))
            && !self
                .monos
                .as_ref()
                .is_some_and(|m| m.read(cx).is_mono_session(call.session));
        if !open_action && !caller.settings.operator_enabled && !caller.settings.orchestrator_enabled
        {
            return Err("Operator is not enabled for this thread.".into());
        }
        // A remote turn's agent reaches its agents and what briefing them
        // needs; the user's other sessions and Operator stay local.
        if caller.summary.cwd.starts_with("remote://")
            && !monocode_core::orchestration::remote_app_action(&call.action)
        {
            return Err(format!(
                "{} is available only in local projects; on this machine use agents.*, models.list and worktrees.* (run app help)",
                call.action
            ));
        }
        if !caller.summary.cwd.starts_with("remote://")
            && let Some(project) = call.input.get("project").and_then(Value::as_str)
        {
            self.resolve_local_project(project, &caller.summary.cwd, cx)?;
        }
        if (caller.app_read_only
            || caller.settings.plan
            || caller.settings.access == monocode_core::agent::AccessMode::ReadOnly)
            && !monocode_core::mono::bridge::is_read_only_app_action(&call.action)
        {
            return Err("This thread's access policy allows read-only app actions.".into());
        }
        Ok(())
    }
    pub(super) fn handle_app_call(
        &mut self,
        call: Call,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // The local CLI prints help itself; a remote host's CLI asks here.
        if call.action == "help" {
            let _ = call.reply.send(self.app_help(&call, cx));
            return;
        }
        if let Err(error) = self.authorize_app_call(&call, cx) {
            let _ = call.reply.send(Err(error));
            return;
        }
        let key = (call.session, call.request_id.clone());
        let fingerprint = app::fingerprint(&call.action, &call.input);
        if let Some((hash, result)) = self.app_results.get(&key) {
            let _ = call.reply.send(if *hash == fingerprint {
                result.clone()
            } else {
                Err("Request ID was already used with different input".into())
            });
            return;
        }
        if !self.app_pending.insert(key) {
            let _ = call.reply.send(Err(
                "Request is still running; retry with the same request ID.".into(),
            ));
            return;
        }
        if !mutating(&call.action) {
            self.dispatch_app_call(call, window, cx);
            return;
        }
        let receipt_key = app::receipt_key(call.session, &call.request_id);
        let store = self.store.clone();
        let work = cx.background_executor().spawn(async move {
            locked(&store)?
                .setting(&receipt_key)?
                .map(|raw| {
                    serde_json::from_str::<(String, Result<Value, String>)>(&raw)
                        .map_err(|e| e.to_string())
                })
                .transpose()
        });
        cx.spawn(async move |this, cx| {
            let saved = work.await;
            let _ = this.update_in(cx, |this, window, cx| match saved {
                Ok(Some((hash, result))) => {
                    this.app_pending
                        .remove(&(call.session, call.request_id.clone()));
                    let _ = call.reply.send(if hash == fingerprint {
                        result
                    } else {
                        Err("Request ID was already used with different input".into())
                    });
                }
                Ok(None) => this.dispatch_app_call(call, window, cx),
                Err(error) => this.finish_app_call(call, Err(error), cx),
            });
        })
        .detach();
        let _ = window;
    }
    fn app_help(&self, call: &Call, cx: &App) -> Result<Value, String> {
        let caller = self
            .sessions
            .get(&call.session)
            .map(|v| v.read(cx))
            .ok_or("MonoCode app access is not available in this session")?;
        if self.orchestration_worker(call.session) {
            return Err(
                "Agents cannot use MonoCode app actions; report back to your lead instead.".into(),
            );
        }
        let remote = caller.summary.cwd.starts_with("remote://");
        Ok(json!({"help": match call.input["topic"].as_str() {
            Some("agents") if remote => monocode_core::orchestration::REMOTE_HELP,
            Some("agents") => monocode_core::orchestration::HELP,
            _ if remote => monocode_core::orchestration::REMOTE_APP_HELP,
            _ => monocode_core::mono::bridge::HELP,
        }}))
    }
    fn visible_project_session(&self, id: i64, cx: &App) -> bool {
        let Some(summary) = self.session_summaries.get(&id) else {
            return false;
        };
        !summary.cwd.starts_with("remote://")
            && !self
                .monos
                .as_ref()
                .is_some_and(|m| m.read(cx).is_mono_session(id) || m.read(cx).hidden_session(id))
            && !self.orchestration_worker(id)
            && !self.is_master_session(id)
    }
    /// Local projects known to MonoCode: workspace projects plus any local
    /// project with visible sessions, excluding `~` and `remote://`.
    fn local_app_projects(&self, caller_project: &str, cx: &App) -> Vec<String> {
        let mut projects = Vec::new();
        let mut seen = HashSet::new();
        let mut push = |path: &str| {
            if path.is_empty() || path == "~" || path.starts_with("remote://") {
                return;
            }
            let key = monocode_core::files::path_key(path);
            if seen.insert(key) {
                projects.push(path.to_owned());
            }
        };
        for path in &self.workspace.projects {
            push(path);
        }
        push(caller_project);
        for &id in &self.order {
            if self.visible_project_session(id, cx) {
                push(&self.session_metadata(id, cx).summary.cwd);
            }
        }
        projects
    }
    /// Resolve `given` (full path or unique project folder name) against local
    /// MonoCode projects.
    fn resolve_local_project(
        &self,
        given: &str,
        caller_project: &str,
        cx: &App,
    ) -> Result<String, String> {
        let given = given.trim();
        if given.is_empty() {
            return Err("project cannot be empty".into());
        }
        let projects = self.local_app_projects(caller_project, cx);
        let key = monocode_core::files::path_key(given);
        if let Some(path) = projects
            .iter()
            .find(|p| monocode_core::files::path_key(p) == key)
        {
            return Ok(path.clone());
        }
        if !caller_project.starts_with("remote://")
            && monocode_core::files::path_key(caller_project) == key
        {
            return Ok(caller_project.to_owned());
        }
        let named: Vec<&String> = projects
            .iter()
            .filter(|p| monocode_core::search::project_name(p) == given)
            .collect();
        match named.as_slice() {
            [one] => Ok((*one).clone()),
            [] => Err(format!(
                "{given} is not a local project in MonoCode; run projects.list"
            )),
            _ => Err(format!("Several projects are named {given}; pass its path")),
        }
    }
    /// Resolve a session ID (numeric handle, persisted MonoCode UUID, or
    /// harness/provider session ID), preferring visible project sessions and
    /// `preferred_project` when disambiguating provider IDs.
    fn resolve_app_session_id(
        &self,
        input: &Value,
        key: &str,
        preferred_project: Option<&str>,
        cx: &App,
    ) -> Result<i64, String> {
        match input.get(key) {
            Some(Value::String(raw)) => {
                let raw = raw.trim();
                if raw.is_empty() {
                    return Err(format!("Provide {key}"));
                }
                let resolved = locked(&self.store)?.resolve_session_id_for(raw, preferred_project);
                if let Ok(id) = resolved
                    && self.visible_project_session(id, cx)
                {
                    return Ok(id);
                }
                // Also match live/in-memory harness session IDs on visible
                // project sessions so newly bound provider IDs resolve right
                // away and hidden sessions never shadow regular ones.
                let preferred_key = preferred_project.map(monocode_core::files::path_key);
                let mut matches: Vec<(bool, u64, i64)> = self
                    .session_summaries
                    .keys()
                    .copied()
                    .filter(|&id| self.visible_project_session(id, cx))
                    .filter_map(|id| {
                        let summary = self.session_metadata(id, cx).summary;
                        (summary.provider_id.as_deref() == Some(raw)).then(|| {
                            let in_preferred = preferred_key.as_ref().is_some_and(|key| {
                                monocode_core::files::path_key(&summary.cwd) == *key
                            });
                            (in_preferred, summary.updated_at, id)
                        })
                    })
                    .collect();
                matches.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2)));
                if let Some((_, _, id)) = matches.first() {
                    return Ok(*id);
                }
                resolved
            }
            Some(value) => value.as_i64().ok_or_else(|| format!("Provide {key}")),
            None => Err(format!("Provide {key}")),
        }
    }
    fn app_target(
        &self,
        input: &Value,
        caller: i64,
        caller_project: &str,
        manage: bool,
        cx: &App,
    ) -> Result<(i64, String), String> {
        let explicit_project = input
            .get("project")
            .and_then(Value::as_str)
            .map(|p| self.resolve_local_project(p, caller_project, cx))
            .transpose()?;
        let preferred = explicit_project.as_deref().or(Some(caller_project));
        let id = self.resolve_app_session_id(input, "sessionId", preferred, cx)?;
        let summary = self
            .session_summaries
            .get(&id)
            .ok_or("Session was not found")?;
        if summary.cwd.starts_with("remote://") {
            return Err("Remote sessions cannot be accessed here.".into());
        }
        if self.orchestration_worker(id)
            || self.is_master_session(id)
            || self
                .monos
                .as_ref()
                .is_some_and(|m| m.read(cx).is_mono_session(id) || m.read(cx).hidden_session(id))
        {
            return Err(if manage {
                "Only other regular project sessions can be managed here"
            } else {
                "Session was not found"
            }
            .into());
        }
        if let Some(project) = &explicit_project
            && monocode_core::files::path_key(&summary.cwd)
                != monocode_core::files::path_key(project)
        {
            return Err("Session is outside the requested project.".into());
        }
        if manage && id == caller {
            return Err("Only other regular project sessions can be managed here".into());
        }
        Ok((id, summary.cwd.clone()))
    }
    pub(crate) fn app_placement(
        &self,
        input: &Value,
        caller: i64,
        project: &str,
        cx: &App,
    ) -> Result<Placement, String> {
        let edge = match input["placement"].as_str().unwrap_or("tab") {
            "tab" => return Ok(None),
            "right" => Edge::Right,
            "down" => Edge::Bottom,
            _ => return Err("placement must be tab, right or down".into()),
        };
        let id = if input.get("besideSessionId").is_some() {
            self.resolve_app_session_id(input, "besideSessionId", Some(project), cx)?
        } else {
            caller
        };
        if self.workspace.tab_of(id).is_none()
            || monocode_core::files::path_key(&self.session_metadata(id, cx).summary.cwd)
                != monocode_core::files::path_key(project)
        {
            return Err("besideSessionId must be an open session pane in this project".into());
        }
        Ok(Some((id, edge)))
    }
    pub(crate) fn app_place_launch(
        &mut self,
        id: i64,
        placement: Placement,
        reveal: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some((target, edge)) =
            placement.filter(|(target, _)| self.workspace.tab_of(*target).is_some())
        {
            self.open(target, window, cx);
            let before = self.active_leaves();
            self.workspace.place(id, target, edge);
            self.begin_pane_motion(before, cx);
            self.fit_sidebar(cx);
            self.activate_session(id, window, cx);
        } else if reveal {
            self.open(id, window, cx);
        }
        self.persist(cx);
    }
    fn dispatch_app_call(&mut self, call: Call, window: &mut Window, cx: &mut Context<Self>) {
        if let Err(error) = self.authorize_app_call(&call, cx) {
            self.finish_app_call(call, Err(error), cx);
            return;
        }
        if call.action.starts_with("master.") {
            self.dispatch_master_call(call, cx);
            return;
        }
        if call.action.starts_with("agents.") {
            self.dispatch_agents_call(call, window, cx);
            return;
        }
        let caller = self.sessions[&call.session].read(cx);
        let project = caller.summary.cwd.clone();
        let provider = caller.summary.provider.clone();
        let inherited = caller.settings.clone();
        let input = call.input.clone();
        let action = call.action.clone();
        if project.starts_with("remote://") {
            let checkout = inherited.worktree_cwd.clone();
            return self.app_background(
                call,
                move |store| {
                    let value =
                        remote_app_action(&store, &project, checkout.as_deref(), &action, &input)?;
                    Ok((value, Effect::None))
                },
                cx,
            );
        }
        let result: Result<Value, String> = match action.as_str() {
            "projects.list" => {
                let projects = self.local_app_projects(&project, cx);
                let current_key = monocode_core::files::path_key(&project);
                let items: Vec<Value> = projects
                    .iter()
                    .map(|p| {
                        let key = monocode_core::files::path_key(p);
                        let count = self
                            .order
                            .iter()
                            .filter(|&&id| {
                                self.visible_project_session(id, cx)
                                    && monocode_core::files::path_key(
                                        &self.session_metadata(id, cx).summary.cwd,
                                    ) == key
                            })
                            .count();
                        json!({
                            "project": p,
                            "name": monocode_core::search::project_name(p),
                            "current": key == current_key,
                            "sessions": count,
                        })
                    })
                    .collect();
                Ok(json!({"cwd": project, "projects": items}))
            }
            "sessions.list" => {
                let all_projects = input["allProjects"].as_bool().unwrap_or(false);
                let target_project = match input.get("project").and_then(Value::as_str) {
                    Some(p) => match self.resolve_local_project(p, &project, cx) {
                        Ok(resolved) => Some(resolved),
                        Err(e) => {
                            self.finish_app_call(call, Err(e), cx);
                            return;
                        }
                    },
                    None if all_projects => None,
                    None => Some(project.clone()),
                };
                let filter_key = target_project
                    .as_deref()
                    .map(monocode_core::files::path_key);
                let query = input
                    .get("query")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_lowercase);
                let persisted: HashMap<i64, String> = locked(&self.store)
                    .map(|store| {
                        self.order
                            .iter()
                            .filter(|&&id| self.visible_project_session(id, cx))
                            .filter_map(|&id| {
                                store.persisted_session_id(id).ok().map(|raw| (id, raw))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let mut rows: Vec<(u64, Value)> = self
                    .order
                    .iter()
                    .filter_map(|&id| {
                        if !self.visible_project_session(id, cx) {
                            return None;
                        }
                        let metadata = self.session_metadata(id, cx);
                        if let Some(key) = &filter_key {
                            if monocode_core::files::path_key(&metadata.summary.cwd) != *key {
                                return None;
                            }
                        } else if metadata.summary.cwd == "~" {
                            return None;
                        }
                        let monocode_id = persisted.get(&id).cloned();
                        let provider_id = metadata.summary.provider_id.clone();
                        if let Some(q) = &query {
                            let matched = metadata.summary.title.to_lowercase().contains(q)
                                || metadata.summary.cwd.to_lowercase().contains(q)
                                || monocode_id
                                    .as_deref()
                                    .is_some_and(|s| s.to_lowercase().contains(q))
                                || provider_id
                                    .as_deref()
                                    .is_some_and(|s| s.to_lowercase().contains(q));
                            if !matched {
                                return None;
                            }
                        }
                        let live = self.sessions.get(&id).map(|v| v.read(cx));
                        let worktree = live
                            .and_then(|v| v.settings.worktree_cwd.clone())
                            .or_else(|| self.session_worktrees.get(&id).cloned().flatten());
                        let mut item = json!({
                            "id": id,
                            "sessionId": id,
                            "project": metadata.summary.cwd,
                            "title": metadata.summary.title,
                            "harness": metadata.summary.provider,
                            "model": live
                                .and_then(|v| v.settings.model.clone())
                                .or_else(|| self.session_details.get(&id).and_then(|m| m.model.clone())),
                            "busy": metadata.busy,
                            "hasDraft": live.is_some_and(|v| v.has_saved_draft() || !v.input.read(cx).content.is_empty())
                                || self.draft_sessions.contains(&id),
                            "archived": metadata.summary.archived,
                            "updatedAt": metadata.summary.updated_at,
                        });
                        if let Some(raw) = monocode_id {
                            item["monocodeSessionId"] = json!(raw);
                        }
                        if let Some(pid) = provider_id {
                            item["providerSessionId"] = json!(pid);
                        }
                        if let Some(tree) = worktree {
                            item["worktree"] = json!(tree);
                        }
                        Some((metadata.summary.updated_at, item))
                    })
                    .collect();
                if target_project.is_none() {
                    rows.sort_by_key(|row| std::cmp::Reverse(row.0));
                }
                let total = rows.len();
                let offset = input.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                let limit = input
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|n| (n as usize).clamp(1, 200))
                    .or_else(|| target_project.is_none().then_some(50));
                let iter = rows.into_iter().skip(offset);
                let sessions: Vec<Value> = match limit {
                    Some(limit) => iter.take(limit).map(|(_, v)| v).collect(),
                    None => iter.map(|(_, v)| v).collect(),
                };
                Ok(json!({
                    "cwd": target_project.as_deref().unwrap_or(&project),
                    "allProjects": target_project.is_none(),
                    "total": total,
                    "sessions": sessions,
                }))
            }
            "sessions.search" => {
                let parsed = (|| {
                    let query = app::text(&input, "query", 400)?;
                    let filter_project = input
                        .get("project")
                        .and_then(Value::as_str)
                        .map(|p| self.resolve_local_project(p, &project, cx))
                        .transpose()?;
                    let limit = input
                        .get("limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(20)
                        .clamp(1, 100) as usize;
                    Ok::<_, String>((query, filter_project, limit))
                })();
                let (query, filter_project, limit) = match parsed {
                    Ok(v) => v,
                    Err(e) => {
                        self.finish_app_call(call, Err(e), cx);
                        return;
                    }
                };
                let filter_key = filter_project
                    .as_deref()
                    .map(monocode_core::files::path_key);
                let visible: HashMap<i64, (String, String, Option<String>)> = self
                    .session_summaries
                    .keys()
                    .copied()
                    .filter(|&id| self.visible_project_session(id, cx))
                    .filter_map(|id| {
                        let summary = self.session_metadata(id, cx).summary;
                        if let Some(key) = &filter_key
                            && monocode_core::files::path_key(&summary.cwd) != *key
                        {
                            return None;
                        }
                        Some((
                            id,
                            (
                                summary.cwd.clone(),
                                summary.title.clone(),
                                summary.provider_id.clone(),
                            ),
                        ))
                    })
                    .collect();
                self.app_background(
                    call,
                    move |store| {
                        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                        let reader = locked(&store)?.search_reader()?;
                        let (hits, truncated) = match &reader {
                            Some(reader) => reader.search_sessions(&query, cancel)?,
                            None => locked(&store)?.search_sessions(&query, cancel)?,
                        };
                        let db = locked(&store)?;
                        let mut found: Vec<Value> = Vec::new();
                        for hit in hits {
                            let session = match hit.target {
                                monocode_core::search::Target::Conversation(id) => id,
                                monocode_core::search::Target::Message { session, .. } => session,
                                _ => continue,
                            };
                            let Some((proj, title, provider_id)) = visible.get(&session) else {
                                continue;
                            };
                            let mut item = json!({
                                "sessionId": session,
                                "project": proj,
                                "title": title,
                                "match": monocode_core::response::limit(&hit.meta, 300),
                                "updatedAt": hit.updated_at,
                            });
                            if let Ok(raw) = db.persisted_session_id(session) {
                                item["monocodeSessionId"] = json!(raw);
                            }
                            if let Some(pid) = provider_id {
                                item["providerSessionId"] = json!(pid);
                            }
                            found.push(item);
                            if found.len() >= limit {
                                break;
                            }
                        }
                        Ok((
                            json!({"results": found, "truncated": truncated || found.len() >= limit}),
                            Effect::None,
                        ))
                    },
                    cx,
                );
                return;
            }
            "models.list" => {
                let profiles: Vec<_> = enabled_harnesses(&self.workspace.preferences, &project)
                    .into_iter()
                    .map(|kind| {
                        let profile = if kind.id() == provider {
                            inherited.account.clone()
                        } else {
                            crate::accounts::get(cx)
                                .map(|center| center.read(cx).selected(kind, &project))
                                .unwrap_or_default()
                        };
                        (kind, profile)
                    })
                    .collect();
                self.app_background(
                    call,
                    move |_| Ok((app::models_catalog(profiles)?, Effect::None)),
                    cx,
                );
                return;
            }
            "sessions.start" => {
                let parsed = (|| {
                    let prompt = app::prompt(&input)?;
                    let target_project = match input.get("project").and_then(Value::as_str) {
                        Some(p) => self.resolve_local_project(p, &project, cx)?,
                        None => project.clone(),
                    };
                    let kind = Kind::parse(input["harness"].as_str().unwrap_or(&provider))
                        .ok_or("Unknown harness")?;
                    let placement = self.app_placement(&input, call.session, &target_project, cx)?;
                    let mut settings = inherited;
                    let cross_project = monocode_core::files::path_key(&target_project)
                        != monocode_core::files::path_key(&project);
                    if cross_project {
                        settings.worktree_cwd = None;
                    }
                    if kind.id() != provider || cross_project {
                        settings.account = crate::accounts::get(cx)
                            .map(|center| center.read(cx).selected(kind, &target_project))
                            .unwrap_or_default();
                    }
                    Ok::<_, String>((prompt, target_project, kind, placement, settings))
                })();
                let (prompt, target_project, kind, placement, settings) = match parsed {
                    Ok(p) => p,
                    Err(e) => {
                        self.finish_app_call(call, Err(e), cx);
                        return;
                    }
                };
                let caller = call.session;
                let request = call.request_id.clone();
                let fingerprint = app::fingerprint(&action, &input);
                self.app_background(call,move|store| {
                    let models=if input.get("model").is_some() || input.get("modelSettings").is_some() || input.get("effort").is_some() {
                        monocode_core::catalog::models_for(kind,&settings.account)?
                    }else{monocode_core::catalog::cached_models_for(kind,&settings.account).unwrap_or_default()};
                    let mut settings=app::launch_settings(&input,&provider,settings,kind,&models)?;
                    settings.revision=0;
                    let title=app::optional_text(&input,"title",160)?.unwrap_or_else(||prompt.chars().take(160).collect());
                    let mut store=locked(&store)?;
                    let (mut summary,fresh)=store.create_app_session(caller,&request,&fingerprint,kind.id(),&target_project)?;
                    if fresh {
                        if let Err(error)=app::launch_checkout(&input,&target_project,summary.id,&mut settings) {let _=store.release_app_session(caller,&request,summary.id);return Err(error);}
                        store.title(summary.id,&title)?;summary.title=title;
                        store.configure_agent(summary.id,kind.id(),&settings)?;
                        store.save_started_link(summary.id,caller)?;
                        store.prepare_app_prompt(summary.id,&request,&prompt)?;
                        summary.has_messages=true;
                    }
                    let draft=input["draft"].as_bool().unwrap_or(false);let reveal=input["reveal"].as_bool().unwrap_or(false);
                    let mut value=json!({"id":summary.id,"sessionId":summary.id,"cwd":target_project,"project":target_project,"harness":kind.id(),"model":settings.model,"submitted":!draft,"draft":draft,"accepted":true});
                    if let Ok(raw) = store.persisted_session_id(summary.id) {
                        value["monocodeSessionId"] = json!(raw);
                    }
                    Ok((value,if fresh {Effect::Start(Box::new((summary,settings,draft,reveal,placement)))}else{Effect::None}))
                },cx);
                return;
            }
            "sessions.read" => match self.app_target(&input, call.session, &project, false, cx) {
                Ok((id, target_project)) => {
                    let metadata = self.session_metadata(id, cx);
                    let monocode_id = locked(&self.store)
                        .ok()
                        .and_then(|s| s.persisted_session_id(id).ok());
                    let provider_id = metadata.summary.provider_id.clone();
                    let draft = self
                        .sessions
                        .get(&id)
                        .is_some_and(|v| v.read(cx).has_saved_draft())
                        || self.draft_sessions.contains(&id);
                    if let Some(requested_view) = input.get("view").and_then(Value::as_str) {
                        let view = self.sessions.get(&id).cloned();
                        let chat = view.as_ref().map(|v| v.read(cx));
                        let observation =
                            chat.map(|c| c.agent_observation(cx)).unwrap_or_default();
                        let state = monocode_core::orchestration::classify(&observation);
                        let mode = match requested_view {
                            "auto"
                                if matches!(
                                    state,
                                    monocode_core::orchestration::State::Working
                                        | monocode_core::orchestration::State::Blocked
                                ) =>
                            {
                                "activity"
                            }
                            "auto" => "last",
                            other => other,
                        };
                        let live = chat
                            .and_then(|c| c.agent_rows(cx).map(|rows| (c.agent_steers(cx), rows)));
                        let mut head = json!({
                            "sessionId": id,
                            "project": target_project,
                            "title": metadata.summary.title,
                            "state": state.id(),
                            "view": mode,
                        });
                        if let Some(raw) = monocode_id {
                            head["monocodeSessionId"] = json!(raw);
                        }
                        if let Some(pid) = provider_id {
                            head["providerSessionId"] = json!(pid);
                        }
                        if !observation.requests.is_empty() {
                            head["needsInput"] = json!(
                                observation
                                    .requests
                                    .iter()
                                    .map(|r| r.json())
                                    .collect::<Vec<_>>()
                            );
                        }
                        if let Some(error) = &observation.error {
                            head["error"] = json!(monocode_core::response::limit(error, 2_000));
                        }
                        let work = self.read_session_work(
                            id,
                            live,
                            input,
                            head,
                            (observation.busy, draft),
                            cx,
                        );
                        cx.spawn(async move |this, cx| {
                            let result = work.await;
                            let _ = this.update(cx, |this, cx| {
                                this.finish_app_call(call, result, cx)
                            });
                        })
                        .detach();
                        return;
                    }
                    let busy = metadata.busy;
                    self.app_background(
                        call,
                        move |store| {
                            let mut value =
                                locked(&store)?.app_conversation(id, &input, busy, draft)?;
                            value["project"] = json!(target_project);
                            if let Some(raw) = monocode_id {
                                value["monocodeSessionId"] = json!(raw);
                            }
                            if let Some(pid) = provider_id {
                                value["providerSessionId"] = json!(pid);
                            }
                            Ok((value, Effect::None))
                        },
                        cx,
                    );
                    return;
                }
                Err(e) => Err(e),
            },
            "sessions.send" | "sessions.draft" | "sessions.stop" | "sessions.archive"
            | "sessions.delete" => {
                match self
                    .app_target(&input, call.session, &project, true, cx)
                    .and_then(|(id, target_project)| {
                        self.ensure_session(id, cx)
                            .map(|view| (id, target_project, view))
                            .ok_or("Session not found".into())
                    }) {
                    Err(e) => Err(e),
                    Ok((id, target_project, view)) => {
                        if action == "sessions.delete" {
                            self.delete_session(id, window, cx);
                            if !self.deleting.contains(&id) {
                                self.finish_app_call(
                                    call,
                                    Err(self
                                        .error
                                        .clone()
                                        .unwrap_or("Could not delete session".into())),
                                    cx,
                                );
                                return;
                            }
                            let deleting = self.group_writes.take();
                            let store = self.store.clone();
                            self.group_writes = Some(cx.spawn(async move |this, cx| {
                                if let Some(deleting) = deleting {
                                    deleting.await;
                                }
                                let result = cx
                                    .background_executor()
                                    .spawn(async move {
                                        if locked(&store)?.sessions()?.iter().any(|s| s.id == id) {
                                            Err("Could not delete session; its data was preserved"
                                                .into())
                                        } else {
                                            Ok(json!({"sessionId":id,"project":target_project,"deleted":true}))
                                        }
                                    })
                                    .await;
                                let _ = this
                                    .update(cx, |this, cx| this.finish_app_call(call, result, cx));
                            }));
                            return;
                        } else if action == "sessions.archive" {
                            view.update(cx, |v, cx| v.stop_app_session(cx));
                            self.app_background(
                                call,
                                move |store| {
                                    locked(&store)?.set_archived(id, true)?;
                                    Ok((
                                        json!({"sessionId":id,"project":target_project,"archived":true}),
                                        Effect::Archive(id),
                                    ))
                                },
                                cx,
                            );
                            return;
                        } else if action == "sessions.stop" {
                            view.update(cx, |v, cx| v.stop_app_session(cx));
                            Ok(json!({"sessionId":id,"project":target_project,"stopped":true}))
                        } else if action == "sessions.send"
                            && let Some(mode) = input.get("mode").and_then(Value::as_str)
                        {
                            match app::prompt(&input) {
                                Err(e) => Err(e),
                                Ok(prompt) => view
                                    .update(cx, |v, cx| v.agent_message(prompt, mode == "steer", cx))
                                    .map(|delivery| {
                                        json!({
                                            "sessionId": id,
                                            "project": target_project,
                                            "submitted": true,
                                            "saved": false,
                                            "delivery": delivery.id(),
                                        })
                                    }),
                            }
                        } else {
                            view.update(cx, |v, cx| v.load(cx));
                            if !view.read(cx).ready_for_external(cx)
                                || view.read(cx).has_saved_draft()
                            {
                                Err(if action == "sessions.send" {
                                    "Session is busy, loading, or has an unsent draft. Pass mode \"queue\" or \"steer\" to send without touching the draft."
                                } else {
                                    "Session is busy, loading, or has an unsent draft. Its draft was preserved."
                                }
                                .into())
                            } else {
                                match app::prompt(&input) {
                                    Err(e) => Err(e),
                                    Ok(prompt) => {
                                        view.update(cx, |v, cx| {
                                            if action == "sessions.draft" {
                                                v.save_app_draft(prompt, cx)
                                            } else {
                                                v.install_transfer(
                                                    v.settings.clone(),
                                                    Some(prompt),
                                                    cx,
                                                )
                                            }
                                        });
                                        Ok(json!({
                                            "sessionId": id,
                                            "project": target_project,
                                            "submitted": action == "sessions.send",
                                            "saved": action == "sessions.draft",
                                        }))
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "notes.list" | "notes.read" | "notes.write" => {
                let projects = match input.get("project").and_then(Value::as_str) {
                    Some(p) => match self.resolve_local_project(p, &project, cx) {
                        Ok(resolved) => vec![resolved],
                        Err(e) => {
                            self.finish_app_call(call, Err(e), cx);
                            return;
                        }
                    },
                    None if (action == "notes.list"
                        && input["allProjects"].as_bool().unwrap_or(false))
                        || action == "notes.read" =>
                    {
                        let all = self.local_app_projects(&project, cx);
                        if all.is_empty() {
                            vec![project.clone()]
                        } else {
                            all
                        }
                    }
                    None => vec![project.clone()],
                };
                let caller = call.session;
                let request = call.request_id.clone();
                self.app_background(
                    call,
                    move |store| {
                        Ok((
                            app::notes_action(
                                &*locked(&store)?,
                                caller,
                                &request,
                                &action,
                                &input,
                                &projects,
                            )?,
                            Effect::None,
                        ))
                    },
                    cx,
                );
                return;
            }
            "folders.list" => {
                let target_project = match input.get("project").and_then(Value::as_str) {
                    Some(p) => match self.resolve_local_project(p, &project, cx) {
                        Ok(resolved) => resolved,
                        Err(e) => {
                            self.finish_app_call(call, Err(e), cx);
                            return;
                        }
                    },
                    None => project.clone(),
                };
                Ok(json!({
                    "cwd": target_project,
                    "folders": self
                        .groups
                        .get(&target_project)
                        .cloned()
                        .unwrap_or_default()
                        .folders
                        .iter()
                        .map(|f| json!({"id": f.id, "name": f.name, "sessionIds": f.session_ids}))
                        .collect::<Vec<_>>(),
                }))
            }
            "folders.move" => match self.app_target(&input, call.session, &project, false, cx) {
                Err(e) => Err(e),
                Ok((id, target_project)) => {
                    let mut groups = self
                        .groups
                        .get(&target_project)
                        .cloned()
                        .unwrap_or_default();
                    let folder = app::optional_text(&input, "folderId", 256);
                    let name = app::optional_text(&input, "newFolderName", 100);
                    match folder.and_then(|f| name.map(|n| (f, n))) {
                        Err(e) => Err(e),
                        Ok((folder, name)) => {
                            if folder.is_some() == name.is_some() {
                                Err("Supply exactly one of folderId or newFolderName".into())
                            } else {
                                let folder = if let Some(name) = name {
                                    let folder = groups
                                        .create_folder(&[id], monocode_core::mono::new_id())
                                        .unwrap();
                                    groups.rename_folder(&folder, &name);
                                    folder
                                } else {
                                    folder.unwrap()
                                };
                                if groups.folder(&folder).is_none() {
                                    Err("Folder not found".into())
                                } else {
                                    groups.add_to_folder(&folder, id);
                                    let name = groups.folder(&folder).unwrap().name.clone();
                                    self.app_background(
                                        call,
                                        move |store| {
                                            locked(&store)?.save_groups(&target_project, &groups)?;
                                            Ok((
                                                json!({"sessionId":id,"project":target_project,"folderId":folder,"folderName":name}),
                                                Effect::Groups(target_project, groups),
                                            ))
                                        },
                                        cx,
                                    );
                                    return;
                                }
                            }
                        }
                    }
                }
            },
            "worktrees.list" | "worktrees.create" => {
                let target_project = match input.get("project").and_then(Value::as_str) {
                    Some(p) => match self.resolve_local_project(p, &project, cx) {
                        Ok(resolved) => resolved,
                        Err(e) => {
                            self.finish_app_call(call, Err(e), cx);
                            return;
                        }
                    },
                    None => project.clone(),
                };
                self.app_background(
                    call,
                    move |_| {
                        let root = std::path::Path::new(&target_project);
                        let value = if action == "worktrees.list" {
                            let snapshot = monocode_core::git::snapshot(root)?;
                            json!({"project":target_project,"worktrees":snapshot.worktrees.iter().map(worktree_json).collect::<Vec<_>>(),"branches":snapshot.branches.iter().map(|b|json!({"name":b.name,"remote":b.remote})).collect::<Vec<_>>()})
                        } else {
                            let branch = app::text(&input, "branch", 400)?;
                            let base = app::optional_text(&input, "base", 400)?;
                            let existing = input["existing"].as_bool().unwrap_or(false);
                            if existing && base.is_some() {
                                return Err("base cannot be set for an existing branch".into());
                            }
                            worktree_json(&monocode_core::git::create_project_worktree(
                                root,
                                &branch,
                                base.as_deref(),
                                existing,
                            )?)
                        };
                        Ok((value, Effect::None))
                    },
                    cx,
                );
                return;
            }
            _ => Err("Unknown Operator action".into()),
        };
        self.finish_app_call(call, result, cx);
    }
}
/// models.list and worktrees.* for a remote project, answered by its host in
/// the host's own paths. `checkout` is the caller's working copy.
fn remote_app_action(
    store: &Database,
    project: &str,
    checkout: Option<&str>,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    use monocode_core::remote::worktrees;
    if action == "models.list" {
        return app::remote_models_catalog(project);
    }
    let remote = locked(store)?.remote_project_for(project)?;
    match action {
        "worktrees.list" => worktrees::list(&remote),
        "worktrees.create" => {
            let branch = app::text(input, "branch", 400)?;
            let base = app::optional_text(input, "base", 400)?;
            let existing = input["existing"].as_bool().unwrap_or(false);
            if existing && base.is_some() {
                return Err("base cannot be set for an existing branch".into());
            }
            let source = checkout.map(worktrees::host_path);
            worktrees::create(
                &remote,
                source.as_deref(),
                &branch,
                base.as_deref(),
                existing,
            )
        }
        _ => Err("Unknown app action".into()),
    }
}
/// Harnesses turned on in Settings, globally and for this project, in Settings
/// order: the ones models.list describes.
fn enabled_harnesses(prefs: &crate::settings::Preferences, project: &str) -> Vec<Kind> {
    let hidden = prefs.hidden_for(project);
    Kind::ALL
        .into_iter()
        .filter(|kind| !hidden.iter().any(|id| id == kind.id()))
        .collect()
}
fn mutating(action: &str) -> bool {
    !monocode_core::mono::bridge::is_read_only_app_action(action)
        && !monocode_core::master::reads(action)
}
fn worktree_json(tree: &monocode_core::git::Worktree) -> Value {
    json!({"path":tree.path,"branch":tree.branch,"head":tree.head,"main":tree.main,"missing":tree.missing})
}
