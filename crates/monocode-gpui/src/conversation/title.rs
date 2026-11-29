//! Background session names never join or rewrite the user's provider history.
use super::*;
use monocode_core::session_title::{TextModel, display_title};

impl Conversation {
    /// The background model picked in Settings, else this session's harness.
    /// Only the session's own provider reuses the session's account.
    pub(super) fn background_text_model(&self, cx: &gpui::App) -> TextModel {
        let kind = Kind::from_id(&self.summary.provider);
        let account = self.settings.account.clone();
        let chosen = cx
            .try_global::<crate::settings::Preferences>()
            .and_then(|p| p.background_text_model());
        match chosen {
            Some((chosen, model)) => TextModel {
                account: if chosen == kind {
                    account
                } else {
                    crate::accounts::get(cx)
                        .map(|center| center.read(cx).selected(chosen, &self.summary.cwd))
                        .unwrap_or_default()
                },
                kind: chosen,
                model,
            },
            None => TextModel::automatic(kind, account),
        }
    }
    /// Tauri's sessionDisplayTitle: the harness prefix belongs to persistence,
    /// while every conversation headline shows only the user's title.
    pub(crate) fn display_title(&self) -> String {
        display_title(&self.summary.title, &self.summary.provider).replace('\n', " ")
    }
    pub(crate) fn rename(&mut self, title: String, cx: &mut Context<Self>) {
        self.cancel_title_generation();
        self.summary.title = title;
        cx.emit(SessionChanged);
        cx.notify();
    }
    pub(super) fn cancel_title_generation(&mut self) {
        if let Some(cancel) = self.title_cancel.take() {
            cancel.store(true, Ordering::Relaxed);
        }
        self.provider_title_seed = None;
    }
    pub(super) fn generate_title(&mut self, message: &str, cx: &mut Context<Self>) {
        if self.summary.has_messages
            || self.settings.mono.is_some()
            || self.summary.title
                != format!(
                    "New {} session",
                    Kind::from_id(&self.summary.provider).label()
                )
        {
            return;
        }
        self.cancel_title_generation();
        let placeholder = self.summary.title.clone();
        let seed = message
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(42)
            .collect::<String>();
        if seed.is_empty() {
            return;
        }
        self.summary.title = seed.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        self.title_cancel = Some(cancel.clone());
        let text = self.background_text_model(cx);
        // A harness without a background title model (agy) names the
        // conversation itself during this turn; see `apply_provider_title`.
        if !monocode_core::session_title::supports(text.kind) {
            self.provider_title_seed = Some(seed.clone());
        }
        let cwd = self
            .settings
            .worktree_cwd
            .clone()
            .unwrap_or_else(|| self.summary.cwd.clone());
        let message = message.to_owned();
        let id = self.summary.id;
        let store = self.store.clone();
        let expected = seed.clone();
        let flag = cancel.clone();
        let work = cx.background_executor().spawn(async move {
            // Persist the fallback before generation so a fast response cannot
            // race its initial write, and never overwrite a saved manual name.
            let titled = locked(&store)
                .and_then(|s| s.replace_title(id, &placeholder, &expected))
                .unwrap_or(false);
            // GPUI unit tests use synthetic conversations. Live-provider checks
            // are opt-in; the core runner is tested with isolated CLI fixtures.
            let generated = if !titled || cfg!(test) {
                None
            } else {
                monocode_core::session_title::generate_for(text, Path::new(&cwd), &message, flag)
            };
            // Tauri's resolveLinkedWorkItem: a pasted issue or PR links the
            // session even when a manual name kept the title. Tests never shell
            // out to `gh`, so they only see pasted URLs.
            let linked = if cfg!(test) {
                monocode_core::session_groups::parse_github_work_item(&message)
            } else {
                monocode_core::session_groups::resolve_work_item(
                    &message,
                    Path::new(&cwd),
                    generated.as_ref().and_then(|g| g.work_item.as_ref()),
                )
            };
            (generated, linked)
        });
        cx.spawn(async move |this, cx| {
            let (generated, linked) = work.await;
            let _ = this.update(cx, |this, cx| {
                if !cancel.load(Ordering::Relaxed)
                    && let Some(generated) = generated
                {
                    this.apply_generated_title(&seed, generated.title, cx);
                }
                if let Some(item) = linked {
                    this.link_first_work_item(item, cx);
                }
            });
        })
        .detach();
    }
    /// Links only an unlinked session: a manual or inbox link always wins.
    fn link_first_work_item(
        &mut self,
        item: monocode_core::session_groups::WorkItem,
        cx: &mut Context<Self>,
    ) {
        if self.summary.work_item.is_some() {
            return;
        }
        self.summary.work_item = Some(item.clone());
        let store = self.store.clone();
        let id = self.summary.id;
        cx.background_executor()
            .spawn(async move {
                let _ = locked(&store).and_then(|s| s.set_work_item(id, Some(&item)));
            })
            .detach();
        cx.emit(SessionChanged);
        cx.notify();
    }
    fn apply_linked_work_item(
        &mut self,
        item: monocode_core::session_groups::WorkItem,
        cx: &mut Context<Self>,
    ) {
        self.summary.work_item = Some(item.clone());
        let store = self.store.clone();
        let id = self.summary.id;
        cx.background_executor()
            .spawn(async move {
                let _ = locked(&store).and_then(|s| s.set_work_item(id, Some(&item)));
            })
            .detach();
        cx.emit(SessionChanged);
        cx.notify();
    }
    /// Prepend newly opened pull requests to the session's links.
    pub(super) fn link_pull_requests(
        &mut self,
        items: Vec<monocode_core::session_groups::WorkItem>,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(item) = monocode_core::session_groups::merge_created_pull_requests(
            self.summary.work_item.as_ref(),
            items,
        ) else {
            return false;
        };
        self.apply_linked_work_item(item, cx);
        true
    }
    /// withCreatedPullRequests: when a turn ends, the PRs its agent opened
    /// with `gh pr create` join the session's links, newest first.
    pub(super) fn link_created_pull_requests(&mut self, cx: &mut Context<Self>) {
        let Some(item) = monocode_core::session_groups::with_created_pull_requests(
            self.summary.work_item.as_ref(),
            self.transcript.read(cx).history_rows(),
        ) else {
            return;
        };
        self.apply_linked_work_item(item, cx);
    }
    /// Link PRs opened by Antigravity `/swarm` members. Disk reloads only
    /// backfill unlinked sessions; live updates link newly opened PRs once so
    /// a link removed by hand stays removed.
    pub(super) fn link_swarm_pull_requests(
        &mut self,
        prs: Vec<monocode_core::session_groups::WorkItem>,
        from_disk: bool,
        cx: &mut Context<Self>,
    ) {
        let mut fresh = Vec::new();
        for item in prs {
            let key = (item.repo.to_ascii_lowercase(), item.number);
            if self.seen_swarm_prs.insert(key) {
                fresh.push(item);
            }
        }
        if fresh.is_empty() || (from_disk && self.summary.work_item.is_some()) {
            return;
        }
        self.link_pull_requests(fresh, cx);
    }
    pub(crate) fn swarm_created_pull_requests(
        &self,
    ) -> Vec<monocode_core::session_groups::WorkItem> {
        self.swarm
            .as_ref()
            .map(monocode_core::tool::swarm::SwarmState::created_pull_requests)
            .unwrap_or_default()
    }
    /// The provider's own name for the conversation (agy's
    /// `session_info_update`) replaces the first-message placeholder once.
    /// Storage decides: a manual name saved meanwhile keeps the title.
    pub(super) fn apply_provider_title(&mut self, title: String, cx: &mut Context<Self>) {
        let Some(seed) = self.provider_title_seed.take() else {
            return;
        };
        if self.summary.title != seed || title == seed {
            return;
        }
        let store = self.store.clone();
        let id = self.summary.id;
        let write = cx.background_executor().spawn({
            let (seed, title) = (seed.clone(), title.clone());
            async move {
                locked(&store)
                    .and_then(|s| s.replace_title(id, &seed, &title))
                    .unwrap_or(false)
            }
        });
        cx.spawn(async move |this, cx| {
            if !write.await {
                return;
            }
            let _ = this.update(cx, |this, cx| {
                if this.summary.title == seed {
                    this.summary.title = title;
                    cx.emit(SessionChanged);
                    cx.notify();
                }
            });
        })
        .detach();
    }
    pub(super) fn apply_generated_title(
        &mut self,
        seed: &str,
        title: String,
        cx: &mut Context<Self>,
    ) {
        if self.summary.title != seed {
            return;
        }
        self.summary.title = title.clone();
        let store = self.store.clone();
        let id = self.summary.id;
        let seed = seed.to_owned();
        cx.background_executor()
            .spawn(async move {
                let _ = locked(&store).and_then(|s| s.replace_title(id, &seed, &title));
            })
            .detach();
        cx.emit(SessionChanged);
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn presentation_removes_only_the_sessions_own_canonical_provider_prefix() {
        assert_eq!(display_title("codex · Fix sidebar", "codex"), "Fix sidebar");
        assert_eq!(
            display_title("claude · Fix sidebar", "claude"),
            "Fix sidebar"
        );
        assert_eq!(
            display_title("claude · Notes about Claude", "codex"),
            "claude · Notes about Claude"
        );
        assert_eq!(
            display_title("My codex · notes", "codex"),
            "My codex · notes"
        );
        assert_eq!(
            display_title("New feature proposal", "codex"),
            "New feature proposal"
        );
        for title in ["codex", "Codex", "New Codex session"] {
            assert_eq!(display_title(title, "codex"), "New session");
        }
    }
    #[gpui::test]
    fn late_generated_titles_preserve_manual_names_and_conversation_history(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("codex", "/tmp").unwrap();
        let id = summary.id;
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        view.update(cx, |v, cx| {
            v.summary.title = "The first prompt".into();
            v.apply_generated_title("The first prompt", "Improve session filtering".into(), cx);
        });
        cx.run_until_parked();
        view.update(cx, |v, cx| {
            assert_eq!(v.summary.title, "Improve session filtering");
            let cancelled = Arc::new(AtomicBool::new(false));
            v.title_cancel = Some(cancelled.clone());
            v.rename("My session name".into(), cx);
            assert!(cancelled.load(Ordering::Relaxed));
            v.apply_generated_title(
                "Improve session filtering",
                "Late generated title".into(),
                cx,
            );
            assert_eq!(v.summary.title, "My session name");
        });
        assert!(locked(&store).unwrap().load(id).unwrap().rows.is_empty());
    }
    #[gpui::test]
    fn agy_names_a_new_conversation_once_and_never_over_a_manual_name(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let started = |provider: &str, cx: &mut gpui::TestAppContext| {
            let mut summary = locked(&store).unwrap().create(provider, "/tmp").unwrap();
            summary.title = format!("New {} session", Kind::from_id(provider).label());
            locked(&store)
                .unwrap()
                .title(summary.id, &summary.title)
                .unwrap();
            let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
            view.update(cx, |v, cx| {
                v.generate_title("Agy çalışırken bazen 20 saniyede bir donuyor", cx)
            });
            cx.run_until_parked();
            view
        };
        let saved = |id: i64| {
            let sessions = locked(&store).unwrap().sessions().unwrap();
            sessions.into_iter().find(|s| s.id == id).unwrap().title
        };
        let title = |view: &Entity<Conversation>, cx: &mut gpui::TestAppContext| {
            view.read_with(cx, |v, _| (v.summary.id, v.summary.title.clone()))
        };
        let named = |view: &Entity<Conversation>, name: &str, cx: &mut gpui::TestAppContext| {
            view.update(cx, |v, cx| v.apply_provider_title(name.into(), cx));
            cx.run_until_parked();
        };
        let seed = "Agy çalışırken bazen 20 saniyede bir donuy";

        // agy's name replaces the placeholder, in the view and in storage.
        let view = started("antigravity", cx);
        let (id, shown) = title(&view, cx);
        assert_eq!((shown.as_str(), saved(id).as_str()), (seed, seed));
        named(&view, "Debug Agent Freezing Issue", cx);
        assert_eq!(title(&view, cx).1, "Debug Agent Freezing Issue");
        assert_eq!(saved(id), "Debug Agent Freezing Issue");
        // Only the first name counts.
        named(&view, "Agent Freeze Follow-up", cx);
        assert_eq!(saved(id), "Debug Agent Freezing Issue");

        // A rename before agy's name arrives wins.
        let view = started("antigravity", cx);
        let id = title(&view, cx).0;
        view.update(cx, |v, cx| v.rename("My session name".into(), cx));
        locked(&store)
            .unwrap()
            .title(id, "My session name")
            .unwrap();
        named(&view, "Debug Agent Freezing Issue", cx);
        assert_eq!(title(&view, cx).1, "My session name");
        assert_eq!(saved(id), "My session name");

        // A name saved elsewhere meanwhile is not overwritten either.
        let view = started("antigravity", cx);
        let id = title(&view, cx).0;
        locked(&store)
            .unwrap()
            .title(id, "Saved elsewhere")
            .unwrap();
        named(&view, "Debug Agent Freezing Issue", cx);
        assert_eq!(title(&view, cx).1, seed);
        assert_eq!(saved(id), "Saved elsewhere");

        // Harnesses that have a background title model ignore provider names.
        let view = started("codex", cx);
        let id = title(&view, cx).0;
        named(&view, "Debug Agent Freezing Issue", cx);
        assert_eq!((title(&view, cx).1, saved(id)), (seed.into(), seed.into()));
    }
    #[gpui::test]
    fn first_prompts_link_a_pasted_pull_request_without_replacing_a_link(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let prompt = "hey lets review this pr\n\nhttps://github.com/acme/app/pull/1142 its for the native one";
        let fresh = |cx: &mut gpui::TestAppContext| {
            let mut summary = locked(&store).unwrap().create("codex", "/tmp").unwrap();
            summary.title = "New Codex session".into();
            locked(&store)
                .unwrap()
                .title(summary.id, &summary.title)
                .unwrap();
            cx.new(|cx| Conversation::new(summary, store.clone(), cx))
        };

        let view = fresh(cx);
        view.update(cx, |v, cx| v.generate_title(prompt, cx));
        cx.run_until_parked();
        let id = view.read_with(cx, |v, _| v.summary.id);
        let linked = view
            .read_with(cx, |v, _| v.summary.work_item.clone())
            .unwrap();
        assert_eq!((linked.kind.as_str(), linked.number), ("pr", 1142));
        assert_eq!(linked.url, "https://github.com/acme/app/pull/1142");
        let saved = locked(&store).unwrap().sessions().unwrap();
        let saved = saved.into_iter().find(|s| s.id == id).unwrap();
        assert_eq!(saved.work_item, Some(linked));

        let view = fresh(cx);
        let manual = monocode_core::session_groups::parse_github_work_item(
            "https://github.com/a/b/issues/7",
        );
        view.update(cx, |v, cx| {
            v.summary.work_item = manual.clone();
            v.generate_title(prompt, cx);
        });
        cx.run_until_parked();
        assert_eq!(
            view.read_with(cx, |v, _| v.summary.work_item.clone()),
            manual
        );
    }
    #[gpui::test]
    fn finished_turns_link_the_pull_requests_their_agent_opened(cx: &mut gpui::TestAppContext) {
        use monocode_core::{tool::ToolCall, transcript::Row};
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("claude", "/tmp").unwrap();
        let id = summary.id;
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        let row = |role: &str, text: String| Row {
            role: role.into(),
            text,
            first: true,
            sent_at: None,
        };
        let created = |number: u64| {
            let mut call = ToolCall::new(&format!("toolu_{number}"), "Bash");
            call.input = serde_json::json!({
                "command": "gh pr create -R acme/app --base dev --fill"
            })
            .to_string();
            call.output = format!("https://github.com/acme/app/pull/{number}\n");
            row("tool", serde_json::to_string(&call).unwrap())
        };
        let numbers = |cx: &mut gpui::TestAppContext| {
            view.read_with(cx, |v, _| {
                v.summary
                    .work_item
                    .as_ref()
                    .map(|item| item.links().iter().map(|i| i.number).collect::<Vec<_>>())
                    .unwrap_or_default()
            })
        };
        view.update(cx, |v, cx| {
            let rows = vec![row("user", "Fix the crash".into()), created(48)];
            v.transcript.update(cx, |t, cx| t.patch(0, rows, cx));
            v.link_created_pull_requests(cx);
        });
        cx.run_until_parked();
        assert_eq!(numbers(cx), vec![48]);
        view.update(cx, |v, cx| {
            let rows = vec![row("user", "And the follow-up".into()), created(49)];
            v.transcript.update(cx, |t, cx| t.patch(2, rows, cx));
            v.link_created_pull_requests(cx);
        });
        cx.run_until_parked();
        assert_eq!(numbers(cx), vec![49, 48]);
        let saved = locked(&store).unwrap().sessions().unwrap();
        let saved = saved.into_iter().find(|s| s.id == id).unwrap();
        assert_eq!(saved.work_item.unwrap().links().len(), 2);
    }
    #[gpui::test]
    fn a_saved_unlinked_session_links_its_created_pr_when_it_loads(cx: &mut gpui::TestAppContext) {
        use monocode_core::{tool::ToolCall, transcript::Row};
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let mut call = ToolCall::new("toolu_1", "Bash");
        call.input = serde_json::json!({"command": "gh pr create --fill"}).to_string();
        call.output = "https://github.com/caisergan/Search/pull/48\n".into();
        call.state = monocode_core::tool::ToolState::Completed;
        let rows = [
            Row {
                role: "user".into(),
                text: "Fix the crash".into(),
                first: true,
                sent_at: None,
            },
            Row {
                role: "tool".into(),
                text: serde_json::to_string(&call).unwrap(),
                first: true,
                sent_at: None,
            },
        ];
        let summary = {
            let mut store = locked(&store).unwrap();
            let summary = store.create("claude", "/tmp").unwrap();
            store.write_rows(summary.id, 0, &rows).unwrap();
            summary
        };
        let id = summary.id;
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        view.update(cx, |v, cx| v.load(cx));
        cx.run_until_parked();
        let linked = view
            .read_with(cx, |v, _| v.summary.work_item.clone())
            .unwrap();
        assert_eq!(
            (linked.repo.as_str(), linked.number),
            ("caisergan/Search", 48)
        );
        let saved = locked(&store).unwrap().sessions().unwrap();
        assert!(
            saved
                .iter()
                .find(|s| s.id == id)
                .unwrap()
                .work_item
                .is_some()
        );
    }
    #[gpui::test]
    fn antigravity_run_command_and_swarm_link_opened_pull_requests(cx: &mut gpui::TestAppContext) {
        use monocode_core::{
            session_groups::parse_github_work_item,
            tool::{
                ToolCall,
                swarm::{SwarmMember, SwarmState},
            },
            transcript::Row,
        };
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store)
            .unwrap()
            .create("antigravity", "/tmp")
            .unwrap();
        let id = summary.id;
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));

        let mut run_cmd = ToolCall::new("agy_pr_1", "Create PR");
        run_cmd.display = Some(serde_json::json!({
            "name": "run_command",
            "title": "Create PR",
            "kind": "execute"
        }));
        run_cmd.input = serde_json::json!({
            "CommandLine": "gh pr create --title 'Fix agy' --fill",
            "Cwd": "/tmp"
        })
        .to_string();
        run_cmd.output = "https://github.com/acme/app/pull/81\n".into();
        let rows = vec![
            Row {
                role: "user".into(),
                text: "Open a PR".into(),
                first: true,
                sent_at: None,
            },
            Row {
                role: "tool".into(),
                text: serde_json::to_string(&run_cmd).unwrap(),
                first: true,
                sent_at: None,
            },
        ];
        view.update(cx, |v, cx| {
            v.transcript.update(cx, |t, cx| t.patch(0, rows, cx));
            v.link_created_pull_requests(cx);
        });
        cx.run_until_parked();
        let numbers = |cx: &mut gpui::TestAppContext| {
            view.read_with(cx, |v, _| {
                v.summary
                    .work_item
                    .as_ref()
                    .map(|item| item.links().iter().map(|i| i.number).collect::<Vec<_>>())
                    .unwrap_or_default()
            })
        };
        assert_eq!(numbers(cx), vec![81]);

        let pr82 = parse_github_work_item("https://github.com/acme/app/pull/82").unwrap();
        let pr83 = parse_github_work_item("https://github.com/acme/app/pull/83").unwrap();
        let swarm_with = |prs: Vec<monocode_core::session_groups::WorkItem>| SwarmState {
            id: "swarm-1".into(),
            members: vec![SwarmMember {
                name: "worker-1".into(),
                created_pull_requests: prs,
                ..Default::default()
            }],
            ..Default::default()
        };
        view.update(cx, |v, cx| {
            v.apply_swarm_state(swarm_with(vec![pr82.clone()]), cx);
        });
        cx.run_until_parked();
        assert_eq!(numbers(cx), vec![82, 81]);

        // Manually removing #82 stays removed on repeat swarm snapshots, while #83 links.
        view.update(cx, |v, cx| {
            v.summary.work_item = None;
            v.apply_swarm_state(swarm_with(vec![pr82.clone()]), cx);
        });
        cx.run_until_parked();
        assert!(numbers(cx).is_empty());

        view.update(cx, |v, cx| {
            v.apply_swarm_state(swarm_with(vec![pr83, pr82]), cx);
        });
        cx.run_until_parked();
        assert_eq!(numbers(cx), vec![83]);
        let saved = locked(&store).unwrap().sessions().unwrap();
        assert_eq!(
            saved.into_iter().find(|s| s.id == id).unwrap().work_item.unwrap().number,
            83
        );
    }
}
