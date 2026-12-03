//! UI invariants around the host-owned conversation and the next local draft.
use super::*;
use gpui::TestAppContext;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Mutex;

fn conversation(cx: &mut TestAppContext) -> Entity<Conversation> {
    let store = monocode_core::store::Store::open(Path::new(":memory:")).unwrap();
    let mut summary = store.create("codex", "/test-project").unwrap();
    summary.cwd = "remote://remote-ui-tests/home/me/project".into();
    cx.update(|cx| {
        cx.new(|cx| {
            let mut view = Conversation::new(summary, Arc::new(Mutex::new(store)), cx);
            view.loaded = true;
            view.remote_state.online = true;
            view.remote_state.capabilities =
                ["sessions.draft", "sessions.plan", "attachments.upload"]
                    .into_iter()
                    .map(str::to_owned)
                    .collect();
            view.input.update(cx, |input, cx| {
                input.set_text("Keep this next message".into(), cx)
            });
            view
        })
    })
}

#[gpui::test]
fn offline_pending_and_busy_guards_preserve_typed_message(cx: &mut TestAppContext) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            for (loaded, online, pending, busy, expected) in [
                (
                    false,
                    true,
                    false,
                    false,
                    "Wait for this remote conversation",
                ),
                (true, false, false, false, "machine is offline"),
                (true, true, true, false, "command needs confirmation"),
                (true, true, false, true, "remote turn to stop"),
            ] {
                view.loaded = loaded;
                view.remote_state.online = online;
                view.remote_state.pending = pending;
                view.busy = busy;
                view.stopping = busy;
                view.send(cx);
                assert!(view.status.contains(expected), "{}", view.status);
                assert_eq!(view.input.read(cx).content, "Keep this next message");
                assert!(view.follow_ups.state.messages.is_empty());
                assert!(view.transcript.read(cx).source_rows().is_empty());
            }
            view.busy = false;
            view.stopping = false;
        })
    });
}

#[gpui::test]
fn a_running_remote_turn_takes_messages_by_steer_or_queue(cx: &mut TestAppContext) {
    let view = conversation(cx);
    cx.update(|cx| {
        // Without saved preferences, follow-ups steer.
        view.update(cx, |view, cx| {
            view.summary.has_messages = true;
            view.busy = true;
            // A host without sessions.steer keeps the message for after the turn.
            view.send(cx);
            let messages = &view.follow_ups.state.messages;
            assert_eq!(messages.len(), 1);
            assert!(!messages[0].steer, "{}", view.status);
            // One that steers this provider hands the next message to the turn.
            view.remote_state
                .capabilities
                .insert("sessions.steer".into());
            view.remote_state.steer_providers.insert("codex".into());
            view.input
                .update(cx, |input, cx| input.set_text("change course".into(), cx));
            assert_eq!(
                view.follow_up_action(false, cx),
                Some(("Steer", "queue-steer"))
            );
            view.send(cx);
            assert!(view.follow_ups.state.messages[1].steer);
        })
    });
}

#[gpui::test]
fn remote_turn_takes_steer_and_driven_message_follow_host_steer_providers(cx: &mut TestAppContext) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.summary.has_messages = true;
            view.busy = true;
            view.follow_ups.state.paused = true;

            // Remote codex requires both sessions.steer and codex in steer_providers.
            assert!(!view.turn_takes_steer());
            assert_eq!(
                view.driven_message("without capability".into(), true, None, None, cx),
                Ok(agents::Delivery::Queued)
            );
            assert!(!view.follow_ups.state.messages.last().unwrap().steer);

            view.remote_state.steer_providers.insert("codex".into());
            assert!(
                !view.turn_takes_steer(),
                "steer_providers without sessions.steer capability must not steer"
            );

            view.remote_state
                .capabilities
                .insert("sessions.steer".into());
            assert!(view.turn_takes_steer());
            assert_eq!(
                view.driven_message("with capability and provider".into(), true, None, None, cx),
                Ok(agents::Delivery::Steer)
            );
            assert!(view.follow_ups.state.messages.last().unwrap().steer);

            // An Antigravity remote chat connected to a host without antigravity in steer_providers queues.
            view.summary.provider = "antigravity".into();
            assert!(!view.turn_takes_steer());
            assert_eq!(
                view.driven_message("older host".into(), true, None, None, cx),
                Ok(agents::Delivery::Queued)
            );
            assert!(!view.follow_ups.state.messages.last().unwrap().steer);

            view.remote_state
                .steer_providers
                .insert("antigravity".into());
            assert!(view.turn_takes_steer());
            assert_eq!(
                view.driven_message("updated host".into(), true, None, None, cx),
                Ok(agents::Delivery::Steer)
            );
            assert!(view.follow_ups.state.messages.last().unwrap().steer);

            // Busy remote draft_action routes to remote_draft_action and never marks a local steer.
            view.follow_ups.state.draft = Some(monocode_core::follow_up::Message {
                id: "remote-draft".into(),
                text: "Draft text".into(),
                ..Default::default()
            });
            let before = view.follow_ups.state.messages.len();
            view.draft_action(true, cx);
            assert_eq!(view.follow_ups.state.messages.len(), before);
            assert!(view.follow_ups.state.draft.is_some());
        })
    });
}

