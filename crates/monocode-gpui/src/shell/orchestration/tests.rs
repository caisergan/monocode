use super::*;
use crate::workspace::TitleTab;
use gpui::{TestAppContext, WindowHandle};
use monocode_core::agent::{Approval, Settings};
use std::sync::mpsc;

fn call(
    window: WindowHandle<Shell>,
    caller: i64,
    request: &str,
    action: &str,
    input: Value,
    cx: &mut TestAppContext,
) -> Result<Value, String> {
    let (reply, result) = mpsc::channel();
    window
        .update(cx, |shell, window, cx| {
            shell.handle_app_call(
                Call {
                    session: caller,
                    request_id: request.into(),
                    action: action.into(),
                    input,
                    reply,
                },
                window,
                cx,
            )
        })
        .unwrap();
    cx.run_until_parked();
    result.try_recv().expect("the agents action must settle")
}

/// A lead on the fixture provider: its own and its agents' turns fail at
/// once without starting a real CLI.
fn lead(cx: &mut TestAppContext) -> (WindowHandle<Shell>, i64, i64) {
    let (window, other, lead) = crate::shell::tests::window(cx);
    window
        .update(cx, |shell, _, cx| {
            for id in [lead, other] {
                shell.sessions[&id].update(cx, |v, _| v.summary.provider = "fixture".into());
            }
            shell.sessions[&lead].update(cx, |v, cx| {
                v.install_transfer(
                    Settings {
                        operator_enabled: true,
                        orchestrator_enabled: true,
                        ..Default::default()
                    },
                    None,
                    cx,
                )
            });
        })
        .unwrap();
    cx.run_until_parked();
    (window, other, lead)
}

fn wake_ups(window: WindowHandle<Shell>, lead: i64, cx: &mut TestAppContext) -> Vec<String> {
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead]
                .read(cx)
                .transcript
                .read(cx)
                .source_rows()
                .iter()
                .filter(|r| r.role == "mono-system")
                .map(|r| r.text.clone())
                .collect()
        })
        .unwrap()
}

#[gpui::test]
fn an_ordinary_thread_delegates_and_its_first_agent_makes_it_the_lead(cx: &mut TestAppContext) {
    let (window, _, caller) = crate::shell::tests::window(cx);
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&caller].update(cx, |v, _| v.summary.provider = "fixture".into());
        })
        .unwrap();
    cx.run_until_parked();
    // Without Operator or Orchestrator a thread has delegation and read-only
    // project/session inspection, while mutating Operator actions stay blocked.
    assert!(call(window, caller, "sessions-read-list", "sessions.list", json!({}), cx).is_ok());
    assert_eq!(
        call(
            window,
            caller,
            "sessions-write",
            "sessions.start",
            json!({"prompt":"Need operator","draft":true}),
            cx
        )
        .unwrap_err(),
        "Operator is not enabled for this thread."
    );
    let list = call(window, caller, "list-1", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["agents"], json!([]));
    window
        .update(cx, |shell, _, cx| {
            assert!(
                !shell.sessions[&caller]
                    .read(cx)
                    .settings
                    .orchestrator_enabled
            );
        })
        .unwrap();

    let started = call(
        window,
        caller,
        "start-api",
        "agents.start",
        json!({"name":"api","prompt":"Fix the login bug","workspace":"shared"}),
        cx,
    )
    .unwrap();
    assert!(
        started["lead"]
            .as_str()
            .unwrap()
            .starts_with("This thread now leads its agents")
    );
    let agent = started["sessionId"].as_i64().unwrap();
    window
        .update(cx, |shell, _, cx| {
            let lead = shell.sessions[&caller].read(cx);
            assert!(lead.settings.orchestrator_enabled && lead.settings.operator_enabled);
            assert!(!lead.settings.orchestrator, "no composer mode was selected");
            let saved = locked(&shell.store)
                .unwrap()
                .agent_settings(caller)
                .unwrap()
                .unwrap();
            assert!(saved.orchestrator_enabled && saved.operator_enabled);
            assert_eq!(shell.orchestration_summaries[&caller].tasks[0].name, "api");
        })
        .unwrap();
    // The new lead hears about its agent like any lead.
    let updates = wake_ups(window, caller, cx);
    assert_eq!(updates.len(), 1);
    assert!(updates[0].contains("api failed"));
    // A lead keeps Operator's actions, and later starts carry no lead note.
    assert!(call(window, caller, "sessions-2", "sessions.list", json!({}), cx).is_ok());
    let second = call(
        window,
        caller,
        "start-docs",
        "agents.start",
        json!({"name":"docs","prompt":"Write the README","workspace":"shared"}),
        cx,
    )
    .unwrap();
    assert!(second.get("lead").is_none());

    // An agent cannot start agents of its own, nor use other app actions.
    for (request, action, input) in [
        (
            "nested",
            "agents.start",
            json!({"name":"sub","prompt":"Help"}),
        ),
        ("models", "models.list", json!({})),
    ] {
        assert!(
            call(window, agent, request, action, input, cx)
                .unwrap_err()
                .starts_with("Agents cannot use MonoCode app actions")
        );
    }
}

#[gpui::test]
fn a_started_agent_opens_as_a_tab_beside_its_lead_and_leaves_with_close(cx: &mut TestAppContext) {
    let (window, _, lead) = lead(cx);
    let start = |name: &str, extra: Value, cx: &mut TestAppContext| {
        let mut input = json!({"name":name,"prompt":"Do it","workspace":"shared"});
        input
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let started = call(window, lead, name, "agents.start", input, cx).unwrap();
        started["sessionId"].as_i64().unwrap()
    };
    let tabs = |cx: &mut TestAppContext| {
        window
            .update(cx, |shell, _, cx| {
                shell
                    .strip_tabs(cx)
                    .iter()
                    .filter_map(TitleTab::session)
                    .collect::<Vec<_>>()
            })
            .unwrap()
    };
    let active = |cx: &mut TestAppContext| {
        window
            .update(cx, |shell, _, _| shell.workspace.active.unwrap())
            .unwrap()
    };
    let api = start("api", json!({}), cx);
    let docs = start("docs", json!({}), cx);
    assert_eq!(tabs(cx), [lead, api, docs]);
    assert_eq!(active(cx), lead, "a new agent leaves the lead in view");

    let web = start("web", json!({"reveal":true}), cx);
    assert_eq!(tabs(cx), [lead, api, docs, web]);
    assert_eq!(active(cx), web, "reveal still opens it");

    window
        .update(cx, |shell, w, cx| shell.open(lead, w, cx))
        .unwrap();
    cx.run_until_parked();
    call(
        window,
        lead,
        "close",
        "agents.close",
        json!({"name":"docs"}),
        cx,
    )
    .unwrap();
    assert_eq!(tabs(cx), [lead, api, web]);
    assert_eq!(active(cx), lead);
}

#[gpui::test]
fn sending_with_orchestrator_selected_makes_a_lead(cx: &mut TestAppContext) {
    let (window, _, caller) = crate::shell::tests::window(cx);
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&caller].update(cx, |v, cx| {
                v.summary.provider = "fixture".into();
                v.quick_submit(
                    "/orchestrator Lead this work".into(),
                    v.settings.clone(),
                    cx,
                );
                assert!(!v.settings.orchestrator);
                assert!(v.settings.orchestrator_enabled && v.settings.operator_enabled);
            });
        })
        .unwrap();
    cx.run_until_parked();
    let list = call(window, caller, "list-2", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["agents"], json!([]));
    // Unlike the old plan runner, a lead keeps its write access.
    assert!(
        call(
            window,
            caller,
            "note",
            "notes.write",
            json!({"title":"Plan","body":"Lead"}),
            cx
        )
        .is_ok()
    );
    // The flag survives a reload of its settings.
    window
        .update(cx, |shell, _, _| {
            let saved = locked(&shell.store)
                .unwrap()
                .agent_settings(caller)
                .unwrap()
                .unwrap();
            assert!(saved.orchestrator_enabled && !saved.orchestrator);
        })
        .unwrap();
}

