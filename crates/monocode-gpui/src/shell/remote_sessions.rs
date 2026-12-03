//! Project indexes are fetched on workers; opening a row materializes the chat.
use super::*;
use serde_json::json;

impl Shell {
    pub(super) fn refresh_remote_projects(&mut self, cx: &mut Context<Self>) {
        if !self.workspace.project.starts_with("remote://") {
            return;
        }
        self.refresh_remote_project(self.workspace.project.clone(), cx);
    }
    /// Fetch one remote project's session index. The active project refreshes
    /// on a clock; another one does when its host started agents this desktop
    /// has not seen.
    pub(super) fn refresh_remote_project(&mut self, project_key: String, cx: &mut Context<Self>) {
        if !project_key.starts_with("remote://") {
            return;
        }
        let active = project_key == self.workspace.project;
        if active {
            if self.remote_refreshing {
                return;
            }
            self.remote_refreshing = true;
        } else if !self.remote_background_refreshes.insert(project_key.clone()) {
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
            let host_orchestration = if !checked_envs.contains(&project.environment_id) {
                client
                    .request(&machine.id, "environment.describe", json!({}))
                    .ok()
                    .map(|descriptor| {
                        descriptor["capabilities"].as_array().is_some_and(|all| {
                            all.iter().any(|c| {
                                c == monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY
                            })
                        })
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
                summaries.push((
                    summary,
                    state.running,
                    state.needs_input,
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
                host_orchestration,
                summaries,
                retained,
            ))
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let reveal = this.update(cx, |this, cx| {
                if active {
                    this.remote_refreshing = false;
                } else {
                    this.remote_background_refreshes.remove(&refreshed_key);
                }
                let mut reveal = Vec::new();
                match result {
                    Ok((project, env_id, host_orchestration, summaries, retained)) => {
                        if let Some(enabled) = host_orchestration {
                            this.remote_checked_envs.insert(env_id.clone());
                            if enabled {
                                this.remote_host_orchestration_envs.insert(env_id.clone());
                            } else {
                                this.remote_host_orchestration_envs.remove(&env_id);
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
                        for id in removed {
                            this.remote_marks.remove(&id);
                            this.remote_host_ids.retain(|_, desktop_id| *desktop_id != id);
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
                        for (summary, running, waiting, draft, host_id, agent_of, orchestration) in
                            summaries
                        {
                            let id = summary.id;
                            this.remote_marks.insert(id, (running, waiting));
                            if let Some(host_id) = host_id {
                                this.remote_host_ids
                                    .insert((env_id.clone(), host_id), id);
                            }
                            if draft {
                                this.draft_sessions.insert(id);
                            } else {
                                this.draft_sessions.remove(&id);
                            }
                            if !this.session_summaries.contains_key(&id) {
                                this.order.push(id);
                            }
                            if let Some(view) = this.sessions.get(&id) {
                                view.update(cx, |view, cx| {
                                    if let Some(orch) = orchestration.as_ref() {
                                        view.remote_state.orchestration = Some(orch.clone());
                                        if orch["enabled"] == true {
                                            view.settings.orchestrator_enabled = true;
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
                                mirrored_agents.push((id, summary.clone(), running, waiting, parent));
                            }
                            this.session_summaries.insert(id, summary);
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
                        }
                        reveal = this.take_ready_agent_reveals(&env_id);
                    }
                    Err(error) => {
                        // A transient disconnect retains the last host index.
                        // The active conversation exposes the error and Retry.
                        if active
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
                        this.open(id, window, cx);
                    }
                });
            }
        })
        .detach();
    }
    /// The chats of revealed host agents this desktop now knows.
    pub(super) fn take_ready_agent_reveals(&mut self, env_id: &str) -> Vec<i64> {
        let ready: Vec<_> = self
            .pending_agent_reveals
            .iter()
            .filter(|(env, _)| env == env_id)
            .filter_map(|key| Some((key.clone(), *self.remote_host_ids.get(key)?)))
            .collect();
        ready
            .into_iter()
            .map(|(key, id)| {
                self.pending_agent_reveals.remove(&key);
                id
            })
            .collect()
    }
    /// Fetch the lead's project when its host roster names agents this desktop
    /// has no chat for yet, at most every few seconds per project.
    pub(super) fn look_up_remote_agents(&mut self, lead: i64, cx: &mut Context<Self>) {
        let Some(project) = self
            .session_summaries
            .get(&lead)
            .map(|s| s.cwd.clone())
            .filter(|cwd| cwd.starts_with("remote://"))
        else {
            return;
        };
        let now = std::time::Instant::now();
        if self
            .remote_agent_lookups
            .get(&project)
            .is_some_and(|at| now.duration_since(*at) < std::time::Duration::from_secs(3))
        {
            return;
        }
        self.remote_agent_lookups.insert(project.clone(), now);
        self.refresh_remote_project(project, cx);
    }
}

#[cfg(test)]
#[path = "remote_title_tests.rs"]
mod remote_title_tests;