#[gpui::test]
fn remote_capability_and_command_guards_keep_composer_and_attachments(cx: &mut TestAppContext) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.remote_state.capabilities.clear();
            view.attachments = vec![PathBuf::from("/home/me/design.png")];
            assert!(view.remote_send_guard(cx));
            assert!(view.status.contains("attachments"));
            assert_eq!(view.attachments.len(), 1);
            view.attachments.clear();
            view.settings.plan = true;
            assert!(view.remote_send_guard(cx));
            assert!(view.status.contains("Plan mode"));
            view.settings.plan = false;
            view.follow_ups.draft_selected = true;
            assert!(view.remote_send_guard(cx));
            assert!(view.status.contains("save drafts"));
            view.follow_ups.draft_selected = false;
            for command in [
                "/operator delegate this",
                "/orchestrate a task",
                "/add-to-folder name",
            ] {
                view.input
                    .update(cx, |input, cx| input.set_text(command.into(), cx));
                assert!(view.remote_send_guard(cx));
                assert_eq!(view.input.read(cx).content.as_ref(), command);
            }
        })
    });
}

#[gpui::test]
fn restoring_host_saved_draft_preserves_the_next_typed_message(cx: &mut TestAppContext) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.install_remote_draft(&json!({"session": {"blocks": [
            {"id": "saved-remote-draft", "role": "user", "draft": true, "text": "Saved on the host"}
        ]}}), cx);
            let draft = view.follow_ups.state.draft.as_ref().unwrap();
            assert_eq!(draft.id, "saved-remote-draft");
            assert_eq!(draft.text, "Saved on the host");
            assert_eq!(view.input.read(cx).content, "Keep this next message");
            view.install_remote_draft(&json!({"session": {"blocks": []}}), cx);
            assert!(view.follow_ups.state.draft.is_none());
            assert_eq!(view.input.read(cx).content, "Keep this next message");
        })
    });
}

#[gpui::test]
fn dropping_remote_conversation_does_not_cancel_its_host_turn(cx: &mut TestAppContext) {
    let view = conversation(cx);
    let cancel = cx.update(|cx| view.read(cx).cancel.clone());
    cx.update(|_| drop(view));
    cx.run_until_parked();
    assert!(!cancel.load(Ordering::Relaxed));

    let local = conversation(cx);
    let local_cancel = cx.update(|cx| {
        local.update(cx, |view, _| {
            view.summary.cwd = "/local/project".into();
            view.cancel.clone()
        })
    });
    cx.update(|_| drop(local));
    cx.run_until_parked();
    assert!(local_cancel.load(Ordering::Relaxed));
}