#[gpui::test]
fn a_started_agent_reports_its_failed_turn_to_the_lead(cx: &mut TestAppContext) {
    let (window, _, lead) = lead(cx);
    let started = call(
        window,
        lead,
        "start-api",
        "agents.start",
        json!({"name":"api","prompt":"Fix the login bug","workspace":"shared"}),
        cx,
    )
    .unwrap();
    assert_eq!(started["name"], "api");
    assert_eq!(started["harness"], "codex");
    let id = started["sessionId"].as_i64().unwrap();
    window
        .update(cx, |shell, _, cx| {
            let task = &shell.orchestration_summaries[&lead].tasks[0];
            assert_eq!(
                (task.name.as_str(), task.status.as_str()),
                ("api", "failed")
            );
            assert!(shell.orchestration_worker(id));
            let worker = shell.sessions[&id].read(cx);
            assert_eq!(worker.summary.title, "api: Fix the login bug");
            assert!(!worker.settings.operator_enabled && !worker.settings.orchestrator_enabled);
            let rows = worker.transcript.read(cx).source_rows();
            assert!(rows[0].text.starts_with("You are agent `api`"));
            assert!(rows[0].text.ends_with("Fix the login bug"));
        })
        .unwrap();
    let updates = wake_ups(window, lead, cx);
    assert_eq!(updates.len(), 1, "one wake-up for one event");
    assert!(updates[0].starts_with("[Orchestration update]"));
    assert!(updates[0].contains("api failed"));
    assert!(updates[0].contains("Unknown provider: fixture"));

    assert!(
        call(
            window,
            lead,
            "start-again",
            "agents.start",
            json!({"name":"api","prompt":"Again","workspace":"shared"}),
            cx
        )
        .unwrap_err()
        .contains("already named api")
    );
    let list = call(window, lead, "list", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["agents"][0]["state"], "failed");
    assert!(
        list["agents"][0]["error"]
            .as_str()
            .unwrap()
            .contains("Unknown provider")
    );
    let read = call(
        window,
        lead,
        "read",
        "agents.read",
        json!({"name":"api"}),
        cx,
    )
    .unwrap();
    assert_eq!(read["view"], "last");
    assert!(
        read["finalMessage"]
            .as_str()
            .unwrap()
            .contains("Unknown provider")
    );
    // The wake-up already reported it, so a wait has nothing new.
    let waited = call(
        window,
        lead,
        "wait",
        "agents.wait",
        json!({"timeoutSeconds":0}),
        cx,
    )
    .unwrap();
    assert_eq!(waited["matched"], false);
    assert_eq!(waited["agents"][0]["state"], "failed");

    let closed = call(
        window,
        lead,
        "close",
        "agents.close",
        json!({"name":"api"}),
        cx,
    )
    .unwrap();
    assert_eq!(closed["closed"], true);
    window
        .update(cx, |shell, _, cx| {
            assert_eq!(
                shell.orchestration_summaries[&lead].tasks[0].status,
                "closed"
            );
            // The lead's past agents still say how its work ended.
            assert_eq!(
                shell.orchestration_summaries[&lead].tasks[0]
                    .outcome
                    .as_deref(),
                Some("failed")
            );
            assert!(shell.sessions[&id].read(cx).summary.archived);
            assert!(
                locked(&shell.store)
                    .unwrap()
                    .sessions()
                    .unwrap()
                    .iter()
                    .any(|s| s.id == id && s.archived)
            );
        })
        .unwrap();
    // A closed agent stays readable by name, from its saved transcript, but
    // nothing else can drive it.
    window
        .update(cx, |shell, _, _| {
            shell.sessions.remove(&id);
        })
        .unwrap();
    let list = call(window, lead, "list-closed", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["agents"], json!([]));
    assert_eq!(list["closedAgentNames"], json!(["api"]));
    let read = call(
        window,
        lead,
        "read-closed",
        "agents.read",
        json!({"name":"api"}),
        cx,
    )
    .unwrap();
    assert_eq!(read["sessionId"], id);
    assert_eq!(read["state"], "closed");
    assert_eq!(read["outcome"], "failed");
    assert_eq!(read["view"], "last");
    assert!(
        read["finalMessage"]
            .as_str()
            .unwrap()
            .contains("Unknown provider")
    );
    let history = call(
        window,
        lead,
        "read-closed-history",
        "agents.read",
        json!({"name":"api","view":"history"}),
        cx,
    )
    .unwrap();
    assert_eq!(history["state"], "closed");
    assert_eq!(history["sessionId"], id);
    assert!(history.to_string().contains("Fix the login bug"));
    window
        .update(cx, |shell, _, _| {
            assert!(
                !shell.sessions.contains_key(&id),
                "reading a closed agent does not load its chat"
            );
        })
        .unwrap();
    assert!(
        call(
            window,
            lead,
            "prompt-closed",
            "agents.prompt",
            json!({"name":"api","prompt":"More"}),
            cx
        )
        .unwrap_err()
        .contains("No open agent")
    );
    assert!(
        call(
            window,
            lead,
            "read-unknown",
            "agents.read",
            json!({"name":"nobody"}),
            cx
        )
        .unwrap_err()
        .contains("No open or closed agent")
    );
    // A closed agent's name is free again, and the open agent wins the read.
    let second = call(
        window,
        lead,
        "start-reuse",
        "agents.start",
        json!({"name":"api","prompt":"Second try","workspace":"shared"}),
        cx,
    )
    .unwrap()["sessionId"]
        .as_i64()
        .unwrap();
    assert_ne!(second, id);
    let read = call(
        window,
        lead,
        "read-reused",
        "agents.read",
        json!({"name":"api"}),
        cx,
    )
    .unwrap();
    assert_eq!(read["sessionId"], second);
    assert_ne!(read["state"], "closed");
    assert!(read.get("outcome").is_none());
    // With both closed, the name means the newest.
    call(
        window,
        lead,
        "close-reused",
        "agents.close",
        json!({"name":"api"}),
        cx,
    )
    .unwrap();
    let read = call(
        window,
        lead,
        "read-newest",
        "agents.read",
        json!({"name":"api"}),
        cx,
    )
    .unwrap();
    assert_eq!(read["sessionId"], second);
    assert_eq!(read["state"], "closed");
    let list = call(window, lead, "list-both", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["closedAgents"], 2);
    assert_eq!(list["closedAgentNames"], json!(["api"]));
}

