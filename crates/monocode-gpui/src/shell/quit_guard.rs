//! Quit guard: blocks quitting MonoCode while agents or terminal commands/builds
//! are still running in any project, or while files have unsaved edits.
//!
//! Every quit path (Cmd/Ctrl-Q, menu bar Quit, Mono status bar Quit, macOS Dock
//! Quit / `applicationShouldTerminate:`, and closing the workspace window when
//! it would terminate the app) funnels through [`Shell::request_quit`].
//!
//! While the warning modal is open, repeating Cmd/Ctrl-Q or pressing Enter or
//! Escape never quits — the user must explicitly click "Quit Anyway".
use super::*;
use crate::{
    modal,
    terminal::{ProbedTerminal, ProcessProbe, probe_running_terminals},
};

const AMBER: u32 = 0xfbbf24;
const TERMINAL_LIVE: u32 = 0xe39b4a;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ActiveAgent {
    pub title: String,
    pub project: Option<String>,
    pub status: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ActiveTerminal {
    pub project: String,
    pub command: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct QuitBlockers {
    pub agents: Vec<ActiveAgent>,
    pub terminals: Vec<ActiveTerminal>,
    pub unsaved_files: usize,
}

impl QuitBlockers {
    pub(super) fn is_empty(&self) -> bool {
        self.agents.is_empty() && self.terminals.is_empty() && self.unsaved_files == 0
    }

    pub(super) fn has_running_work(&self) -> bool {
        !self.agents.is_empty() || !self.terminals.is_empty()
    }

    pub(super) fn heading(&self) -> String {
        match (self.agents.len(), self.terminals.len(), self.unsaved_files) {
            (0, 0, 0) => String::new(),
            (0, 0, _) => "Quit with unsaved file edits?".into(),
            (1, 0, _) => "1 agent is still working".into(),
            (n, 0, _) => format!("{n} agents are still working"),
            (0, 1, _) => "A process is still running in a terminal".into(),
            (0, n, _) => format!("{n} processes are still running in terminals"),
            (_, _, _) => "Work is still in progress".into(),
        }
    }

    pub(super) fn detail(&self) -> &'static str {
        if self.has_running_work() {
            if self.unsaved_files > 0 {
                "Quitting MonoCode now will stop this work, and unsaved file edits will be lost."
            } else {
                "Quitting MonoCode now will stop this work."
            }
        } else {
            "Save your files before quitting to keep your changes."
        }
    }

    pub(super) fn cancel_label(&self) -> &'static str {
        if self.has_running_work() {
            "Keep Running"
        } else {
            "Cancel"
        }
    }

    pub(super) fn confirm_label(&self) -> &'static str {
        if self.has_running_work() {
            "Quit Anyway"
        } else {
            "Quit Without Saving"
        }
    }
}

pub(super) struct QuitGuardState {
    pub blockers: QuitBlockers,
    pub focus: FocusHandle,
    pub previous_focus: Option<FocusHandle>,
    pub scroll: ScrollHandle,
}

fn project_label(cwd: &str) -> Option<String> {
    if cwd.is_empty() || cwd == "~" {
        None
    } else {
        Some(project_name(cwd))
    }
}

impl Shell {
    pub(super) fn unsaved_file_count(&self, cx: &App) -> usize {
        let review_count: usize = self
            .reviews
            .values()
            .map(|pane| pane.read(cx).unsaved_file_count(cx))
            .sum();
        let mono_count = self
            .monos
            .as_ref()
            .map_or(0, |monos| monos.read(cx).unsaved_file_count(cx));
        review_count + mono_count
    }

    fn collect_terminal_probes(&self, cx: &App) -> Vec<ProcessProbe> {
        let mut probes = Vec::new();
        let mut seen = HashSet::new();
        let mut push = |terminal: &Entity<Terminal>| {
            if !seen.insert(terminal.entity_id()) {
                return;
            }
            let view = terminal.read(cx);
            if let Some(probe) = view.process_probe(terminal.downgrade(), project_name(&view.cwd)) {
                probes.push(probe);
            }
        };
        for terminals in self.terminals.values() {
            for terminal in terminals {
                push(terminal);
            }
        }
        for terminal in self.terminal_pane_views.values() {
            push(terminal);
        }
        probes
    }