struct HostFixture {
    client: Arc<monocode_core::remote::Connections>,
    store: Database,
    summary: monocode_core::store::Session,
    requests: Arc<Mutex<Vec<serde_json::Value>>>,
    stop: Arc<AtomicBool>,
    server: Option<std::thread::JoinHandle<()>>,
    directory: PathBuf,
    /// A running host turn goes idle after this many syncs.
    idle_after: Arc<std::sync::atomic::AtomicUsize>,
    /// From this sync on (0: never) the host reports a title it chose itself.
    rename_at: Arc<std::sync::atomic::AtomicUsize>,
}
impl HostFixture {
    fn new(running: bool, saved_draft: bool) -> Self {
        use std::io::{BufRead, Read, Write};
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let environment = format!("remote-ui-{}-{nonce}", std::process::id());
        let directory = std::env::temp_dir().join(&environment);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let descriptor = json!({"protocolVersion": 1, "environmentId": environment, "name": "UI test host", "providers": ["codex"], "capabilities": ["sessions.draft", "sessions.plan", "attachments.upload", "sessions.sync"]});
        let snapshot = json!({"projectId": "project", "revision": 1, "status": if running {"running"} else {"idle"}, "runId": if running {json!("host-run")} else {serde_json::Value::Null}, "updatedAt": 42,
            "session": {"id": "host-session", "title": "Conversation on host", "harness": "codex", "model": "codex:gpt-test", "runtimeMode": "supervised", "modelSettings": {}, "blocks": if saved_draft { json!([{ "id": "host-saved-draft", "role": "user", "draft": true, "text": "Saved host draft" }]) } else {json!([])} }
        });
        let initial = snapshot.clone();
        let requests = Arc::new(Mutex::new(vec![]));
        let received = requests.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let done = stop.clone();
        let idle_after = Arc::new(std::sync::atomic::AtomicUsize::new(1));
        let idles = idle_after.clone();
        let rename_at = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let renames = rename_at.clone();
        let server = std::thread::spawn(move || {
            let mut snapshot = snapshot;
            let mut syncs = 0;
            while !done.load(Ordering::Relaxed) {
                let (mut stream, _) = match listener.accept() {
                    Ok(value) => value,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                        continue;
                    }
                    Err(error) => panic!("host accept: {error}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                    .unwrap();
                let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':')
                        && key.eq_ignore_ascii_case("content-length")
                    {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
                received.lock().unwrap().push(request.clone());
                let result = match request["method"].as_str().unwrap() {
                    "environment.describe" => descriptor.clone(),
                    "sessions.sync" => {
                        syncs += 1;
                        let renamed = renames.load(Ordering::Relaxed);
                        if renamed > 0 && syncs >= renamed {
                            snapshot["session"]["title"] = json!("Named by the host");
                        }
                        if running && syncs > idles.load(Ordering::Relaxed) {
                            snapshot["status"] = json!("idle");
                            snapshot["runId"] = serde_json::Value::Null;
                            snapshot["revision"] = json!(2);
                        }
                        json!({"kind": "snapshot", "value": snapshot})
                    }
                    "commands.dispatch" => {
                        let command = &request["params"];
                        json!({"commandId": command["commandId"], "sessionId": "host-session", "revision": 2})
                    }
                    _ => json!({}),
                };
                let body = json!({"result": result}).to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
            }
        });
        let client = Arc::new(monocode_core::remote::Connections::new(&directory));
        client.connect(String::new(), url, "a".repeat(43)).unwrap();
        let store = monocode_core::store::Store::open(Path::new(":memory:")).unwrap();
        let project = store
            .remember_remote_project(
                &environment,
                &json!({"id": "project", "cwd": "/home/me/project", "name": "project"}),
            )
            .unwrap();
        let summary = store.register_remote_summary(&project, &initial).unwrap();
        Self {
            client,
            store: Arc::new(Mutex::new(store)),
            summary,
            requests,
            stop,
            server: Some(server),
            directory,
            idle_after,
            rename_at,
        }
    }
    fn conversation(&self, cx: &mut TestAppContext) -> Entity<Conversation> {
        cx.update(|cx| {
            cx.new(|cx| {
                let mut view = Conversation::new(self.summary.clone(), self.store.clone(), cx);
                view.remote_state.client = Some(self.client.clone());
                view.input.update(cx, |input, cx| {
                    input.set_text("Keep this next message".into(), cx)
                });
                view.load_remote(cx);
                view
            })
        })
    }
    fn wait(&self, view: &Entity<Conversation>, cx: &mut TestAppContext, settled: bool) {
        for _ in 0..1000 {
            cx.run_until_parked();
            if cx.update(|cx| {
                let view = view.read(cx);
                view.loaded && (!settled || (!view.busy && !view.remote_state.refreshing))
            }) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        cx.update(|cx| {
            panic!(
                "remote conversation did not settle: {}",
                view.read(cx).status
            )
        });
    }
}
impl Drop for HostFixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(server) = self.server.take() {
            let result = server.join();
            if !std::thread::panicking() {
                result.unwrap();
            }
        }
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

#[gpui::test]
fn snapshot_load_restores_host_draft_without_replacing_unsent_composer(cx: &mut TestAppContext) {
    let host = HostFixture::new(false, true);
    let view = host.conversation(cx);
    host.wait(&view, cx, true);
    cx.update(|cx| {
        let view = view.read(cx);
        assert!(view.remote_state.online);
        assert_eq!(view.summary.title, "Conversation on host");
        assert_eq!(
            view.follow_ups.state.draft.as_ref().unwrap().text,
            "Saved host draft"
        );
        assert_eq!(view.input.read(cx).content, "Keep this next message");
    });
    assert!(
        !host
            .requests
            .lock()
            .unwrap()
            .iter()
            .any(|r| r["method"] == "commands.dispatch")
    );
}

/// The GPUI test executor runs the remote observer inline, so the host itself
/// scripts the turn: it renames the conversation on sync 3 and goes idle on 4.
#[gpui::test]
fn a_host_title_change_reaches_the_busy_view_without_a_rename_request(cx: &mut TestAppContext) {
    let host = HostFixture::new(true, false);
    host.idle_after.store(3, Ordering::Relaxed);
    host.rename_at.store(3, Ordering::Relaxed);
    let view = host.conversation(cx);
    let seen = Arc::new(Mutex::new(Vec::<(bool, String)>::new()));
    let log = seen.clone();
    let _changes = cx.update(|cx| {
        cx.subscribe(&view, move |view, _: &SessionChanged, cx| {
            let view = view.read(cx);
            log.lock()
                .unwrap()
                .push((view.busy, view.summary.title.to_string()));
        })
    });
    host.wait(&view, cx, true);
    cx.update(|cx| {
        let view = view.read(cx);
        assert_eq!(view.summary.title, "Named by the host");
        assert_eq!(view.display_title(), "Named by the host");
    });
    let seen = seen.lock().unwrap();
    assert!(
        seen.contains(&(true, "Named by the host".to_owned())),
        "chrome must be told while the turn is still running: {seen:?}"
    );
    let requests = host.requests.lock().unwrap();
    assert!(
        !requests.iter().any(|r| matches!(
            r["method"].as_str(),
            Some("sessions.update" | "commands.dispatch")
        )),
        "a title from the host must never be written back: {requests:?}"
    );
    drop(requests);
    assert_eq!(
        host.store
            .lock()
            .unwrap()
            .remote_session(host.summary.id)
            .unwrap()
            .unwrap()
            .summary
            .title,
        "Named by the host"
    );
}

#[gpui::test]
fn opening_running_host_reattaches_without_dispatching_another_turn(cx: &mut TestAppContext) {
    let host = HostFixture::new(true, false);
    let view = host.conversation(cx);
    host.wait(&view, cx, true);
    cx.update(|cx| {
        let view = view.read(cx);
        assert!(view.remote_state.online);
        assert_eq!(view.input.read(cx).content, "Keep this next message");
        assert_eq!(
            view.remote_state.snapshot.as_ref().unwrap()["status"],
            "idle"
        );
        assert!(!view.cancel.load(Ordering::Relaxed));
    });
    let requests = host.requests.lock().unwrap();
    assert!(
        requests
            .iter()
            .filter(|r| r["method"] == "sessions.sync")
            .count()
            >= 2
    );
    assert!(!requests.iter().any(|r| r["method"] == "commands.dispatch"));
}

#[gpui::test]
fn explicit_retry_reuses_pending_command_and_preserves_new_composer_and_attachment(
    cx: &mut TestAppContext,
) {
    let host = HostFixture::new(false, false);
    let view = host.conversation(cx);
    host.wait(&view, cx, true);
    {
        let store = host.store.lock().unwrap();
        let mut remote = store.remote_session(host.summary.id).unwrap().unwrap();
        remote.outbox.push(json!({"type": "send", "commandId": "original-accepted-command", "sessionId": "host-session", "text": "Earlier message"}));
        store.save_remote_session(&remote).unwrap();
    }
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.remote_state.pending = true;
            view.attachments = vec![PathBuf::from("/unsent/new-attachment.png")];
            view.retry_remote(cx);
            assert_eq!(view.input.read(cx).content, "Keep this next message");
            assert_eq!(
                view.attachments,
                [PathBuf::from("/unsent/new-attachment.png")]
            );
        })
    });
    host.wait(&view, cx, true);
    let requests = host.requests.lock().unwrap();
    let dispatched: Vec<_> = requests
        .iter()
        .filter(|r| r["method"] == "commands.dispatch")
        .collect();
    assert_eq!(dispatched.len(), 1);
    assert_eq!(
        dispatched[0]["params"]["commandId"],
        "original-accepted-command"
    );
    assert_eq!(dispatched[0]["params"]["text"], "Earlier message");
    assert!(!requests.iter().any(|r| r["method"] == "attachments.upload"));
    drop(requests);
    cx.update(|cx| {
        let view = view.read(cx);
        assert_eq!(view.input.read(cx).content, "Keep this next message");
        assert_eq!(view.attachments.len(), 1);
    });
}