#[gpui::test]
fn the_lead_waits_steers_and_decides_for_a_working_agent(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    window
        .update(cx, |shell, _, cx| {
            // The user is writing to the lead, so updates wait for it.
            shell.sessions[&lead].update(cx, |v, cx| {
                v.input.update(cx, |i, cx| i.set_text("typing".into(), cx))
            });
            shell.save_summary(
                lead,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "web".into(),
                        title: "web: UI".into(),
                        provider: "fixture".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            shell.sessions[&worker].update(cx, |v, cx| {
                v.busy = true;
                cx.emit(SessionChanged);
            });
        })
        .unwrap();
    cx.run_until_parked();
    let read = call(
        window,
        lead,
        "read",
        "agents.read",
        json!({"name":"web"}),
        cx,
    )
    .unwrap();
    assert_eq!(
        (read["state"].as_str(), read["view"].as_str()),
        (Some("working"), Some("activity"))
    );
    assert_eq!(
        read["activity"]["latestText"],
        "History loaded when the adjacent tab becomes active"
    );

    // A blocking wait is answered by the next event.
    let (reply, waited) = mpsc::channel();
    window
        .update(cx, |shell, window, cx| {
            shell.handle_app_call(
                Call {
                    session: lead,
                    request_id: "wait-1".into(),
                    action: "agents.wait".into(),
                    input: json!({"names":["web"],"timeoutSeconds":30}),
                    reply,
                },
                window,
                cx,
            )
        })
        .unwrap();
    cx.run_until_parked();
    assert!(waited.try_recv().is_err(), "nothing has happened yet");
    let decisions = window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| {
                v.test_wait_for_approval(
                    Approval {
                        id: "req-1".into(),
                        title: "Run command".into(),
                        detail: "npm install".into(),
                        can_remember: false,
                        remembers: Vec::new(),
                    },
                    cx,
                )
            })
        })
        .unwrap();
    cx.run_until_parked();
    let event = waited.try_recv().unwrap().unwrap();
    assert_eq!(event["matched"], true);
    assert_eq!(event["events"][0]["event"], "blocked");
    assert_eq!(event["events"][0]["needsInput"]["requestId"], "req-1");
    assert_eq!(event["events"][0]["needsInput"]["detail"], "npm install");

    // A blocked agent refuses prompts until the lead decides.
    assert!(
        call(
            window,
            lead,
            "p1",
            "agents.prompt",
            json!({"name":"web","prompt":"Hurry"}),
            cx
        )
        .unwrap_err()
        .contains("decide it first")
    );
    assert!(
        call(
            window,
            lead,
            "a1",
            "agents.approve",
            json!({"name":"web","decision":"session"}),
            cx
        )
        .unwrap_err()
        .contains("cannot be allowed for the session")
    );
    let approved = call(
        window,
        lead,
        "a2",
        "agents.approve",
        json!({"name":"web","decision":"allow"}),
        cx,
    )
    .unwrap();
    assert_eq!(approved["requestId"], "req-1");
    assert!(matches!(
        decisions.try_recv().unwrap().decision,
        Decision::Allow
    ));

    // The turn ends while the lead is busy: the event waits for it, and a
    // wait takes it instead of a wake-up.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();
    assert!(wake_ups(window, lead, cx).is_empty());
    let finished = call(
        window,
        lead,
        "w2",
        "agents.wait",
        json!({"timeoutSeconds":0}),
        cx,
    )
    .unwrap();
    assert_eq!(finished["events"][0]["event"], "finished");
    assert_eq!(finished["agents"][0]["state"], "idle");

    // Its next task starts a turn; the fixture fails it, and the now idle
    // lead hears about it.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, cx| {
                v.input.update(cx, |i, cx| i.set_text(String::new(), cx))
            });
        })
        .unwrap();
    let prompted = call(
        window,
        lead,
        "p2",
        "agents.prompt",
        json!({"name":"web","prompt":"Add tests"}),
        cx,
    )
    .unwrap();
    assert_eq!(prompted["delivered"], "turn");
    let updates = wake_ups(window, lead, cx);
    assert_eq!(updates.len(), 1);
    assert!(updates[0].contains("web failed"));
    assert!(
        !updates[0].contains("web finished"),
        "the waited event is not sent again"
    );
}

#[gpui::test]
fn a_stop_the_lead_asked_for_is_not_news(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    window
        .update(cx, |shell, _, cx| {
            shell.save_summary(
                lead,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "db".into(),
                        title: "db: Migrations".into(),
                        provider: "fixture".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            shell.sessions[&worker].update(cx, |v, cx| {
                v.busy = true;
                cx.emit(SessionChanged);
            });
        })
        .unwrap();
    cx.run_until_parked();
    let queued = call(
        window,
        lead,
        "q",
        "agents.prompt",
        json!({"name":"db","prompt":"Also check indexes","mode":"queue"}),
        cx,
    )
    .unwrap();
    assert_eq!(queued["delivered"], "queued");
    let stopped = call(window, lead, "s", "agents.stop", json!({"name":"db"}), cx).unwrap();
    assert_eq!(stopped["stopped"], true);
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();
    window
        .update(cx, |shell, _, cx| {
            assert_eq!(
                shell.orchestration_summaries[&lead].tasks[0].status,
                "stopped"
            );
            assert!(!shell.orchestration_summaries[&lead].live);
            assert_eq!(
                shell.sessions[&worker].read(cx).agent_held_messages(),
                (1, true)
            );
        })
        .unwrap();
    assert!(wake_ups(window, lead, cx).is_empty());
    let list = call(window, lead, "l", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["agents"][0]["state"], "stopped");
    assert_eq!(list["agents"][0]["heldMessages"], 1);
    assert_eq!(list["unreportedEvents"], 0);
}

#[gpui::test]
fn parallel_starts_cannot_share_a_name(cx: &mut TestAppContext) {
    let (window, _, lead) = lead(cx);
    let start = |request: &str, reply| Call {
        session: lead,
        request_id: request.into(),
        action: "agents.start".into(),
        input: json!({"name":"api","prompt":"Build it","workspace":"shared"}),
        reply,
    };
    let (first, first_result) = mpsc::channel();
    let (second, second_result) = mpsc::channel();
    window
        .update(cx, |shell, window, cx| {
            // Both arrive before the first one's session exists.
            shell.handle_app_call(start("one", first), window, cx);
            shell.handle_app_call(start("two", second), window, cx);
        })
        .unwrap();
    cx.run_until_parked();
    assert!(first_result.try_recv().unwrap().is_ok());
    assert!(
        second_result
            .try_recv()
            .unwrap()
            .unwrap_err()
            .contains("already named api")
    );
    window
        .update(cx, |shell, _, _| {
            assert_eq!(shell.orchestration_summaries[&lead].tasks.len(), 1);
            assert!(shell.orchestrations.starting.is_empty());
        })
        .unwrap();
}

#[gpui::test]
fn reading_a_finished_agent_counts_as_its_update_and_open_shows_it(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, cx| {
                v.input.update(cx, |i, cx| i.set_text("typing".into(), cx))
            });
            shell.save_summary(
                lead,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "web".into(),
                        title: "web: UI".into(),
                        provider: "fixture".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            shell.sessions[&worker].update(cx, |v, cx| {
                v.busy = true;
                cx.emit(SessionChanged);
            });
        })
        .unwrap();
    cx.run_until_parked();
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();
    let list = call(window, lead, "l1", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["unreportedEvents"], 1);
    let read = call(window, lead, "r", "agents.read", json!({"name":"web"}), cx).unwrap();
    assert_eq!(read["view"], "last");
    let list = call(window, lead, "l2", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["unreportedEvents"], 0, "the lead already read it");

    // The user's draft in an idle agent's composer is left alone.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| {
                v.input
                    .update(cx, |i, cx| i.set_text("my own note".into(), cx))
            });
        })
        .unwrap();
    let prompted = call(
        window,
        lead,
        "p",
        "agents.prompt",
        json!({"name":"web","prompt":"Next task"}),
        cx,
    )
    .unwrap();
    assert_eq!(prompted["delivered"], "turn");
    window
        .update(cx, |shell, _, cx| {
            let worker = shell.sessions[&worker].read(cx);
            assert_eq!(worker.input.read(cx).content, "my own note");
            assert!(
                worker
                    .transcript
                    .read(cx)
                    .source_rows()
                    .iter()
                    .any(|r| r.role == "user" && r.text == "Next task")
            );
        })
        .unwrap();

    let opened = call(window, lead, "o", "agents.open", json!({"name":"web"}), cx).unwrap();
    assert_eq!(opened["opened"], true);
    window
        .update(cx, |shell, _, _| {
            assert_eq!(shell.workspace.active, Some(worker))
        })
        .unwrap();
}

#[gpui::test]
fn deleting_an_agents_session_retires_it_from_its_lead(cx: &mut TestAppContext) {
    let (window, _, lead) = lead(cx);
    let started = call(
        window,
        lead,
        "start",
        "agents.start",
        json!({"name":"api","prompt":"Build it","workspace":"shared"}),
        cx,
    )
    .unwrap();
    let id = started["sessionId"].as_i64().unwrap();
    window
        .update(cx, |shell, window, cx| shell.delete_session(id, window, cx))
        .unwrap();
    cx.run_until_parked();
    let list = call(window, lead, "list", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["agents"], json!([]));
    assert_eq!(list["closedAgents"], 1);
    assert_eq!(list["closedAgentNames"], json!([]));
    assert!(
        call(
            window,
            lead,
            "read",
            "agents.read",
            json!({"name":"api"}),
            cx
        )
        .unwrap_err()
        .contains("was deleted")
    );
}