    fn collect_active_agents(&self, cx: &App) -> Vec<ActiveAgent> {
        let mut agents = Vec::new();
        let mut seen = HashSet::new();

        // 1. Loaded conversations across all projects (tabs, hidden/parked sessions,
        //    orchestration workers, Master, subagents, swarms, /btw side-threads).
        let mut session_ids: Vec<i64> = self.sessions.keys().copied().collect();
        session_ids.sort_unstable();
        for id in session_ids {
            if self.deleting.contains(&id) {
                continue;
            }
            let view = self.sessions[&id].read(cx);
            let Some(status) = view.active_for_quit(cx) else {
                continue;
            };
            if view.summary.archived && !view.responding() && !view.mono_external_pending() {
                continue;
            }
            seen.insert(id);
            agents.push(ActiveAgent {
                title: view.display_title(),
                project: project_label(&view.summary.cwd),
                status,
            });
        }

        // 2. Unloaded sessions reported running via remote/orchestration marks.
        let mut remote_ids: Vec<i64> = self.remote_marks.keys().copied().collect();
        remote_ids.sort_unstable();
        for id in remote_ids {
            if seen.contains(&id) || self.deleting.contains(&id) {
                continue;
            }
            let Some(&(running, _)) = self.remote_marks.get(&id) else {
                continue;
            };
            if !running {
                continue;
            }
            let Some(summary) = self.session_summaries.get(&id) else {
                continue;
            };
            if summary.archived {
                continue;
            }
            seen.insert(id);
            agents.push(ActiveAgent {
                title: self.session_metadata(id, cx).display_title(),
                project: project_label(&summary.cwd),
                status: "Working",
            });
        }

        // 3. Running automations (including ones mid-submission).
        let mut automation_ids = self.automation_state.running_session_ids();
        automation_ids.sort_unstable();
        for id in automation_ids {
            if !seen.insert(id) || self.deleting.contains(&id) {
                continue;
            }
            let (title, project) = if self.session_summaries.contains_key(&id) {
                let meta = self.session_metadata(id, cx);
                (meta.display_title(), project_label(&meta.summary.cwd))
            } else {
                ("Running automation".into(), None)
            };
            agents.push(ActiveAgent {
                title,
                project,
                status: "Automation",
            });
        }

        // 4. Active Mono chats and running Mono habits.
        if let Some(monos) = &self.monos {
            for (session_id, title, status) in monos.read(cx).active_work(cx) {
                if seen.insert(session_id) {
                    agents.push(ActiveAgent {
                        title,
                        project: None,
                        status,
                    });
                }
            }
        }

        // 5. Safety net: live registered provider processes not already accounted for.
        if !cfg!(test) {
            for proc in monocode_core::process::agents() {
                if !seen.insert(proc.session) {
                    continue;
                }
                let alive = proc.identity.is_some()
                    && monocode_core::resources::identity(proc.pid) == proc.identity;
                if !alive {
                    continue;
                }
                let (title, project) = if self.session_summaries.contains_key(&proc.session) {
                    let meta = self.session_metadata(proc.session, cx);
                    (meta.display_title(), project_label(&meta.summary.cwd))
                } else {
                    ("Background agent".into(), None)
                };
                agents.push(ActiveAgent {
                    title,
                    project,
                    status: "Working",
                });
            }
        }

        agents
    }

    fn build_quit_blockers(
        &self,
        probed: Vec<ProbedTerminal>,
        cx: &mut Context<Self>,
    ) -> QuitBlockers {
        let mut terminals = Vec::new();
        for entry in probed {
            let label = entry.running.as_ref().map(|r| r.command.clone());
            if entry.live_shell {
                let _ = entry
                    .entity
                    .update(cx, |terminal, cx| terminal.sync_probed_foreground(label, cx));
            }
            if let Some(running) = entry.running {
                terminals.push(ActiveTerminal {
                    project: running.project,
                    command: running.command,
                });
            }
        }
        terminals.sort_by(|a, b| a.project.cmp(&b.project).then(a.command.cmp(&b.command)));
        QuitBlockers {
            agents: self.collect_active_agents(cx),
            terminals,
            unsaved_files: self.unsaved_file_count(cx),
        }
    }