#[gpui::test]
fn rejected_message_restore_preserves_new_draft_then_restores_original_text_and_files(
    cx: &mut TestAppContext,
) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
        view.remote_state.rejected = Some(json!({
            "error": "Host rejected request: permission denied",
            "commands": [
                {"type": "configure", "commandId": "configure-original"},
                {"type": "send", "commandId": "send-original", "text": "Original rejected message"}
            ],
            "uploads": [{"commandId": "send-original", "path": "/original/rejected.png"}]
        }));
        view.attachments = vec![PathBuf::from("/new/unsent.png")];
        view.restore_remote_message(cx);
        assert_eq!(view.input.read(cx).content, "Keep this next message");
        assert_eq!(view.attachments, [PathBuf::from("/new/unsent.png")]);
        assert!(view.status.contains("Clear the composer"));

        view.input.update(cx, |input, cx| input.set_text(String::new(), cx));
        view.attachments.clear();
        view.restore_remote_message(cx);
        assert_eq!(view.input.read(cx).content, "Original rejected message");
        assert_eq!(view.attachments, [PathBuf::from("/original/rejected.png")]);
    })
    });
}

#[gpui::test]
fn ambiguous_legacy_requests_block_send_retry_and_restore_without_consuming_draft(
    cx: &mut TestAppContext,
) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.remote_state.rejected = Some(json!({
                "legacyRecovery": true,
                "error": "Open the original desktop to recover older pending requests.",
                "commands": [{"type": "send", "text": "Ambiguous original message"}]
            }));
            view.remote_state.pending = true;
            view.send(cx);
            view.retry_remote(cx);
            view.restore_remote_message(cx);
            assert_eq!(
                view.status,
                "Open the original desktop to recover older pending requests."
            );
            assert_eq!(view.input.read(cx).content, "Keep this next message");
            assert!(!view.busy);
            assert!(view.settings.remote_action.is_none());
            assert!(view.transcript.read(cx).source_rows().is_empty());
        })
    });
}