#[gpui::test]
fn plain_request_ids_decide_and_user_decisions_are_not_news(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    window
        .update(cx, |shell, _, cx| {
            // The lead is busy, so events wait in its mailbox.
            shell.sessions[&lead].update(cx, |v, cx| {
                v.input.update(cx, |i, cx| i.set_text("typing".into(), cx))
            });
            shell.save_summary(
                lead,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "docs".into(),
                        title: "docs: README".into(),
                        provider: "fixture".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
        })
        .unwrap();
    cx.run_until_parked();
    // Claude's request ids reach the session JSON-encoded.
    let approval = |id: &str| Approval {
        id: format!("\"{id}\""),
        title: "Allow Bash?".into(),
        detail: "python3 -c 'print(1)'".into(),
        can_remember: true,
        remembers: vec!["Bash(python3 -c 'print(1)')".into()],
    };
    let decisions = window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker]
                .update(cx, |v, cx| v.test_wait_for_approval(approval("w-1"), cx))
        })
        .unwrap();
    cx.run_until_parked();
    let list = call(window, lead, "l1", "agents.list", json!({}), cx).unwrap();
    let pending = &list["agents"][0]["needsInput"][0];
    assert_eq!(pending["requestId"], "w-1");
    assert_eq!(pending["decisions"], json!(["allow", "session", "deny"]));
    assert_eq!(list["agents"][0]["runtimeMode"], "supervised");
    assert_eq!(list["unreportedEvents"], 1);

    // The user allows it in the agent's chat before the lead gets to it: the
    // lead's "needs input" event is dropped, not sent later as a wake-up.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| {
                assert!(v.decide_notification_request("\"w-1\"", Decision::Allow, cx))
            })
        })
        .unwrap();
    cx.run_until_parked();
    assert!(matches!(
        decisions.try_recv().unwrap().decision,
        Decision::Allow
    ));
    let list = call(window, lead, "l2", "agents.list", json!({}), cx).unwrap();
    assert_eq!(list["unreportedEvents"], 0);
    let late = call(
        window,
        lead,
        "a1",
        "agents.approve",
        json!({"name":"docs","requestId":"w-1","decision":"allow"}),
        cx,
    )
    .unwrap_err();
    assert!(late.contains("no longer pending"), "{late}");

    // The next request is decided by its plain id, as needsInput shows it.
    let decisions = window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker]
                .update(cx, |v, cx| v.test_wait_for_approval(approval("w-2"), cx))
        })
        .unwrap();
    cx.run_until_parked();
    let approved = call(
        window,
        lead,
        "a2",
        "agents.approve",
        json!({"name":"docs","requestId":"w-2","decision":"session"}),
        cx,
    )
    .unwrap();
    assert_eq!(approved["requestId"], "w-2");
    assert!(matches!(
        decisions.try_recv().unwrap().decision,
        Decision::Session
    ));

    // Once the lead is free, only news reaches it.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, cx| {
                v.input.update(cx, |i, cx| i.set_text(String::new(), cx))
            });
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();
    let updates = wake_ups(window, lead, cx);
    assert_eq!(updates.len(), 1, "{updates:?}");
    assert!(updates[0].contains("docs finished"));
    assert!(!updates[0].contains("needs input"), "{}", updates[0]);
}

#[gpui::test]
fn a_busy_lead_queues_its_agents_updates_for_the_next_turn(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    window
        .update(cx, |shell, _, cx| {
            shell.save_summary(
                lead,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "docs".into(),
                        title: "docs: README".into(),
                        provider: "fixture".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            // The agent runs, then the lead starts its own turn (polling or
            // working): its composer is empty, so only the turn blocks delivery.
            shell.sessions[&worker].update(cx, |v, cx| v.test_begin_turn(cx));
            shell.sessions[&lead].update(cx, |v, cx| v.test_begin_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();

    // The agent finishes while the lead is mid-turn.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();

    // Nothing is sent into the running turn, but the update is queued behind it
    // instead of being lost while the lead never reaches idle.
    assert!(
        wake_ups(window, lead, cx).is_empty(),
        "no update turn starts while the lead is busy"
    );
    window
        .update(cx, |shell, _, cx| {
            assert!(
                shell.sessions[&lead]
                    .read(cx)
                    .has_pending_coordinator_report(),
                "the finished-agent update waits in the lead's queue"
            );
        })
        .unwrap();
}

#[gpui::test]
fn a_busy_steerable_antigravity_lead_receives_agent_updates_mid_turn_via_steer(
    cx: &mut TestAppContext,
) {
    let (window, worker, lead) = lead(cx);
    let lead_controls = window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, _| v.summary.provider = "antigravity".into());
            shell.save_summary(
                lead,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "docs".into(),
                        title: "docs: README".into(),
                        provider: "fixture".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            shell.sessions[&worker].update(cx, |v, cx| v.test_begin_turn(cx));
            shell.sessions[&lead].update(cx, |v, cx| v.test_begin_steerable_turn(cx))
        })
        .unwrap();
    cx.run_until_parked();

    // The worker finishes while the Antigravity lead is mid-turn and ready.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();

    let control = lead_controls
        .try_recv()
        .expect("busy steerable Antigravity lead must receive update mid-turn via steer");
    let Decision::Steer(msg) = control.decision else {
        panic!("expected Decision::Steer, got {:?}", control.decision);
    };
    assert!(msg.internal, "steered update must be marked internal");
    assert!(msg.steer, "steered update must be marked steer");
    assert!(
        msg.text.starts_with("[Orchestration update]"),
        "unexpected steer text: {}",
        msg.text
    );
    assert!(msg.text.contains("docs finished"), "{}", msg.text);

    // Once the runtime delivers the steer, has_pending_coordinator_report clears
    // so subsequent worker updates can also be delivered.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, cx| v.test_deliver_follow_up(&msg.id, cx));
        })
        .unwrap();
    cx.run_until_parked();
    window
        .update(cx, |shell, _, cx| {
            assert!(
                !shell.sessions[&lead]
                    .read(cx)
                    .has_pending_coordinator_report(),
                "delivered steer must clear pending coordinator report"
            );
        })
        .unwrap();

    // A second worker completion steers again cleanly.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_begin_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();
    let second = lead_controls
        .try_recv()
        .expect("subsequent worker update must also steer once the first is delivered");
    assert!(matches!(second.decision, Decision::Steer(m) if m.internal && m.text.contains("docs finished")));
}

#[gpui::test]
fn a_busy_non_steerable_lead_queues_agent_updates_even_when_ready(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    let lead_controls = window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, _| v.summary.provider = "grok".into());
            shell.save_summary(
                lead,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "docs".into(),
                        title: "docs: README".into(),
                        provider: "fixture".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            shell.sessions[&worker].update(cx, |v, cx| v.test_begin_turn(cx));
            shell.sessions[&lead].update(cx, |v, cx| v.test_begin_steerable_turn(cx))
        })
        .unwrap();
    cx.run_until_parked();

    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker].update(cx, |v, cx| v.test_end_turn(cx));
        })
        .unwrap();
    cx.run_until_parked();

    assert!(
        lead_controls.try_recv().is_err(),
        "non-steerable grok lead must not receive Decision::Steer"
    );
    assert!(wake_ups(window, lead, cx).is_empty());
    window
        .update(cx, |shell, _, cx| {
            assert!(
                shell.sessions[&lead]
                    .read(cx)
                    .has_pending_coordinator_report(),
                "non-steerable lead must keep the update queued for the next turn"
            );
        })
        .unwrap();
}