    fn reveal_for_quit_guard(&self, window: &mut Window, cx: &mut Context<Self>) {
        cx.activate(true);
        #[cfg(all(target_os = "macos", not(test)))]
        {
            crate::traffic_lights::reveal(window);
            crate::traffic_lights::focus_content(window);
        }
        window.activate_window();
    }

    pub(crate) fn request_quit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if crate::is_quitting(cx) {
            return;
        }
        // Never quit on repeated Cmd+Q / menu Quit / Dock Quit while the warning
        // modal is already open; bring the window and modal to the front instead.
        if let Some(guard) = &self.quit_guard {
            let focus = guard.focus.clone();
            self.reveal_for_quit_guard(window, cx);
            window.focus(&focus, cx);
            self.refresh_open_quit_guard(window, cx);
            return;
        }
        if self.quit_prompted || self.quit_checking {
            return;
        }
        let probes = self.collect_terminal_probes(cx);
        if !probes.iter().any(ProcessProbe::needs_live_probe) {
            let probed = probe_running_terminals(&probes);
            self.finish_quit_check(probed, window, cx);
            return;
        }
        self.quit_checking = true;
        let work = cx
            .background_executor()
            .spawn(async move { probe_running_terminals(&probes) });
        cx.spawn_in(window, async move |this, cx| {
            let probed = work.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.quit_checking = false;
                this.finish_quit_check(probed, window, cx);
            });
        })
        .detach();
    }

    /// Re-probes running work while the modal is already visible so the displayed
    /// list stays accurate if the user hits Cmd+Q again, without ever auto-quitting.
    fn refresh_open_quit_guard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.quit_checking {
            return;
        }
        let probes = self.collect_terminal_probes(cx);
        if !probes.iter().any(ProcessProbe::needs_live_probe) {
            let blockers = self.build_quit_blockers(probe_running_terminals(&probes), cx);
            if let Some(guard) = &mut self.quit_guard
                && !blockers.is_empty()
            {
                guard.blockers = blockers;
                cx.notify();
            }
            return;
        }
        self.quit_checking = true;
        let work = cx
            .background_executor()
            .spawn(async move { probe_running_terminals(&probes) });
        cx.spawn_in(window, async move |this, cx| {
            let probed = work.await;
            let _ = this.update(cx, |this, cx| {
                this.quit_checking = false;
                let blockers = this.build_quit_blockers(probed, cx);
                if let Some(guard) = &mut this.quit_guard
                    && !blockers.is_empty()
                {
                    guard.blockers = blockers;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn finish_quit_check(
        &mut self,
        probed: Vec<ProbedTerminal>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if crate::is_quitting(cx) {
            return;
        }
        let blockers = self.build_quit_blockers(probed, cx);
        if blockers.is_empty() {
            crate::quit(cx);
            return;
        }
        let previous_focus = window.focused(cx);
        self.close_menu(cx);
        self.close_preview(cx);
        let focus = cx.focus_handle();
        self.quit_guard = Some(QuitGuardState {
            blockers,
            focus: focus.clone(),
            previous_focus,
            scroll: ScrollHandle::new(),
        });
        self.reveal_for_quit_guard(window, cx);
        window.focus(&focus, cx);
        cx.notify();
    }

    pub(super) fn dismiss_quit_guard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(guard) = self.quit_guard.take() else {
            return;
        };
        if let Some(previous) = guard.previous_focus {
            window.focus(&previous, cx);
        } else {
            self.focus_workspace(window, cx);
        }
        cx.notify();
    }

    pub(super) fn confirm_quit_anyway(&mut self, cx: &mut Context<Self>) {
        self.quit_guard = None;
        cx.notify();
        crate::quit(cx);
    }

    #[cfg(test)]
    pub(super) fn quit_guard_blockers(&self) -> Option<&QuitBlockers> {
        self.quit_guard.as_ref().map(|g| &g.blockers)
    }

    pub(super) fn quit_guard_modal(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let state = self.quit_guard.as_ref()?;
        let blockers = &state.blockers;
        let heading = blockers.heading();
        let detail = blockers.detail();
        let cancel_label = blockers.cancel_label();
        let confirm_label = blockers.confirm_label();
        let show_list = blockers.has_running_work();

        let section_header = |label: &'static str, top_gap: bool| {
            div()
                .when(top_gap, |d| d.mt(px(10.)))
                .mb(px(4.))
                .text_size(px(11.))
                .line_height(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(content(0.45))
                .child(label)
        };

        let list = show_list.then(|| {
            let mut body = div().flex().flex_col().gap(px(4.));
            if !blockers.agents.is_empty() {
                body = body.child(section_header("Working agents", false)).children(
                    blockers.agents.iter().map(|agent| {
                        let meta = match (
                            agent.project.as_deref(),
                            (agent.status != "Working").then_some(agent.status),
                        ) {
                            (Some(project), Some(status)) => Some(format!("{project} · {status}")),
                            (Some(project), None) => Some(project.to_owned()),
                            (None, Some(status)) => Some(status.to_owned()),
                            (None, None) => None,
                        };
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .py(px(3.))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .child(
                                        div()
                                            .size(px(6.))
                                            .flex_shrink_0()
                                            .rounded_full()
                                            .bg(rgb(AMBER)),
                                    )
                                    .child(
                                        div()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(px(12.5))
                                            .line_height(px(16.))
                                            .text_color(content(0.92))
                                            .child(agent.title.clone()),
                                    ),
                            )
                            .when_some(meta, |d, meta| {
                                d.child(
                                    div()
                                        .flex_shrink_0()
                                        .max_w(px(150.))
                                        .truncate()
                                        .text_size(px(11.5))
                                        .line_height(px(16.))
                                        .text_color(content(0.45))
                                        .child(meta),
                                )
                            })
                    }),
                );
            }
            if !blockers.terminals.is_empty() {
                body = body
                    .child(section_header(
                        "Running terminals",
                        !blockers.agents.is_empty(),
                    ))
                    .children(blockers.terminals.iter().map(|terminal| {
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .py(px(3.))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .child(icon("terminal", 13.).text_color(rgb(TERMINAL_LIVE)))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(px(12.5))
                                            .line_height(px(16.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(content(0.92))
                                            .child(terminal.command.clone()),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .max_w(px(150.))
                                    .truncate()
                                    .text_size(px(11.5))
                                    .line_height(px(16.))
                                    .text_color(content(0.45))
                                    .child(terminal.project.clone()),
                            )
                    }));
            }
            if blockers.unsaved_files > 0 {
                let files_label = if blockers.unsaved_files == 1 {
                    "1 unsaved file".to_owned()
                } else {
                    format!("{} unsaved files", blockers.unsaved_files)
                };
                body = body
                    .child(section_header("Unsaved files", true))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .py(px(3.))
                            .child(icon("file", 13.).text_color(content(0.6)))
                            .child(
                                div()
                                    .text_size(px(12.5))
                                    .line_height(px(16.))
                                    .text_color(content(0.85))
                                    .child(files_label),
                            ),
                    );
            }
            div()
                .id("quit-guard-list")
                .mt(px(14.))
                .px(px(12.))
                .py(px(10.))
                .max_h(px(220.))
                .overflow_y_scroll()
                .track_scroll(&state.scroll)
                .rounded(px(10.))
                .border_1()
                .border_color(content(0.08))
                .bg(content(0.04))
                .child(body)
        });

        let card = modal::card()
            .id("quit-guard-card")
            .w(px(420.))
            .max_w(px((window.viewport_size().width.as_f32() - 32.).max(320.)))
            .role(Role::Dialog)
            .aria_label(heading.clone())
            .child(
                modal::card_body()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(icon("alert-circle", 16.).text_color(rgb(AMBER)))
                            .child(modal::title(heading)),
                    )
                    .child(modal::body(detail).mt(px(6.)))
                    .children(list)
                    .child(
                        modal::actions()
                            .child(
                                modal::danger_ghost_button("quit-guard-confirm", confirm_label)
                                    .debug_selector(|| "quit-guard-confirm".into())
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.confirm_quit_anyway(cx);
                                    })),
                            )
                            .child(
                                modal::primary_button("quit-guard-cancel", cancel_label)
                                    .debug_selector(|| "quit-guard-cancel".into())
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.dismiss_quit_guard(window, cx);
                                    })),
                            ),
                    ),
            );

        let entity = cx.weak_entity();
        let overlay = div()
            .id("quit-guard-root")
            .debug_selector(|| "quit-guard-modal".into())
            .size_full()
            .track_focus(&state.focus)
            .key_context("QuitGuard")
            .on_action(cx.listener(|_, _: &crate::Quit, _, cx| {
                // Cmd+Q / Ctrl+Q never quits while the warning pop-up is open.
                cx.stop_propagation();
            }))
            .on_action(cx.listener(|this, _: &DismissMenu, window, cx| {
                this.dismiss_quit_guard(window, cx);
                cx.stop_propagation();
            }))
            .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, window, cx| {
                let key = event.keystroke.key.as_str();
                let mods = &event.keystroke.modifiers;
                let quit_shortcut = key == "q"
                    && if cfg!(target_os = "macos") {
                        mods.platform
                    } else {
                        mods.control
                    };
                if quit_shortcut {
                    window.prevent_default();
                    cx.stop_propagation();
                    return;
                }
                if key == "escape" || key == "enter" {
                    // Cancel / Keep Running is the default safe action; Enter never quits.
                    this.dismiss_quit_guard(window, cx);
                    window.prevent_default();
                    cx.stop_propagation();
                    return;
                }
                if !matches!(key, "control" | "platform" | "alt" | "shift" | "function") {
                    cx.stop_propagation();
                }
            }))
            .child(modal::overlay("quit-guard", card, move |window, cx| {
                let _ = entity.update(cx, |this, cx| this.dismiss_quit_guard(window, cx));
            }));

        let size = window.viewport_size();
        Some(
            gpui::deferred(
                gpui::anchored()
                    .position(gpui::point(px(0.), px(0.)))
                    .child(div().relative().w(size.width).h(size.height).child(overlay)),
            )
            .with_priority(120)
            .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::window;
    use super::*;
    use gpui::{KeyBinding, TestAppContext, VisualTestContext, WindowHandle};

    fn quit_shortcut() -> &'static str {
        if cfg!(target_os = "macos") {
            "cmd-q"
        } else {
            "ctrl-q"
        }
    }

    fn quit_count(visual: &mut VisualTestContext) -> usize {
        visual.update(|_, cx| cx.try_global::<crate::QuitCount>().map_or(0, |c| c.0))
    }

    fn shell_with_quit_bindings(
        cx: &mut TestAppContext,
    ) -> (WindowHandle<Shell>, VisualTestContext, i64, i64) {
        let (window, a, b) = window(cx);
        let mut visual = VisualTestContext::from_window(window.into(), cx);
        visual.update(|_, cx| {
            cx.set_reduce_motion(true);
            cx.bind_keys([KeyBinding::new(quit_shortcut(), crate::Quit, None)]);
            cx.on_action(|_: &crate::Quit, cx| crate::request_app_quit(cx));
            cx.set_global(crate::MainWindow(window));
            bind_keys(cx);
        });
        window
            .update(&mut visual, |shell, w, cx| {
                shell.open(a, w, cx);
                shell.focus_workspace(w, cx);
            })
            .unwrap();
        visual.run_until_parked();
        (window, visual, a, b)
    }

    #[test]
    fn blockers_format_headings_details_and_button_labels() {
        let agent = ActiveAgent {
            title: "Build fix".into(),
            project: Some("monocode".into()),
            status: "Working",
        };
        let term = ActiveTerminal {
            project: "api".into(),
            command: "cargo".into(),
        };

        let one_agent = QuitBlockers {
            agents: vec![agent.clone()],
            ..Default::default()
        };
        assert_eq!(one_agent.heading(), "1 agent is still working");
        assert_eq!(one_agent.cancel_label(), "Keep Running");
        assert_eq!(one_agent.confirm_label(), "Quit Anyway");

        let two_agents = QuitBlockers {
            agents: vec![agent.clone(), agent.clone()],
            ..Default::default()
        };
        assert_eq!(two_agents.heading(), "2 agents are still working");

        let one_term = QuitBlockers {
            terminals: vec![term.clone()],
            ..Default::default()
        };
        assert_eq!(one_term.heading(), "A process is still running in a terminal");

        let two_terms = QuitBlockers {
            terminals: vec![term.clone(), term.clone()],
            ..Default::default()
        };
        assert_eq!(
            two_terms.heading(),
            "2 processes are still running in terminals"
        );

        let mixed = QuitBlockers {
            agents: vec![agent],
            terminals: vec![term],
            unsaved_files: 2,
        };
        assert_eq!(mixed.heading(), "Work is still in progress");
        assert!(mixed.detail().contains("unsaved file edits will be lost"));

        let unsaved_only = QuitBlockers {
            unsaved_files: 1,
            ..Default::default()
        };
        assert_eq!(unsaved_only.heading(), "Quit with unsaved file edits?");
        assert_eq!(unsaved_only.cancel_label(), "Cancel");
        assert_eq!(unsaved_only.confirm_label(), "Quit Without Saving");
    }

    #[gpui::test]
    fn idle_app_quits_immediately_on_cmd_q(cx: &mut TestAppContext) {
        let (window, mut visual, _, _) = shell_with_quit_bindings(cx);
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();

        assert_eq!(quit_count(&mut visual), 1);
        window
            .update(&mut visual, |shell, _, _| {
                assert!(shell.quit_guard_blockers().is_none());
            })
            .unwrap();
    }

    #[gpui::test]
    fn working_agent_blocks_cmd_q_repeat_cmd_q_and_enter_until_explicit_click(
        cx: &mut TestAppContext,
    ) {
        let (window, mut visual, a, _) = shell_with_quit_bindings(cx);
        window
            .update(&mut visual, |shell, _, cx| {
                shell.sessions[&a].update(cx, |session, _| session.busy = true);
            })
            .unwrap();

        // First Cmd+Q opens the warning pop-up and does NOT quit.
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        window
            .update(&mut visual, |shell, _, _| {
                let blockers = shell
                    .quit_guard_blockers()
                    .expect("warning modal should be open");
                assert_eq!(blockers.agents.len(), 1);
                assert!(blockers.terminals.is_empty());
            })
            .unwrap();
        assert!(visual.debug_bounds("quit-guard-modal").is_some());

        // Repeating Cmd+Q while the modal is open must NEVER quit.
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        assert!(visual.debug_bounds("quit-guard-modal").is_some());

        // Pressing Enter selects the safe default (Keep Running) and never quits.
        visual.simulate_keystrokes("enter");
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        window
            .update(&mut visual, |shell, _, _| {
                assert!(shell.quit_guard_blockers().is_none());
            })
            .unwrap();

        // Cmd+Q opens it again; Escape dismisses without quitting.
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        assert!(visual.debug_bounds("quit-guard-modal").is_some());
        visual.simulate_keystrokes("escape");
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        assert!(visual.debug_bounds("quit-guard-modal").is_none());

        // Cmd+Q opens it again; clicking "Keep Running" dismisses without quitting.
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        let keep = visual
            .debug_bounds("quit-guard-cancel")
            .expect("Keep Running button");
        visual.simulate_click(keep.center(), Default::default());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        assert!(visual.debug_bounds("quit-guard-modal").is_none());

        // Only explicitly clicking "Quit Anyway" quits the app.
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        let confirm = visual
            .debug_bounds("quit-guard-confirm")
            .expect("Quit Anyway button");
        visual.simulate_click(confirm.center(), Default::default());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 1);
    }

    #[gpui::test]
    fn running_terminal_in_inactive_project_and_terminal_pane_block_quit(cx: &mut TestAppContext) {
        let (window, mut visual, a, _) = shell_with_quit_bindings(cx);
        let (dock_term, pane_term) = window
            .update(&mut visual, |shell, w, cx| {
                // Spawn a dock terminal in a DIFFERENT project than the active one.
                let other_project = "/tmp/other-build-project".to_owned();
                let dock_term = cx.new(|cx| Terminal::new(other_project.clone(), cx));
                dock_term.update(cx, |t, _| {
                    t.visible = false;
                    t.foreground = Some("cargo".into());
                });
                shell
                    .terminals
                    .entry(other_project)
                    .or_default()
                    .push(dock_term.clone());

                // Also spawn a terminal pane with a running dev server.
                let pane_term = cx.new(|cx| Terminal::new("/tmp/web-app".into(), cx));
                pane_term.update(cx, |t, _| t.foreground = Some("vite".into()));
                let pane_id = shell.workspace.next_pane_id();
                shell.workspace.terminal_panes.insert(
                    pane_id,
                    crate::workspace::TerminalPane {
                        owner: a,
                        cwd: "/tmp/web-app".into(),
                    },
                );
                shell.terminal_pane_views.insert(pane_id, pane_term.clone());
                shell.focus_workspace(w, cx);
                (dock_term, pane_term)
            })
            .unwrap();
        visual.run_until_parked();

        // Cmd+Q must detect BOTH inactive project dock terminal AND terminal pane.
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        window
            .update(&mut visual, |shell, _, _| {
                let blockers = shell
                    .quit_guard_blockers()
                    .expect("terminal processes must block quit");
                assert_eq!(blockers.terminals.len(), 2);
                assert!(blockers.terminals.iter().any(|t| {
                    t.project == "other-build-project" && t.command == "cargo"
                }));
                assert!(
                    blockers
                        .terminals
                        .iter()
                        .any(|t| t.project == "web-app" && t.command == "vite")
                );
            })
            .unwrap();

        // Dismiss, finish both terminal commands, then Cmd+Q quits cleanly.
        visual.simulate_keystrokes("escape");
        visual.run_until_parked();
        window
            .update(&mut visual, |_, _, cx| {
                dock_term.update(cx, |t, _| t.foreground = None);
                pane_term.update(cx, |t, _| t.foreground = None);
            })
            .unwrap();
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 1);
    }

    #[gpui::test]
    fn stopped_agent_quits_while_background_task_and_remote_mark_block_quit(
        cx: &mut TestAppContext,
    ) {
        let (window, mut visual, a, b) = shell_with_quit_bindings(cx);

        // Background task on an otherwise non-streaming session blocks quit.
        window
            .update(&mut visual, |shell, _, cx| {
                shell.sessions[&a].update(cx, |session, cx| {
                    session.set_background(
                        vec![monocode_core::provider::BackgroundTask {
                            id: "bg-1".into(),
                            description: "cargo test".into(),
                            command: Some("cargo test".into()),
                            agent: false,
                            nested: false,
                            started_at: 1,
                        }],
                        cx,
                    );
                });
                // Unloaded session with a running remote/orchestration mark also blocks quit.
                shell.remote_marks.insert(b, (true, false));
            })
            .unwrap();

        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        window
            .update(&mut visual, |shell, _, _| {
                let blockers = shell.quit_guard_blockers().expect("must block quit");
                assert_eq!(blockers.agents.len(), 2);
                assert!(
                    blockers
                        .agents
                        .iter()
                        .any(|agent| agent.status == "Background task")
                );
            })
            .unwrap();

        // Dismiss, clear background task & remote mark, mark a session as stopped: must quit.
        visual.simulate_keystrokes("escape");
        visual.run_until_parked();
        window
            .update(&mut visual, |shell, _, cx| {
                shell.sessions[&a].update(cx, |session, cx| {
                    session.clear_background();
                    session.busy = true;
                    session.stop_if_busy(cx);
                });
                shell.remote_marks.remove(&b);
            })
            .unwrap();
        visual.simulate_keystrokes(quit_shortcut());
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 1);
    }

    #[gpui::test]
    fn app_level_quit_request_routes_through_main_shell_guard(cx: &mut TestAppContext) {
        let (window, mut visual, a, _) = shell_with_quit_bindings(cx);
        window
            .update(&mut visual, |shell, _, cx| {
                shell.sessions[&a].update(cx, |session, _| session.busy = true);
            })
            .unwrap();

        // Simulates macOS Dock Quit (`applicationShouldTerminate:`), Mono status bar Quit,
        // or Cmd+Q pressed while a floating window (Quick Composer / Mono chat) is focused.
        visual.update(|_, cx| crate::request_app_quit(cx));
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        assert!(visual.debug_bounds("quit-guard-modal").is_some());

        // Repeating an OS/app quit request while open still refuses to quit.
        visual.update(|_, cx| crate::request_app_quit(cx));
        visual.run_until_parked();
        assert_eq!(quit_count(&mut visual), 0);
        assert!(visual.debug_bounds("quit-guard-modal").is_some());
    }
}