#[gpui::test]
fn remote_snapshot_refresh_preserves_measured_output_rate_and_prefers_host_rate(
    cx: &mut TestAppContext,
) {
    use monocode_core::agent::TurnInfo;
    use monocode_core::transcript::Row;

    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            // 1. Existing locally measured output_rate is preserved when host snapshot has None.
            let mut existing = HashMap::new();
            existing.insert(
                1,
                TurnInfo {
                    output_rate: Some(64.5),
                    duration_ms: 3000,
                    duration_known: true,
                    ..Default::default()
                },
            );
            let mut projected = HashMap::new();
            projected.insert(
                1,
                TurnInfo {
                    output_rate: None,
                    duration_ms: 3000,
                    duration_known: true,
                    ..Default::default()
                },
            );
            preserve_turn_output_rates(&mut projected, &[&existing]);
            assert_eq!(projected[&1].output_rate, Some(64.5));

            // 2. Host-supplied valid outputRate takes precedence over local rate.
            projected.get_mut(&1).unwrap().output_rate = Some(92.0);
            preserve_turn_output_rates(&mut projected, &[&existing]);
            assert_eq!(projected[&1].output_rate, Some(92.0));

            // 3. Invalid host outputRate falls back to valid existing rate.
            projected.get_mut(&1).unwrap().output_rate = Some(f64::NAN);
            preserve_turn_output_rates(&mut projected, &[&existing]);
            assert_eq!(projected[&1].output_rate, Some(64.5));

            // 3b. A rewound/replaced turn with different started_at or provider_turn_id
            //     must NOT inherit the previous turn's output_rate at the same row offset.
            existing.get_mut(&1).unwrap().started_at = Some(1_000);
            existing.get_mut(&1).unwrap().provider_turn_id = Some("turn-old".into());
            let mut replaced = HashMap::new();
            replaced.insert(
                1,
                TurnInfo {
                    started_at: Some(9_000),
                    provider_turn_id: Some("turn-new".into()),
                    duration_ms: 1500,
                    duration_known: true,
                    ..Default::default()
                },
            );
            preserve_turn_output_rates(&mut replaced, &[&existing]);
            assert_eq!(replaced[&1].output_rate, None);

            // 4. PreparedHistory::has_turn recognizes prompt turns and skips non-prompts.
            let history = crate::transcript::PreparedHistory::new(
                vec![
                    Row {
                        role: "user".into(),
                        text: "Hello".into(),
                        first: true,
                        sent_at: None,
                    },
                    Row {
                        role: "assistant".into(),
                        text: "World".into(),
                        first: true,
                        sent_at: None,
                    },
                ],
                false,
            );
            assert!(history.has_turn(1));
            assert!(!history.has_turn(0));
            assert!(!history.has_turn(2));
            let _ = (view, cx);
        });
    });
}