#[gpui::test]
fn a_remote_leads_capabilities_seed_a_started_remote_worker_for_turn_1_steering(
    cx: &mut TestAppContext,
) {
    let (window, _, lead_id) = lead(cx);
    let remote_cwd = "remote://env-steer/home/me/repo";
    let (worker_id, worker_controls) = window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead_id].update(cx, |v, _| {
                v.summary.provider = "antigravity".into();
                v.summary.cwd = remote_cwd.into();
                v.seed_remote_capabilities(
                    [
                        "sessions.steer".to_owned(),
                        monocode_core::remote::protocol::HOST_APP_ACCESS_CAPABILITY.to_owned(),
                    ]
                    .into_iter()
                    .collect(),
                    ["antigravity".to_owned()].into_iter().collect(),
                    true,
                );
            });
            let worker_summary = {
                let store = locked(&shell.store).unwrap();
                let project = store
                    .remember_remote_project(
                        "env-steer",
                        &json!({"id": "proj-1", "cwd": "/home/me/repo", "name": "repo"}),
                    )
                    .unwrap();
                let mut summary = store.create("antigravity", &project.key).unwrap();
                summary.has_messages = true;
                summary
            };
            let worker_id = worker_summary.id;
            shell.save_summary(
                lead_id,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker_id),
                        name: "api".into(),
                        title: "api: Implement feature".into(),
                        provider: "antigravity".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            shell.launch_started_agent(
                lead_id,
                worker_summary,
                Settings::default(),
                Some("Implement feature".into()),
                None,
                "antigravity",
                cx,
            );
            let worker = shell.sessions[&worker_id].read(cx);
            let (caps, steer_providers, online) = worker.remote_capabilities();
            assert!(caps.contains("sessions.steer"));
            assert!(steer_providers.contains("antigravity"));
            assert!(online);
            assert!(
                worker.turn_takes_steer(),
                "newly started remote antigravity worker must inherit Turn 1 steering capability"
            );
            let controls = shell.sessions[&worker_id].update(cx, |v, cx| {
                v.loaded = true;
                v.test_begin_steerable_turn(cx)
            });
            (worker_id, controls)
        })
        .unwrap();
    cx.run_until_parked();

    // During Turn 1, agents.prompt steers the running remote antigravity worker.
    let prompted = call(
        window,
        lead_id,
        "steer-turn-1",
        "agents.prompt",
        json!({"name": "api", "prompt": "Also cover the edge case"}),
        cx,
    )
    .unwrap();
    assert_eq!(prompted["sessionId"], worker_id);
    assert_eq!(prompted["delivered"], "steer");
    let control = worker_controls
        .try_recv()
        .expect("remote worker must receive Decision::Steer during Turn 1");
    assert!(matches!(
        control.decision,
        Decision::Steer(ref m) if m.text == "Also cover the edge case"
    ));

    // A remote lead whose host does not list antigravity in steerProviders seeds
    // a remote worker that falls back to queued delivery on Turn 1.
    let (window_old, _, lead_old) = lead(cx);
    let worker_b_controls = window_old
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead_old].update(cx, |v, _| {
                v.summary.provider = "antigravity".into();
                v.summary.cwd = remote_cwd.into();
                v.seed_remote_capabilities(
                    ["sessions.steer".to_owned()].into_iter().collect(),
                    ["codex".to_owned()].into_iter().collect(),
                    true,
                );
            });
            let worker_summary = {
                let store = locked(&shell.store).unwrap();
                let project = store
                    .remember_remote_project(
                        "env-steer",
                        &json!({"id": "proj-1", "cwd": "/home/me/repo", "name": "repo"}),
                    )
                    .unwrap();
                let mut summary = store.create("antigravity", &project.key).unwrap();
                summary.has_messages = true;
                summary
            };
            let worker_b_id = worker_summary.id;
            shell.save_summary(
                lead_old,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker_b_id),
                        name: "web".into(),
                        title: "web: UI".into(),
                        provider: "antigravity".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            shell.launch_started_agent(
                lead_old,
                worker_summary,
                Settings::default(),
                Some("Build UI".into()),
                None,
                "antigravity",
                cx,
            );
            let worker = shell.sessions[&worker_b_id].read(cx);
            assert!(
                !worker.turn_takes_steer(),
                "remote antigravity worker must not steer when host only lists codex"
            );
            shell.sessions[&worker_b_id].update(cx, |v, cx| {
                v.loaded = true;
                v.test_begin_steerable_turn(cx)
            })
        })
        .unwrap();
    cx.run_until_parked();
    let queued = call(
        window_old,
        lead_old,
        "queue-turn-1",
        "agents.prompt",
        json!({"name": "web", "prompt": "Check spacing"}),
        cx,
    )
    .unwrap();
    assert_eq!(queued["delivered"], "queued");
    assert!(worker_b_controls.try_recv().is_err());
}