#[gpui::test]
fn remote_mid_turn_attach_targets_active_turn_and_seeds_baseline_and_detach_skips_stamp(
    cx: &mut TestAppContext,
) {
    use monocode_core::agent::TurnInfo;
    use monocode_core::transcript::Row;
    use std::time::{Duration, Instant};

    let row = |role: &str, text: &str| Row {
        role: role.into(),
        text: text.into(),
        first: true,
        sent_at: None,
    };

    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            // Snapshot loaded with completed turn 1 + already-running turn 2 with partial reply.
            let existing_rows = vec![
                row("user", "Turn 1"),
                row("assistant", "Turn 1 reply"),
                row("user", "Turn 2 prompt"),
                row("assistant", &"a".repeat(400)), // 100 tokens already present at attach time
            ];
            let mut turns = HashMap::new();
            turns.insert(
                1,
                TurnInfo {
                    duration_ms: 2000,
                    duration_known: true,
                    output_rate: Some(50.0),
                    ..Default::default()
                },
            );
            turns.insert(
                3,
                TurnInfo {
                    started_at: Some(1_000),
                    duration_known: false,
                    ..Default::default()
                },
            );
            view.transcript.update(cx, |t, cx| {
                t.set_turns(turns);
                t.install_prepared_history(
                    crate::transcript::PreparedHistory::new(existing_rows, false),
                    cx,
                );
            });

            // Attach to running remote turn via begin_turn with remote_action = attach.
            view.settings.remote_action = Some(json!({"type": "attach"}));
            view.begin_turn(cx);

            // live_start points at turn 2's prompt (row 2), NOT source.len() (4),
            // so active_turn() is Some(3) and pre-existing text is baseline-seeded.
            assert_eq!(view.transcript.read(cx).active_turn(), Some(3));
            assert!((view.transcript.read(cx).live_output_tokens() - 100.0).abs() < 1e-6);
            assert!(
                view.speed_read_out(cx).is_none(),
                "pre-existing partial text must not read as an instantaneous burst"
            );

            // Unchanged ticks at baseline (100 tokens) keep speed None.
            let mut at = Instant::now();
            at += Duration::from_millis(250);
            view.live_speed.sample(100.0, at);
            assert!(view.speed_read_out(cx).is_none());

            // Streaming new tokens above baseline (100 -> 200 at 100 tok/s) is measured cleanly.
            for tokens in [125.0, 150.0, 175.0, 200.0] {
                at += Duration::from_millis(250);
                view.live_speed.sample(tokens, at);
            }
            let (rate, state) = view.speed_read_out(cx).expect("post-attach live speed");
            assert_eq!(state, live_speed::SpeedState::Writing);
            assert!((rate - 100.0).abs() < 1e-6, "got {rate}");

            // Simulate remote detach: clear live_speed WITHOUT stamping incomplete output_rate.
            view.busy = false;
            view.remote_state.detached = true;
            view.transcript.update(cx, |t, cx| t.streaming(false, cx));
            let _ = view.end_live_speed(None);
            assert!(
                view.transcript.read(cx).turns[&3].output_rate.is_none(),
                "detached remote turn must not stamp an incomplete output_rate"
            );
            assert!(view.live_speed.reading().is_none());

            // Re-attach and settle cleanly: active_turn() receives the recorded output_rate.
            view.remote_state.detached = false;
            view.transcript
                .update(cx, |t, _| t.turns.get_mut(&3).unwrap().duration_known = false);
            view.settings.remote_action = Some(json!({"type": "attach"}));
            view.begin_turn(cx);
            assert_eq!(view.transcript.read(cx).active_turn(), Some(3));
            let mut at = Instant::now() - Duration::from_millis(750);
            for tokens in [125.0, 150.0, 175.0] {
                view.live_speed.sample(tokens, at);
                at += Duration::from_millis(250);
            }
            view.transcript.update(cx, |t, cx| {
                t.patch(3, vec![row("assistant", &"a".repeat(800))], cx);
            });
            let final_tokens = view.transcript.read(cx).live_output_tokens();
            view.busy = false;
            view.transcript.update(cx, |t, cx| t.streaming(false, cx));
            assert!(view.record_live_speed(None, Some(final_tokens), cx));
            let stamped = view.transcript.read(cx).turns[&3]
                .output_rate
                .expect("settled attached turn records output_rate");
            assert!(stamped > 0.0 && stamped.is_finite(), "got {stamped}");
        });
    });
}

fn settle_refresh(view: &Entity<Conversation>, cx: &mut TestAppContext) {
    for _ in 0..1000 {
        cx.run_until_parked();
        if !cx.update(|cx| view.read(cx).remote_state.refreshing) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("remote refresh did not finish");
}

#[gpui::test]
fn a_refresh_that_lands_after_a_turn_started_leaves_that_turns_state(cx: &mut TestAppContext) {
    let host = HostFixture::new(false, false);
    let view = host.conversation(cx);
    host.wait(&view, cx, true);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.refresh_remote_snapshot(cx);
            assert!(view.remote_state.refreshing);
            // A send starts while the refresh is out and journals its command.
            view.submission_generation = view.submission_generation.wrapping_add(1);
            view.status = "Working…".into();
        })
    });
    {
        let store = host.store.lock().unwrap();
        let mut remote = store.remote_session(host.summary.id).unwrap().unwrap();
        remote.outbox.push(
            json!({"type":"send","commandId":"in-flight","sessionId":"host-session","text":"Next"}),
        );
        store.save_remote_session(&remote).unwrap();
    }
    settle_refresh(&view, cx);
    cx.update(|cx| {
        let view = view.read(cx);
        // The refresh read the new turn's own outbox; it must not mark the
        // conversation as waiting for a Retry.
        assert!(!view.remote_state.pending);
        assert_eq!(view.status, "Working…");
    });
}

#[gpui::test]
fn rows_released_during_a_refresh_stay_released_and_keep_a_copy(cx: &mut TestAppContext) {
    let host = HostFixture::new(false, false);
    let view = host.conversation(cx);
    host.wait(&view, cx, true);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.refresh_remote_snapshot(cx);
            view.history_unloaded = true;
            view.release_remote_snapshot(cx);
        })
    });
    settle_refresh(&view, cx);
    cx.update(|cx| {
        let view = view.read(cx);
        assert!(view.history_unloaded, "a reload must restore the rows");
        assert!(view.remote_state.snapshot.is_none());
    });
    let machine = host.client.list().unwrap()[0].id.clone();
    assert!(
        host.client
            .recent_snapshot(&machine, "host-session", std::time::Duration::from_secs(60))
            .is_some(),
        "the reload asks the host only for what changed"
    );
}