#[gpui::test]
fn remote_help_mailbox_preservation_watch_seeding_and_host_orchestration_mirroring(
    cx: &mut TestAppContext,
) {
    let (window, worker, lead) = lead(cx);
    // F-13: remote caller gets REMOTE_HELP omitting local-only sessions.* actions.
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, _| {
                v.summary.cwd = "remote://env-1/work/repo".into();
                v.remote_state.online = false;
            });
            shell.session_summaries.get_mut(&lead).unwrap().cwd =
                "remote://env-1/work/repo".into();
            shell.sessions[&worker].update(cx, |v, _| {
                v.summary.cwd = "remote://env-1/work/repo".into();
            });
            shell.session_summaries.get_mut(&worker).unwrap().cwd =
                "remote://env-1/work/repo".into();
        })
        .unwrap();
    let help = call(
        window,
        lead,
        "help-remote",
        "help",
        json!({"topic": "agents"}),
        cx,
    )
    .unwrap();
    let help_text = help["help"].as_str().unwrap();
    assert!(help_text.contains("agents.start"));
    assert!(!help_text.contains("sessions.start"));

    // B2-4: offline remote lead cannot accept managed runs; mailbox events stay intact.
    window
        .update(cx, |shell, _, cx| {
            shell.orchestrations.leads.entry(lead).or_default().mailbox.push(Event {
                session: worker,
                name: "api".into(),
                kind: EventKind::Finished,
                at: 1_000,
                report: String::new(),
                elapsed: None,
            });
            shell.deliver_agent_events(lead, cx);
            assert_eq!(
                shell.orchestrations.leads[&lead].mailbox.len(),
                1,
                "mailbox must not be drained while remote lead is offline"
            );
        })
        .unwrap();

    // B2-5: startup recovery seeds Watch state from persisted SummaryTask status.
    window
        .update(cx, |shell, _, _| {
            shell.orchestration_summaries.insert(
                lead,
                Summary {
                    live: true,
                    tasks: vec![SummaryTask {
                        session: Some(worker),
                        name: "api".into(),
                        title: "api: Fix bug".into(),
                        provider: "codex".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                },
            );
            shell.orchestrations.watches.clear();
            shell.seed_startup_orchestration_watches();
            assert_eq!(
                shell.orchestrations.watches[&worker].state,
                State::Working
            );
        })
        .unwrap();

    // Part 2: mirroring host OrchestrationInfo updates rail summary, remote_marks,
    // attached tabs, and suppresses desktop wake-ups for sessions.orchestration hosts.
    window
        .update(cx, |shell, w, cx| {
            shell.open(lead, w, cx);
            shell.remote_host_orchestration_envs.insert("env-1".into());
            shell
                .remote_host_ids
                .insert(("env-1".into(), "host-worker-1".into()), worker);
            assert!(shell.is_host_orchestrated_lead(lead, cx));
            shell.mirror_host_orchestration(
                lead,
                &json!({
                    "enabled": true,
                    "live": true,
                    "driver": "host",
                    "agents": [{
                        "sessionId": "host-worker-1",
                        "name": "backend",
                        "title": "backend: Ship API",
                        "harness": "codex",
                        "model": "codex:gpt-5.4",
                        "status": "blocked",
                        "waiting": "approval"
                    }]
                }),
                cx,
            );
            let mirrored = &shell.orchestration_summaries[&lead];
            assert!(mirrored.live);
            assert_eq!(mirrored.tasks.len(), 1);
            assert_eq!(mirrored.tasks[0].session, Some(worker));
            assert_eq!(mirrored.tasks[0].name, "backend");
            assert_eq!(mirrored.tasks[0].status, "blocked");
            assert_eq!(shell.remote_marks.get(&worker), Some(&(false, true)));
            assert!(shell.workspace.tab_of(worker).is_some());

            // Desktop must not deliver duplicate wake-ups on host-orchestrated leads.
            let before = shell.sessions[&lead]
                .read(cx)
                .transcript
                .read(cx)
                .source_rows()
                .len();
            shell.orchestration_session_changed(lead, cx);
            let after = shell.sessions[&lead]
                .read(cx)
                .transcript
                .read(cx)
                .source_rows()
                .len();
            assert_eq!(before, after);
        })
        .unwrap();
}

#[gpui::test]
fn host_agents_get_chats_for_requests_and_reveals(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    let project = "remote://env-1/work/repo";
    window
        .update(cx, |shell, _, cx| {
            for id in [lead, worker] {
                shell.sessions[&id].update(cx, |v, _| v.summary.cwd = project.into());
                shell.session_summaries.get_mut(&id).unwrap().cwd = project.into();
            }
            shell.workspace.project = project.into();
            shell.remote_host_orchestration_envs.insert("env-1".into());
            shell
                .remote_host_ids
                .insert(("env-1".into(), "host-worker-1".into()), worker);
            // The agent's chat was never opened on this desktop.
            shell.sessions.remove(&worker);
            shell.mirror_host_orchestration(
                lead,
                &json!({
                    "enabled": true,
                    "live": true,
                    "driver": "host",
                    "agents": [
                        {"sessionId": "host-worker-1", "name": "backend", "harness": "codex",
                         "status": "blocked", "waiting": "approval"},
                        {"sessionId": "host-new", "name": "docs", "harness": "codex",
                         "status": "running"}
                    ]
                }),
                cx,
            );
            // Its request needs a loaded chat to raise the toast and badge.
            assert!(shell.sessions.contains_key(&worker));
            // An agent this desktop does not know yet makes it list the project.
            assert!(shell.remote_agent_lookups.contains_key(project));
        })
        .unwrap();
    cx.run_until_parked();

    let opened = call(
        window,
        lead,
        "open-unknown",
        "agents.open",
        json!({"name": "docs", "sessionId": "host-new"}),
        cx,
    )
    .unwrap();
    assert_eq!(opened["opened"], false);
    assert_eq!(opened["sessionId"], "host-new");
    window
        .update(cx, |shell, _, _| {
            assert!(
                shell
                    .pending_agent_reveals
                    .contains_key(&("env-1".to_owned(), "host-new".to_owned()))
            );
            // Once its project's index names it, the reveal is ready.
            shell
                .remote_host_ids
                .insert(("env-1".into(), "host-new".into()), worker);
            assert_eq!(shell.take_ready_agent_reveals("env-1"), vec![worker]);
            assert!(shell.pending_agent_reveals.is_empty());
        })
        .unwrap();
}

#[test]
fn extract_host_orchestration_info_accepts_direct_and_wrapped_replies() {
    let direct = json!({
        "enabled": true,
        "live": true,
        "driver": "host",
        "agents": [],
        "runningCount": 0,
        "blockedCount": 0,
        "failedCount": 0
    });
    assert_eq!(
        super::extract_host_orchestration_info(direct.clone()),
        Some(direct.clone())
    );
    assert_eq!(
        super::extract_host_orchestration_info(json!({ "orchestration": direct.clone() })),
        Some(direct)
    );
    assert_eq!(super::extract_host_orchestration_info(json!({ "ok": true })), None);
}

#[gpui::test]
fn worker_opened_pull_requests_link_to_their_orchestrator_lead(cx: &mut TestAppContext) {
    use monocode_core::{
        tool::{ToolCall, ToolState},
        transcript::Row,
    };
    let (window, _, lead_id) = lead(cx);
    let worker_id = window
        .update(cx, |shell, _, cx| {
            let worker_summary = locked(&shell.store)
                .unwrap()
                .create("antigravity", "/tmp")
                .unwrap();
            let worker_id = worker_summary.id;
            shell
                .session_summaries
                .insert(worker_id, worker_summary.clone());
            shell.add_loaded(worker_summary, cx);
            shell.save_summary(
                lead_id,
                Summary {
                    tasks: vec![SummaryTask {
                        session: Some(worker_id),
                        name: "pr-worker".into(),
                        title: "pr-worker: Open PR".into(),
                        provider: "antigravity".into(),
                        model: None,
                        status: "running".into(),
                        outcome: None,
                    }],
                    live: true,
                },
                cx,
            );
            // Put the worker into the running state first so settling emits Finished.
            shell.sessions[&worker_id].update(cx, |v, cx| {
                v.loaded = true;
                v.busy = true;
                cx.emit(crate::conversation::SessionChanged);
            });
            worker_id
        })
        .unwrap();
    cx.run_until_parked();

    let mut run_cmd = ToolCall::new("agy_worker_pr", "Create PR");
    run_cmd.display = Some(json!({
        "name": "run_command",
        "title": "Create PR",
        "kind": "execute"
    }));
    run_cmd.input = json!({
        "CommandLine": "gh pr create --title 'Fix orchestrator PR' --fill",
        "Cwd": "/tmp"
    })
    .to_string();
    run_cmd.output = "https://github.com/acme/app/pull/51\n".into();
    run_cmd.state = ToolState::Completed;

    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&worker_id].update(cx, |v, cx| {
                let rows = vec![
                    Row {
                        role: "user".into(),
                        text: "Open a PR for the fix".into(),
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
                v.transcript.update(cx, |t, cx| t.patch(0, rows, cx));
                v.busy = false;
                cx.emit(crate::conversation::SessionChanged);
            });
        })
        .unwrap();
    cx.run_until_parked();

    let (lead_pr, summary_pr, stored_pr) = window
        .update(cx, |shell, _, cx| {
            let lead_pr = shell.sessions[&lead_id]
                .read(cx)
                .summary
                .work_item
                .as_ref()
                .map(|w| (w.repo.clone(), w.number));
            let summary_pr = shell
                .session_summaries
                .get(&lead_id)
                .and_then(|s| s.work_item.as_ref())
                .map(|w| (w.repo.clone(), w.number));
            let stored_pr = locked(&shell.store)
                .unwrap()
                .sessions()
                .unwrap()
                .into_iter()
                .find(|s| s.id == lead_id)
                .and_then(|s| s.work_item)
                .map(|w| (w.repo, w.number));
            (lead_pr, summary_pr, stored_pr)
        })
        .unwrap();
    assert_eq!(lead_pr, Some(("acme/app".into(), 51)));
    assert_eq!(summary_pr, Some(("acme/app".into(), 51)));
    assert_eq!(stored_pr, Some(("acme/app".into(), 51)));

    // Manually removing the link from the lead stays removed even when the agent is closed.
    window
        .update(cx, |shell, _, cx| {
            shell.orchestrations.backfilled_leads.insert(lead_id);
            if let Some(summary) = shell.session_summaries.get_mut(&lead_id) {
                summary.work_item = None;
            }
            shell.sessions[&lead_id].update(cx, |v, _| v.summary.work_item = None);
            let _ = locked(&shell.store)
                .unwrap()
                .set_work_item(lead_id, None);
        })
        .unwrap();
    let closed = call(
        window,
        lead_id,
        "close-pr-worker",
        "agents.close",
        json!({"name": "pr-worker"}),
        cx,
    )
    .unwrap();
    assert_eq!(closed["closed"], true);
    let after_close = window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead_id].read(cx).summary.work_item.clone()
        })
        .unwrap();
    assert_eq!(after_close, None);
}