#[gpui::test]
fn a_command_waiting_for_its_receipt_does_not_hold_a_message_for_the_running_turn(
    cx: &mut TestAppContext,
) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.summary.has_messages = true;
            view.busy = true;
            view.remote_state.pending = true;
            view.send(cx);
            assert_eq!(view.follow_ups.state.messages.len(), 1, "{}", view.status);
            assert!(view.input.read(cx).content.is_empty());
            view.busy = false;
        })
    });
}

#[gpui::test]
fn a_message_the_turn_ended_before_taking_waits_for_the_next_turn(cx: &mut TestAppContext) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            let mut message = view.message("Late".into(), Vec::new(), None, cx);
            message.steer = true;
            let id = message.id.clone();
            view.follow_ups.state.messages.push(message);
            view.follow_ups.sending = Some(id.clone());
            view.defer_follow_up(&id, cx);
            let queued = &view.follow_ups.state.messages[0];
            assert!(!queued.steer);
            assert!(queued.error.is_none());
            assert!(view.follow_ups.sending.is_none());
            assert!(!view.follow_ups.state.paused);
        })
    });
}

#[gpui::test]
fn a_send_the_host_found_running_goes_first_in_the_queue(cx: &mut TestAppContext) {
    let view = conversation(cx);
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            let queued = view.message("Queued earlier".into(), Vec::new(), None, cx);
            view.follow_ups.state.messages.push(queued);
            view.remote_state
                .capabilities
                .insert("sessions.steer".into());
            view.remote_state.steer_providers.insert("codex".into());
            view.requeue_remote_send("Sent while it ran".into(), Vec::new(), false, cx);
            let messages = &view.follow_ups.state.messages;
            assert_eq!(messages.len(), 2);
            assert_eq!(messages[0].text, "Sent while it ran");
            assert!(messages[0].steer);
            assert!(!messages[0].internal);
        })
    });
}

#[test]
fn remote_notice_splits_ssh_failures_into_a_heading_and_detail() {
    let notice = super::RemoteNotice::from_error(
        "SSH connection failed: ssh: connect to host 100.76.150.69 port 22: Operation timed out. Open Settings → Connections and reconnect to check access.",
        false,
    );
    assert_eq!(notice.title, "Can't reach the remote machine");
    assert_eq!(
        notice.detail,
        "ssh: connect to host 100.76.150.69 port 22: Operation timed out"
    );
    assert!(notice.connections);
    let other = super::RemoteNotice::from_error("Session is busy.", true);
    assert_eq!(other.title, "The host didn't accept this message");
    assert_eq!(other.detail, "Session is busy");
    assert!(!other.connections);
}

#[gpui::test]
fn retry_redials_and_shows_progress_until_the_refresh_lands(cx: &mut TestAppContext) {
    let view = conversation(cx);
    view.update(cx, |view, cx| {
        view.remote_state.online = false;
        view.remote_state.error = Some("SSH connection failed: timed out.".into());
        // A refresh already running predates the press: it can't settle it.
        view.remote_state.refreshing = true;
        view.retry_remote(cx);
        assert!(view.remote_state.retrying);
        assert!(view.remote_state.retry_dial);
        view.remote_state.refreshing = false;
        view.refresh_remote_snapshot(cx);
        assert!(!view.remote_state.retry_dial, "the next refresh takes the redial");
        assert!(view.remote_state.retrying);
    });
    cx.run_until_parked();
    view.update(cx, |view, _| {
        assert!(!view.remote_state.retrying);
        assert!(view.remote_state.error.is_some());
    });
}

#[gpui::test]
fn outdated_orchestration_host_surfaces_upgrade_notice_until_v2_capability_present(
    cx: &mut TestAppContext,
) {
    let view = conversation(cx);
    view.update(cx, |view, _| {
        view.remote_state
            .capabilities
            .insert(monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY.into());
        assert!(!view.remote_orchestration_needs_upgrade());
        assert!(!view.remote_notice_shown());

        view.settings.orchestrator_enabled = true;
        assert!(view.remote_orchestration_needs_upgrade());
        assert!(view.remote_notice_shown());

        view.remote_state
            .capabilities
            .insert(monocode_core::remote::protocol::HOST_ORCHESTRATION_V2_CAPABILITY.into());
        assert!(!view.remote_orchestration_needs_upgrade());
        assert!(!view.remote_notice_shown());
    });
}