#[gpui::test]
fn saved_unlinked_orchestrator_lead_backfills_pr_from_past_agent_on_load(cx: &mut TestAppContext) {
    use monocode_core::{
        tool::{ToolCall, ToolState},
        transcript::Row,
    };
    let (window, _, lead_id) = lead(cx);
    let mut run_cmd = ToolCall::new("agy_past_pr", "Run run_command");
    run_cmd.input = json!({
        "CommandLine": "gh pr create --fill",
        "Cwd": "/tmp"
    })
    .to_string();
    run_cmd.output = "https://github.com/acme/app/pull/62\n".into();
    run_cmd.state = ToolState::Completed;

    window
        .update(cx, |shell, _, cx| {
            let past_worker = {
                let mut store = locked(&shell.store).unwrap();
                let worker = store.create("antigravity", "/tmp").unwrap();
                store
                    .write_rows(
                        worker.id,
                        0,
                        &[
                            Row {
                                role: "user".into(),
                                text: "Open PR".into(),
                                first: true,
                                sent_at: None,
                            },
                            Row {
                                role: "tool".into(),
                                text: serde_json::to_string(&run_cmd).unwrap(),
                                first: true,
                                sent_at: None,
                            },
                        ],
                    )
                    .unwrap();
                worker
            };
            shell
                .session_summaries
                .insert(past_worker.id, past_worker.clone());
            shell.orchestrations.backfilled_leads.remove(&lead_id);
            let mut task = SummaryTask {
                session: Some(past_worker.id),
                name: "past-worker".into(),
                title: "past-worker: Fix".into(),
                provider: "antigravity".into(),
                model: None,
                status: "done".into(),
                outcome: Some("done".into()),
            };
            task.close();
            shell.save_summary(
                lead_id,
                Summary {
                    tasks: vec![task],
                    live: false,
                },
                cx,
            );
            // Simulate opening / loading the saved unlinked lead.
            shell.sessions[&lead_id].update(cx, |_, cx| {
                cx.emit(crate::conversation::SessionChanged);
            });
        })
        .unwrap();
    cx.run_until_parked();

    let (lead_pr, stored_pr) = window
        .update(cx, |shell, _, cx| {
            let lead_pr = shell.sessions[&lead_id]
                .read(cx)
                .summary
                .work_item
                .as_ref()
                .map(|w| (w.repo.clone(), w.number));
            let stored_pr = locked(&shell.store)
                .unwrap()
                .sessions()
                .unwrap()
                .into_iter()
                .find(|s| s.id == lead_id)
                .and_then(|s| s.work_item)
                .map(|w| (w.repo, w.number));
            (lead_pr, stored_pr)
        })
        .unwrap();
    assert_eq!(lead_pr, Some(("acme/app".into(), 62)));
    assert_eq!(stored_pr, Some(("acme/app".into(), 62)));
}

#[gpui::test]
fn waiting_string_and_history_unloaded_blocked_remote_agents_reload(cx: &mut TestAppContext) {
    let (window, worker, lead) = lead(cx);
    let project = "remote://env-wait/work/repo";
    window
        .update(cx, |shell, _, cx| {
            for id in [lead, worker] {
                shell.sessions[&id].update(cx, |v, _| v.summary.cwd = project.into());
                shell.session_summaries.get_mut(&id).unwrap().cwd = project.into();
            }
            shell.workspace.project = project.into();
            shell
                .remote_host_orchestration_envs
                .insert("env-wait".into());
            shell
                .remote_host_ids
                .insert(("env-wait".into(), "host-worker-evicted".into()), worker);
            // Simulate an already-created view whose history was evicted.
            shell.sessions[&worker].update(cx, |v, _| {
                v.loaded = true;
                v.test_set_history_unloaded(true);
                v.loading = false;
            });
            // Host reports `waiting: "approval"` string even when status is "running".
            shell.mirror_host_orchestration(
                lead,
                &json!({
                    "enabled": true,
                    "live": true,
                    "driver": "host",
                    "agents": [{
                        "sessionId": "host-worker-evicted",
                        "name": "api",
                        "harness": "codex",
                        "status": "running",
                        "waiting": "approval"
                    }]
                }),
                cx,
            );
            assert_eq!(
                shell.remote_marks.get(&worker),
                Some(&(true, true)),
                "string waiting=\"approval\" must mark the agent as waiting"
            );
            assert!(
                shell.sessions[&worker].read(cx).loading,
                "evicted history_unloaded remote agent must reload when blocked"
            );
        })
        .unwrap();
}

#[gpui::test]
fn pending_agent_reveals_enforce_ttl_project_guard_and_mid_flight_rerun(cx: &mut TestAppContext) {
    use std::time::{Duration, Instant};
    let (window, worker, lead) = lead(cx);
    let project = "remote://env-rev/work/repo";
    window
        .update(cx, |shell, _, cx| {
            for id in [lead, worker] {
                shell.sessions[&id].update(cx, |v, _| v.summary.cwd = project.into());
                shell.session_summaries.get_mut(&id).unwrap().cwd = project.into();
            }
            shell.workspace.project = project.into();
            shell
                .remote_host_ids
                .insert(("env-rev".into(), "host-expired".into()), worker);
            shell
                .remote_host_ids
                .insert(("env-rev".into(), "host-other-project".into()), worker);
            shell
                .remote_host_ids
                .insert(("env-rev".into(), "host-fresh".into()), worker);

            let base = Instant::now();
            // 1. Expired reveal (> 20 s) is pruned and never returned.
            shell.pending_agent_reveals.insert(
                ("env-rev".into(), "host-expired".into()),
                crate::shell::remote_sessions::PendingAgentReveal {
                    project: project.into(),
                    requested_at: base,
                },
            );
            assert!(
                shell
                    .take_ready_agent_reveals_at("env-rev", base + Duration::from_secs(21))
                    .is_empty()
            );
            assert!(shell.pending_agent_reveals.is_empty());

            // 2. Reveal whose project the user left is consumed without hijacking focus.
            shell.pending_agent_reveals.insert(
                ("env-rev".into(), "host-other-project".into()),
                crate::shell::remote_sessions::PendingAgentReveal {
                    project: "remote://env-rev/work/other".into(),
                    requested_at: base,
                },
            );
            assert!(
                shell
                    .take_ready_agent_reveals_at("env-rev", base + Duration::from_secs(2))
                    .is_empty()
            );
            assert!(shell.pending_agent_reveals.is_empty());

            // 3. Fresh reveal matching the active project opens cleanly.
            shell.pending_agent_reveals.insert(
                ("env-rev".into(), "host-fresh".into()),
                crate::shell::remote_sessions::PendingAgentReveal {
                    project: project.into(),
                    requested_at: base,
                },
            );
            assert_eq!(
                shell.take_ready_agent_reveals_at("env-rev", base + Duration::from_secs(5)),
                vec![worker]
            );
            assert!(shell.pending_agent_reveals.is_empty());

            // 4. Mid-flight refresh dedupe queues one follow-up refresh instead of dropping or overlapping.
            shell.remote_refreshes_in_flight.insert(project.into());
            shell.refresh_remote_project(project.into(), cx);
            assert!(shell.remote_refreshes_in_flight.contains(project));
            assert!(shell.remote_refresh_queued.contains(project));
        })
        .unwrap();
}

#[gpui::test]
fn remote_agent_lookup_uses_exponential_backoff_and_resets_on_id_change_or_sse(
    cx: &mut TestAppContext,
) {
    use std::collections::BTreeSet;
    use std::time::{Duration, Instant};
    let (window, _, _) = lead(cx);
    let project = "remote://env-backoff/work/repo";
    window
        .update(cx, |shell, _, _| {
            let t0 = Instant::now();
            let set_a: BTreeSet<String> = ["host-a".to_owned()].into_iter().collect();

            // Attempt 1 fires immediately -> next backoff is 3 s.
            assert!(shell.should_lookup_remote_agents_at(project, set_a.clone(), t0));
            assert!(!shell.should_lookup_remote_agents_at(
                project,
                set_a.clone(),
                t0 + Duration::from_secs(2)
            ));
            // Attempt 2 at +3 s -> next backoff is 6 s.
            let t1 = t0 + Duration::from_secs(3);
            assert!(shell.should_lookup_remote_agents_at(project, set_a.clone(), t1));
            assert!(!shell.should_lookup_remote_agents_at(
                project,
                set_a.clone(),
                t1 + Duration::from_secs(5)
            ));
            // Attempt 3 at +6 s -> next backoff is 12 s.
            let t2 = t1 + Duration::from_secs(6);
            assert!(shell.should_lookup_remote_agents_at(project, set_a.clone(), t2));
            assert!(!shell.should_lookup_remote_agents_at(
                project,
                set_a.clone(),
                t2 + Duration::from_secs(11)
            ));
            // Attempt 4 at +12 s -> next backoff is 30 s.
            let t3 = t2 + Duration::from_secs(12);
            assert!(shell.should_lookup_remote_agents_at(project, set_a.clone(), t3));
            assert!(!shell.should_lookup_remote_agents_at(
                project,
                set_a.clone(),
                t3 + Duration::from_secs(29)
            ));
            // Attempt 5 at +30 s -> next backoff caps at 60 s.
            let t4 = t3 + Duration::from_secs(30);
            assert!(shell.should_lookup_remote_agents_at(project, set_a.clone(), t4));
            assert!(!shell.should_lookup_remote_agents_at(
                project,
                set_a.clone(),
                t4 + Duration::from_secs(59)
            ));
            let t5 = t4 + Duration::from_secs(60);
            assert!(shell.should_lookup_remote_agents_at(project, set_a.clone(), t5));

            // Changing the unknown host ID set resets backoff immediately.
            let set_ab: BTreeSet<String> = ["host-a".to_owned(), "host-b".to_owned()]
                .into_iter()
                .collect();
            assert!(shell.should_lookup_remote_agents_at(
                project,
                set_ab.clone(),
                t5 + Duration::from_millis(10)
            ));

            // SSE event for the environment resets backoff immediately as well.
            assert!(!shell.should_lookup_remote_agents_at(
                project,
                set_ab.clone(),
                t5 + Duration::from_millis(20)
            ));
            shell.reset_remote_agent_lookup_backoff_for_env("env-backoff");
            assert!(shell.should_lookup_remote_agents_at(
                project,
                set_ab,
                t5 + Duration::from_millis(20)
            ));
        })
        .unwrap();
}

#[gpui::test]
fn orchestrator_composer_toggle_defers_enable_and_mirrors_enabled_bidirectionally(
    cx: &mut TestAppContext,
) {
    let (window, _, lead) = lead(cx);
    let project = "remote://env-h5/work/repo";
    window
        .update(cx, |shell, _, cx| {
            shell.sessions[&lead].update(cx, |v, cx| {
                v.summary.cwd = project.into();
                v.settings.orchestrator = false;
                v.settings.orchestrator_enabled = false;
                v.seed_remote_capabilities(
                    [monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY.to_owned()]
                        .into_iter()
                        .collect(),
                    Default::default(),
                    true,
                );
                // Toggling /orchestrator on then off before sending must NOT set orchestrator_enabled.
                v.toggle_mode("orchestrator", cx);
                assert!(v.settings.orchestrator);
                assert!(!v.settings.orchestrator_enabled);
                v.toggle_mode("orchestrator", cx);
                assert!(!v.settings.orchestrator);
                assert!(!v.settings.orchestrator_enabled);
            });
            shell.session_summaries.get_mut(&lead).unwrap().cwd = project.into();

            // Enabling on the host mirrors true; disabling on the host (even with empty agents)
            // mirrors false back onto the Desktop view.
            shell.mirror_host_orchestration(
                lead,
                &json!({"enabled": true, "live": false, "driver": "host", "agents": []}),
                cx,
            );
            assert!(shell.sessions[&lead].read(cx).settings.orchestrator_enabled);

            shell.mirror_host_orchestration(
                lead,
                &json!({"enabled": false, "live": false, "driver": "host", "agents": []}),
                cx,
            );
            assert!(
                !shell.sessions[&lead].read(cx).settings.orchestrator_enabled,
                "disabling orchestration remotely must reset Desktop orchestrator_enabled"
            );
        })
        .unwrap();
}

#[gpui::test]
fn unloaded_remote_working_agent_appears_in_live_agents_and_transitions_to_done(
    cx: &mut TestAppContext,
) {
    let (window, worker, lead) = lead(cx);
    let remote_project = "remote://env-h6/work/repo";
    window
        .update(cx, |shell, _, cx| {
            for id in [lead, worker] {
                shell.sessions[&id].update(cx, |v, _| v.summary.cwd = remote_project.into());
                shell.session_summaries.get_mut(&id).unwrap().cwd = remote_project.into();
            }
            // User is viewing a completely different local project.
            shell.workspace.project = "/work/other-local".into();
            shell.remote_host_orchestration_envs.insert("env-h6".into());
            shell
                .remote_host_ids
                .insert(("env-h6".into(), "host-worker-bg".into()), worker);
            // Worker tab was never opened (unloaded).
            shell.sessions.remove(&worker);

            shell.mirror_host_orchestration(
                lead,
                &json!({
                    "enabled": true,
                    "live": true,
                    "driver": "host",
                    "agents": [{
                        "sessionId": "host-worker-bg",
                        "name": "worker",
                        "title": "worker: Ship feature",
                        "harness": "codex",
                        "status": "running"
                    }]
                }),
                cx,
            );

            // Cross-project background list includes the remote project with active orchestration.
            assert_eq!(
                shell.active_remote_background_projects(),
                vec![remote_project.to_owned()]
            );

            // Unloaded working remote agent appears in the sidebar Working rollup.
            let working = shell.live_agents(cx);
            assert!(
                working
                    .iter()
                    .any(|a| a.id == worker && a.activity == "Working"),
                "unloaded working remote agent must appear in live_agents"
            );

            // When it completes on the host, it leaves Working and lands in Done + unseen_finished.
            shell.mirror_host_orchestration(
                lead,
                &json!({
                    "enabled": true,
                    "live": false,
                    "driver": "host",
                    "agents": [{
                        "sessionId": "host-worker-bg",
                        "name": "worker",
                        "title": "worker: Ship feature",
                        "harness": "codex",
                        "status": "completed"
                    }]
                }),
                cx,
            );
            assert!(
                shell.live_agents(cx).iter().all(|a| a.id != worker),
                "completed remote agent must leave live_agents"
            );
            let done = shell.done_agents(cx);
            assert!(
                done.iter().any(|a| a.id == worker && a.unseen),
                "completed unloaded remote agent must appear in done_agents as unseen"
            );
            assert!(shell.unseen_finished.contains(&worker));
        })
        .unwrap();
}

#[gpui::test]
fn sse_host_events_load_blocked_unloaded_agent_and_trigger_background_project_sync(
    cx: &mut TestAppContext,
) {
    use monocode_core::remote::{HostEvent, HostSessionEvent};
    let (window, worker, lead) = lead(cx);
    let remote_project = "remote://env-sse/work/repo";
    window
        .update(cx, |shell, _, cx| {
            for id in [lead, worker] {
                shell.sessions[&id].update(cx, |v, _| v.summary.cwd = remote_project.into());
                shell.session_summaries.get_mut(&id).unwrap().cwd = remote_project.into();
            }
            // User is viewing a different local project.
            shell.workspace.project = "/work/local-other".into();
            shell
                .remote_project_keys
                .insert(("env-sse".into(), "proj-sse".into()), remote_project.into());
            shell
                .remote_host_ids
                .insert(("env-sse".into(), "host-worker-sse".into()), worker);
            shell.sessions.remove(&worker);

            // Pre-mark the background project as in-flight so handle_host_event queues
            // an immediate follow-up refresh without needing a real TCP host.
            shell
                .remote_refreshes_in_flight
                .insert(remote_project.into());

            // Session event reporting pending approval loads the unloaded worker immediately
            // and queues a refresh for its background remote project.
            shell.handle_host_event(
                "env-sse",
                HostEvent::Session(HostSessionEvent {
                    session_id: "host-worker-sse".into(),
                    project_id: "proj-sse".into(),
                    status: "running".into(),
                    version: 4,
                    has_pending_approval: true,
                    has_pending_question: false,
                }),
                cx,
            );
            assert!(
                shell.sessions.contains_key(&worker),
                "SSE pending approval event must materialize unloaded remote agent"
            );
            assert!(
                shell.remote_refresh_queued.contains(remote_project),
                "SSE event must schedule background remote project sync even when inactive"
            );

            // Orchestration event also schedules background project sync and clears lookup backoff.
            shell.remote_refresh_queued.clear();
            shell.remote_agent_lookups.insert(
                remote_project.into(),
                crate::shell::remote_sessions::RemoteAgentLookupState {
                    unknown_ids: ["host-unknown".to_owned()].into_iter().collect(),
                    attempts: 3,
                    last_attempt: std::time::Instant::now(),
                },
            );
            shell.handle_host_event(
                "env-sse",
                HostEvent::Orchestration {
                    lead_session_id: "host-lead-sse".into(),
                    project_id: "proj-sse".into(),
                },
                cx,
            );
            assert!(shell.remote_refresh_queued.contains(remote_project));
            assert!(
                !shell.remote_agent_lookups.contains_key(remote_project),
                "SSE event must reset unknown-agent lookup backoff"
            );
        })
        .unwrap();
}
