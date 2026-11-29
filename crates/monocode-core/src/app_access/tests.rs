use super::*;
use crate::{follow_up::State, notes::NoteUpsert};
use std::path::Path;

fn model() -> Model {
    Model {
        id: "test-model".into(),
        name: "Test model".into(),
        alias_target: None,
        efforts: vec!["low".into(), "high".into()],
        default_effort: Some("low".into()),
        fast: true,
        thinking: false,
        default: true,
        tiers: vec![("fast".into(), "Fast".into())],
        controls: vec![ModelControl {
            id: "custom".into(),
            name: "Custom".into(),
            current: "a".into(),
            choices: vec![("a".into(), "A".into()), ("b".into(), "B".into())],
        }],
    }
}

#[test]
fn operator_launch_applies_validated_overrides_without_transferring_app_access() {
    let mut inherited = Settings {
        model: Some("test-model".into()),
        effort: Some("low".into()),
        operator: true,
        operator_enabled: true,
        orchestrator: true,
        plan: true,
        worktree_cwd: Some("/existing".into()),
        ..Default::default()
    };
    inherited
        .environment
        .insert("MONOCODE_APP_TOKEN".into(), "private".into());
    let input = json!({"prompt":"Review","model":"test-model","runtimeMode":"read-only","effort":"high","modelSettings":{"fast":"true","custom":"b","serviceTier":"fast"}});
    let settings = launch_settings(&input, "codex", inherited, Kind::Codex, &[model()]).unwrap();
    assert_eq!(settings.access, AccessMode::ReadOnly);
    assert_eq!(settings.effort.as_deref(), Some("high"));
    assert!(settings.fast);
    assert_eq!(settings.service_tier.as_deref(), Some("fast"));
    assert_eq!(settings.model_settings["custom"], "b");
    assert_eq!(settings.worktree_cwd.as_deref(), Some("/existing"));
    assert!(!settings.operator && !settings.orchestrator && !settings.plan);
    assert!(!settings.operator_enabled);
    assert!(settings.environment.is_empty());
    for bad in [
        json!({"model":"unknown"}),
        json!({"modelSettings":{"custom":"invalid"}}),
        json!({"effort":"unknown"}),
        json!({"modelSettings":{"custom":true}}),
    ] {
        assert!(
            launch_settings(&bad, "codex", Settings::default(), Kind::Codex, &[model()]).is_err(),
            "{bad}"
        );
    }
    let descriptor = model_description(Kind::Codex, &model());
    assert!(descriptor["settings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["id"] == "reasoningEffort"));
}

fn haiku_alias() -> Model {
    Model {
        id: "haiku".into(),
        name: "Haiku 5.5".into(),
        alias_target: Some("claude-haiku-5-5".into()),
        efforts: vec!["low".into(), "medium".into(), "high".into()],
        default_effort: Some("high".into()),
        fast: false,
        thinking: false,
        default: false,
        tiers: Vec::new(),
        controls: Vec::new(),
    }
}

#[test]
fn agents_name_any_model_id_and_effort_like_a_herdr_pane() {
    let lead = Settings {
        model: Some("opus".into()),
        effort: Some("xhigh".into()),
        ..Default::default()
    };
    let catalog = [haiku_alias()];
    let agent = |input: Value| {
        launch_settings_for(&input, "claude", lead.clone(), Kind::Claude, &catalog, true)
    };

    // A pinned ID the catalog does not list goes to the CLI as given.
    let pinned = agent(json!({"model":"claude-haiku-4-5","effort":"high"})).unwrap();
    assert_eq!(pinned.model.as_deref(), Some("claude-haiku-4-5"));
    assert_eq!(pinned.effort.as_deref(), Some("high"));
    assert_eq!(pinned.model_settings["effort"], "high");

    // Unlisted and without effort: the CLI picks; nothing of the lead's leaks.
    let bare = agent(json!({"model":"claude-sonnet-4-5"})).unwrap();
    assert_eq!(bare.effort, None);
    assert!(bare.model_settings.is_empty());

    // `[1m]` asks for the 1M context window, as `claude --model` takes it.
    let wide = agent(json!({"model":"claude-opus-4-6[1m]","effort":"max"})).unwrap();
    assert_eq!(wide.model.as_deref(), Some("claude-opus-4-6"));
    assert_eq!(wide.model_settings["context"], "1m");

    // A listed alias without effort runs at the default models.list shows,
    // not at whatever the CLI would pick.
    let alias = agent(json!({"model":"haiku"})).unwrap();
    assert_eq!(alias.model.as_deref(), Some("haiku"));
    assert_eq!(alias.effort.as_deref(), Some("high"));
    // Any level the CLI takes, also one the catalog does not list for it.
    let listed = agent(json!({"model":"haiku","effort":"xhigh"})).unwrap();
    assert_eq!(listed.effort.as_deref(), Some("xhigh"));
    // The ID an alias resolves to is the same entry: it runs at that entry's
    // default effort and stays pinned to the ID it named.
    let resolved = agent(json!({"model":"claude-haiku-5-5"})).unwrap();
    assert_eq!(resolved.model.as_deref(), Some("claude-haiku-5-5"));
    assert_eq!(resolved.effort.as_deref(), Some("high"));
    assert_eq!(resolved.model_settings["effort"], "high");

    // The lead's own model keeps the lead's effort.
    let same = agent(json!({"prompt":"x"})).unwrap();
    assert_eq!(same.model.as_deref(), Some("opus"));
    assert_eq!(same.effort.as_deref(), Some("xhigh"));

    for (bad, error) in [
        (json!({"model":"claude haiku"}), "full model ID"),
        (
            json!({"model":"claude-haiku-4-5","effort":"extreme"}),
            "effort must be one of",
        ),
        (
            json!({"model":"claude-haiku-4-5","modelSettings":{"fast":"true"}}),
            "modelSettings needs a model listed",
        ),
    ] {
        let message = agent(bad.clone()).unwrap_err();
        assert!(message.contains(error), "{bad}: {message}");
    }

    // Operator and Mono launches still take only listed models.
    let message = launch_settings(
        &json!({"model":"claude-haiku-4-5"}),
        "claude",
        lead.clone(),
        Kind::Claude,
        &catalog,
    )
    .unwrap_err();
    assert!(message.contains("Unknown model"), "{message}");
    // Other harnesses resolve models through their catalog only.
    assert!(launch_settings_for(
        &json!({"model":"unlisted-model"}),
        "codex",
        Settings::default(),
        Kind::OpenCode,
        &[model()],
        true
    )
    .is_err());

    let described = model_description(Kind::Claude, &haiku_alias());
    assert_eq!(described["resolvesTo"], "claude-haiku-5-5");
    assert!(model_description(Kind::Codex, &model())
        .get("resolvesTo")
        .is_none());
}

#[test]
fn operator_thread_access_survives_reopen_without_enabling_other_sessions() {
    let dir = tempfile::tempdir().unwrap();
    for shared in [false, true] {
        let path = dir
            .path()
            .join(if shared { "shared.db" } else { "native.db" });
        let open = || {
            if shared {
                Store::open_monocode(&path).unwrap()
            } else {
                Store::open(&path).unwrap()
            }
        };
        let store = open();
        let caller = store.create("codex", "/project").unwrap();
        let other = store.create("codex", "/project").unwrap();
        store
            .save_agent_settings(
                caller.id,
                &Settings {
                    operator_enabled: true,
                    ..Default::default()
                },
            )
            .unwrap();
        drop(store);
        let store = open();
        let restored = store.agent_settings(caller.id).unwrap().unwrap();
        assert!(restored.operator_enabled);
        assert!(!restored.operator);
        assert!(
            !store
                .agent_settings(other.id)
                .unwrap()
                .unwrap_or_default()
                .operator_enabled
        );
    }
}

#[test]
fn operator_rejects_unknown_fields_and_mono_only_capabilities() {
    for (action, input) in [
        ("sessions.start", json!({"prompt":"x","sidebarHidden":true})),
        ("sessions.start", json!({"prompt":"x","reveal":"false"})),
        (
            "sessions.start",
            json!({"prompt":"x","runtimeMode":"unsafe"}),
        ),
        ("sessions.start", json!({"prompt":"x","placement":"left"})),
        ("sessions.start", json!({"prompt":"x","besideSessionId":1})),
        (
            "sessions.send",
            json!({"sessionId":1,"prompt":"x","notifyOnComplete":true}),
        ),
        ("artifacts.write", json!({"body":"x"})),
    ] {
        assert!(
            validate_operator(action, &input).is_err(),
            "{action}: {input}"
        );
    }
    assert!(prompt(&json!({"prompt":"/operator do something"})).is_err());
    assert!(validate_operator("sessions.archive", &json!({"sessionId":"desktop-uuid"})).is_ok());
    assert!(validate_operator(
        "sessions.start",
        &json!({"prompt":"x","placement":"down","besideSessionId":"uuid","effort":"high"})
    )
    .is_ok());
}

#[test]
fn conversation_pages_keep_source_cursors_prose_boundaries_and_character_caps() {
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"/operator First"}),
        json!({"id":"tool","role":"tool","text":"private tool output"}),
        json!({"id":"a1","role":"assistant","text":"Earlier answer"}),
        json!({"id":"a2","role":"assistant","text":"🙂".repeat(205)}),
        json!({"id":"private","role":"assistant","text":"hidden","internal":true}),
        json!({"id":"draft","role":"user","text":"unsent","draft":true}),
        json!({"id":"u2","role":"user","text":"Second"}),
        json!({"id":"a3","role":"assistant","text":"Second answer"}),
    ];
    let newest = conversation_page(&blocks, &json!({"limit":1,"maxChars":200})).unwrap();
    assert_eq!(newest["turns"][0]["turnId"], "u2");
    assert_eq!(newest["nextBefore"], "u2");
    let older = conversation_page(
        &blocks,
        &json!({"before":newest["nextBefore"],"limit":1,"maxChars":200}),
    )
    .unwrap();
    assert_eq!(older["turns"][0]["user"]["text"], "First");
    assert_eq!(older["turns"][0]["earlierAssistantMessages"], 1);
    assert_eq!(
        older["turns"][0]["assistant"]["text"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        200
    );
    assert_eq!(older["turns"][0]["assistant"]["truncated"], true);
    assert!(older["nextBefore"].is_null());
    assert!(conversation_page(&blocks, &json!({"before":"missing"})).is_err());
}

#[test]
fn conversation_pages_read_a_long_message_through_char_offsets() {
    let long = format!("{}{}", "a".repeat(6000), "🙂".repeat(500));
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"Go"}),
        json!({"id":"a1","role":"assistant","text":long}),
    ];
    let first = conversation_page(&blocks, &json!({"limit":1,"maxChars":6000})).unwrap();
    let answer = &first["turns"][0]["assistant"];
    assert_eq!(answer["truncated"], true);
    assert_eq!(answer["nextCharOffset"], 6000);
    assert_eq!(answer["totalChars"], 6500);
    let rest = conversation_page(
        &blocks,
        &json!({"limit":1,"maxChars":6000,"charOffset":answer["nextCharOffset"]}),
    )
    .unwrap();
    let rest = &rest["turns"][0]["assistant"];
    assert_eq!(rest["text"], "🙂".repeat(500));
    assert_eq!(rest["truncated"], false);
    assert_eq!(rest["charOffset"], 6000);
    assert!(rest.get("nextCharOffset").is_none());
    let joined = format!(
        "{}{}",
        answer["text"].as_str().unwrap(),
        rest["text"].as_str().unwrap()
    );
    assert_eq!(joined, long);
    assert!(
        crate::mono::api::validate("sessions.read", &json!({"sessionId":1,"charOffset":"x"}))
            .is_err()
    );
    assert!(
        crate::mono::api::validate("sessions.read", &json!({"sessionId":1,"charOffset":10}))
            .is_ok()
    );
}

#[test]
fn char_offsets_count_like_reports_and_say_when_they_overshoot() {
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"Go"}),
        json!({"id":"a1","role":"assistant","text":"  one\r\ntwo\rthree  "}),
    ];
    let page = conversation_page(&blocks, &json!({"limit":1,"maxChars":200})).unwrap();
    assert_eq!(page["turns"][0]["assistant"]["text"], "one\ntwo\nthree");
    let past = conversation_page(&blocks, &json!({"limit":1,"charOffset":50})).unwrap();
    let past = &past["turns"][0]["assistant"];
    assert_eq!(past["text"], "");
    assert_eq!(past["totalChars"], 13);
    assert_eq!(past["pastEnd"], true);
    let at_end = conversation_page(&blocks, &json!({"limit":1,"charOffset":13})).unwrap();
    assert_eq!(
        at_end["turns"][0]["assistant"]["pastEnd"], true,
        "nothing is left at the end"
    );
    let last = conversation_page(&blocks, &json!({"limit":1,"charOffset":12})).unwrap();
    assert_eq!(last["turns"][0]["assistant"]["text"], "e");
    assert!(last["turns"][0]["assistant"].get("pastEnd").is_none());
}

/// Calls written to #1341's instructions repeat a page's nextCharOffset
/// without a limit; that keeps working, and reads on in the latest message.
#[test]
fn char_offsets_without_a_limit_read_on_in_the_latest_message() {
    let long = "x".repeat(300);
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"First"}),
        json!({"id":"a1","role":"assistant","text":"Earlier answer"}),
        json!({"id":"u2","role":"user","text":"Second"}),
        json!({"id":"a2","role":"assistant","text":format!("{long}THE END")}),
    ];
    let first = conversation_page(&blocks, &json!({"maxChars":300})).unwrap();
    assert_eq!(first["turns"].as_array().unwrap().len(), 2);
    let next = first["turns"][1]["assistant"]["nextCharOffset"].clone();
    assert_eq!(next, 300);
    let page = conversation_page(&blocks, &json!({"maxChars":300,"charOffset":next})).unwrap();
    assert_eq!(page["turns"].as_array().unwrap().len(), 1);
    assert_eq!(page["turns"][0]["turnId"], "u2");
    assert_eq!(page["turns"][0]["assistant"]["text"], "THE END");
    // An explicit limit still pages several exchanges, as it did before.
    let both = conversation_page(&blocks, &json!({"limit":2,"charOffset":5})).unwrap();
    assert_eq!(both["turns"].as_array().unwrap().len(), 2);
    assert_eq!(both["turns"][0]["assistant"]["text"], "er answer");
}

/// The completion report's suggested `sessions.read` call, run the way the
/// host runs it, must return exactly the part the report cut.
#[test]
fn completion_report_read_calls_reach_the_cut_text_in_both_stores() {
    use crate::response::{completion_report, read_call, TurnEnd};
    let mono = crate::mono::Mono {
        projects: vec!["/work/other".into(), "/work/repo".into()],
        ..Default::default()
    };
    let answer = format!(
        "Findings:\r\n{}THE CONCLUSION",
        "line of detail\r\n".repeat(1500)
    );
    let expected = crate::response::normalized(&answer);
    let tool = serde_json::to_string(&crate::tool::ToolCall {
        state: crate::tool::ToolState::Completed,
        ..crate::tool::ToolCall::new("t", "Read")
    })
    .unwrap();
    let mut transcript = crate::transcript::Transcript::default();
    for (role, text) in [
        ("user", "Investigate"),
        ("assistant", "Reading..."),
        ("tool", tool.as_str()),
        ("assistant", answer.as_str()),
        ("assistant", "\n\n"),
    ] {
        transcript.begin(role);
        transcript.append(text);
    }
    for shared in [false, true] {
        let mut store = if shared {
            Store::open_monocode(Path::new(":memory:")).unwrap()
        } else {
            Store::open(Path::new(":memory:")).unwrap()
        };
        let session = store.create("codex", "/work/repo").unwrap();
        store.write_rows(session.id, 0, &transcript.rows).unwrap();
        let rows = store.load(session.id).unwrap().rows;
        let call = read_call(session.id, mono.session_project(&session.cwd).as_deref());
        let report = completion_report(&rows, TurnEnd::Unknown, call.as_ref(), 12000);
        assert!(report.chars().count() <= 12000);
        let (marker, tail) = report.split_once("\n\n").unwrap();
        assert!(expected.ends_with(tail) && tail.ends_with("THE CONCLUSION"));
        let omitted = expected.chars().count() - tail.chars().count();
        assert!(marker.starts_with(&format!(
            "[the first {omitted} of {} characters",
            expected.chars().count()
        )));
        let json = &marker[marker.find('{').unwrap()..=marker.find('}').unwrap()];
        let mut input: Value = serde_json::from_str(json).unwrap();
        // The host's path: validate, resolve the Mono project, filter by cwd.
        crate::mono::api::validate("sessions.read", &input).unwrap();
        let project = mono.project(input["project"].as_str()).unwrap();
        assert!(store
            .sessions()
            .unwrap()
            .iter()
            .any(|s| s.id == session.id && s.cwd == project));
        let mut read = String::new();
        while read.chars().count() < omitted {
            let page = store
                .app_conversation(session.id, &input, false, false)
                .unwrap();
            let message = &page["turns"][0]["assistant"];
            read.push_str(message["text"].as_str().unwrap());
            input["charOffset"] = message["nextCharOffset"].clone();
            crate::mono::api::validate("sessions.read", &input).unwrap();
        }
        let cut: String = read.chars().take(omitted).collect();
        assert_eq!(format!("{cut}{tail}"), expected, "shared store: {shared}");
    }
    // A session outside the Mono's projects can't be read, so no call is offered.
    assert_eq!(mono.session_project("/elsewhere"), None);
    assert_eq!(
        mono.session_project("repo"),
        None,
        "a name match isn't the session's cwd"
    );
}

#[test]
fn operator_notes_support_desktop_ids_partial_updates_empty_bodies_and_pagination() {
    let store = Store::open_monocode(Path::new(":memory:")).unwrap();
    let caller = store.create("codex", "/project").unwrap();
    let original = store
        .upsert_note(&NoteUpsert {
            id: "desktop-note-uuid".into(),
            title: "Original".into(),
            body: "Original body".into(),
            tags: vec!["keep".into()],
            source_cwd: Some("/project".into()),
            ..Default::default()
        })
        .unwrap();
    let updated = notes_action(
        &store,
        caller.id,
        "update",
        "notes.write",
        &json!({"id":original.id,"body":""}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(updated["title"], "Original");
    assert_eq!(updated["body"], "");
    assert_eq!(updated["tags"], json!(["keep"]));
    assert!(
        updated["sourceSessionId"].is_null(),
        "an update keeps the original note provenance"
    );
    let alias = crate::store::desktop_session_handle(&original.id) as u64;
    let restored = notes_action(
        &store,
        caller.id,
        "legacy-read",
        "notes.read",
        &json!({"id":alias}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(restored["id"], original.id);
    let created = notes_action(
        &store,
        caller.id,
        "create",
        "notes.write",
        &json!({"body":"# Inferred title\n\nUseful preview","tags":["#Work"]}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(created["title"], "Inferred title");
    assert_eq!(created["tags"], json!(["work"]));
    let again = notes_action(
        &store,
        caller.id,
        "create",
        "notes.write",
        &json!({"body":"# Inferred title\n\nUseful preview","tags":["#Work"]}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(created["id"], again["id"]);
    let page = notes_action(
        &store,
        caller.id,
        "list",
        "notes.list",
        &json!({"limit":1,"offset":1}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(page["total"], 2);
    assert_eq!(page["notes"].as_array().unwrap().len(), 1);
    let unscoped = store
        .upsert_note(&NoteUpsert {
            id: "global-note".into(),
            title: "Global".into(),
            body: "Keep global".into(),
            ..Default::default()
        })
        .unwrap();
    let edited = notes_action(
        &store,
        caller.id,
        "global-edit",
        "notes.write",
        &json!({"id":unscoped.id,"title":"Still global"}),
        &["/project".into()],
    )
    .unwrap();
    assert!(edited["sourceCwd"].is_null());
    assert!(notes_action(
        &store,
        caller.id,
        "read",
        "notes.read",
        &json!({"id":original.id}),
        &["/other".into()]
    )
    .is_err());
}

#[test]
fn launch_identity_and_unsent_prompt_survive_reopen_without_duplicate_sessions() {
    let dir = tempfile::tempdir().unwrap();
    for shared in [false, true] {
        let path = dir
            .path()
            .join(if shared { "shared.db" } else { "legacy.db" });
        let open = || {
            if shared {
                Store::open_monocode(&path).unwrap()
            } else {
                Store::open(&path).unwrap()
            }
        };
        let store = open();
        let caller = store.create("codex", "/project").unwrap();
        let (child, fresh) = store
            .create_app_session(caller.id, "start", "fingerprint", "codex", "/project")
            .unwrap();
        assert!(fresh);
        store.save_started_link(child.id, caller.id).unwrap();
        store
            .prepare_app_prompt(child.id, "start", "Saved request")
            .unwrap();
        assert!(store.draft_sessions().unwrap().contains(&child.id));
        assert!(!store
            .session_sidebar_metadata(&["/project".into()])
            .sidebar_hidden
            .contains(&child.id));
        drop(store);
        let store = open();
        let (retried, fresh) = store
            .create_app_session(caller.id, "start", "fingerprint", "codex", "/project")
            .unwrap();
        assert!(!fresh);
        assert_eq!(retried.id, child.id);
        assert_eq!(store.sessions().unwrap().len(), 2);
        assert_eq!(
            store.follow_ups(child.id).unwrap().draft.unwrap().text,
            "Saved request"
        );
        assert!(store
            .create_app_session(caller.id, "start", "different", "codex", "/project")
            .is_err());
        let page = store
            .app_conversation(child.id, &json!({}), false, true)
            .unwrap();
        assert_eq!(page["hasDraft"], true);
        store
            .save_follow_ups(
                child.id,
                &State {
                    revision: 2,
                    ..Default::default()
                },
            )
            .unwrap();
    }
}

#[test]
fn a_remote_catalog_lists_the_hosts_harnesses_with_host_model_ids() {
    let catalog = crate::catalog::RemoteCatalog {
        providers: vec![Kind::Pi, Kind::Antigravity],
        models: [(
            Kind::Pi,
            vec![Model {
                id: "pi:explabs/deepseek".into(),
                name: "DeepSeek".into(),
                ..model()
            }],
        )]
        .into(),
        errors: [(Kind::Antigravity, "Please sign in".to_owned())].into(),
    };
    let value = remote_catalog_json(&catalog);
    let harnesses = value["harnesses"].as_array().unwrap();
    assert_eq!(harnesses.len(), 2);
    assert_eq!(harnesses[0]["id"], "pi");
    assert_eq!(harnesses[0]["models"][0]["id"], "pi:explabs/deepseek");
    assert_eq!(harnesses[1]["models"].as_array().unwrap().len(), 0);
    assert_eq!(harnesses[1]["error"], "Please sign in");
    assert_eq!(value["runtimeModes"].as_array().unwrap().len(), 5);
}

#[test]
fn antigravity_models_list_and_orchestrator_launch_support_claude_and_gpt_oss() {
    let agy_model = |id: &str, name: &str, efforts: &[&str], default_effort: Option<&str>| Model {
        id: id.into(),
        name: name.into(),
        alias_target: None,
        efforts: efforts.iter().map(|e| (*e).to_owned()).collect(),
        default_effort: default_effort.map(str::to_owned),
        fast: false,
        thinking: false,
        default: id == "gemini-4-neon",
        tiers: Vec::new(),
        controls: Vec::new(),
    };
    let catalog = vec![
        agy_model(
            "gemini-4-neon",
            "Gemini 4 Neon",
            &["low", "medium", "high", "xhigh"],
            Some("high"),
        ),
        agy_model(
            "claude-opus-5-5",
            "Claude Opus 5.5",
            &["low", "medium", "high"],
            Some("high"),
        ),
        agy_model(
            "claude-sonnet-5-5",
            "Claude Sonnet 5.5",
            &["low", "medium", "high"],
            Some("high"),
        ),
        agy_model("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)", &[], None),
    ];

    // Seed the account cache so models_catalog returns the Antigravity entries
    // directly as models.list does for orchestrators.
    let profile = crate::accounts::Profile {
        id: "antigravity-models-list-test".into(),
        root: None,
    };
    crate::catalog::remember_for_tests(Kind::Antigravity, &profile, catalog.clone());
    let described: Vec<Value> = catalog
        .iter()
        .map(|m| model_description(Kind::Antigravity, m))
        .collect();
    assert_eq!(described[1]["id"], "claude-opus-5-5");
    assert_eq!(
        described[1]["settings"][0]["options"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["value"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["low", "medium", "high"]
    );
    assert_eq!(described[2]["id"], "claude-sonnet-5-5");
    assert_eq!(described[3]["id"], "gpt-oss-120b-medium");
    assert!(described[3]["settings"].as_array().unwrap().is_empty());

    // Orchestrator agents.start (direct=true) validates Antigravity Claude & GPT-OSS models.
    let lead = Settings {
        model: Some("gemini-4-neon".into()),
        effort: Some("xhigh".into()),
        ..Default::default()
    };
    let opus = launch_settings_for(
        &json!({"prompt":"Implement","harness":"antigravity","model":"claude-opus-5-5","effort":"high"}),
        "antigravity",
        lead.clone(),
        Kind::Antigravity,
        &catalog,
        true,
    )
    .unwrap();
    assert_eq!(opus.model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(opus.effort.as_deref(), Some("high"));
    // Unsupported xhigh on Claude Opus is rejected.
    assert!(launch_settings_for(
        &json!({"prompt":"Implement","harness":"antigravity","model":"claude-opus-5-5","effort":"xhigh"}),
        "antigravity",
        lead.clone(),
        Kind::Antigravity,
        &catalog,
        true,
    )
    .is_err());
    // Changing to Claude Sonnet clears the lead's inherited xhigh effort.
    let sonnet = launch_settings_for(
        &json!({"prompt":"Review","harness":"antigravity","model":"claude-sonnet-5-5"}),
        "antigravity",
        lead.clone(),
        Kind::Antigravity,
        &catalog,
        true,
    )
    .unwrap();
    assert_eq!(sonnet.model.as_deref(), Some("claude-sonnet-5-5"));
    assert_eq!(sonnet.effort, None);
    // GPT-OSS launches without effort and rejects an explicit effort setting.
    let gpt_oss = launch_settings_for(
        &json!({"prompt":"Summarize","harness":"antigravity","model":"gpt-oss-120b-medium"}),
        "antigravity",
        lead.clone(),
        Kind::Antigravity,
        &catalog,
        true,
    )
    .unwrap();
    assert_eq!(gpt_oss.model.as_deref(), Some("gpt-oss-120b-medium"));
    assert_eq!(gpt_oss.effort, None);
    assert!(launch_settings_for(
        &json!({"prompt":"Summarize","harness":"antigravity","model":"gpt-oss-120b-medium","effort":"medium"}),
        "antigravity",
        lead,
        Kind::Antigravity,
        &catalog,
        true,
    )
    .is_err());

    // Remote models.list keeps host-prefixed Claude & GPT-OSS Antigravity models.
    let remote = crate::catalog::RemoteCatalog {
        providers: vec![Kind::Antigravity],
        models: [(
            Kind::Antigravity,
            vec![
                agy_model(
                    "antigravity:gemini-4-neon",
                    "Gemini 4 Neon",
                    &["low", "medium", "high", "xhigh"],
                    Some("high"),
                ),
                agy_model(
                    "antigravity:claude-opus-5-5",
                    "Claude Opus 5.5",
                    &["low", "medium", "high"],
                    Some("high"),
                ),
                agy_model(
                    "antigravity:gpt-oss-120b-medium",
                    "GPT-OSS 120B (Medium)",
                    &[],
                    None,
                ),
            ],
        )]
        .into(),
        errors: Default::default(),
    };
    let listed = remote_catalog_json(&remote);
    let agy_models = listed["harnesses"][0]["models"].as_array().unwrap();
    assert_eq!(
        agy_models
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "antigravity:gemini-4-neon",
            "antigravity:claude-opus-5-5",
            "antigravity:gpt-oss-120b-medium",
        ]
    );
    crate::catalog::invalidate(Kind::Antigravity, &profile);
}

#[test]
fn host_prefixed_catalog_models_match_both_prefixed_and_stripped_ids() {
    let make_model = |id: &str, name: &str| Model {
        id: id.into(),
        name: name.into(),
        alias_target: None,
        efforts: Vec::new(),
        default_effort: None,
        fast: false,
        thinking: false,
        default: true,
        tiers: Vec::new(),
        controls: Vec::new(),
    };
    let pi_models = vec![make_model("pi:explabs/deepseek", "DeepSeek")];
    let mut agy = make_model("antigravity:gemini-4-neon", "Gemini 4 Neon");
    agy.efforts = vec!["low".into(), "high".into(), "xhigh".into()];
    agy.default_effort = Some("high".into());
    let agy_models = vec![agy];
    let mut claude = make_model("claude:opus", "Opus");
    claude.alias_target = Some("claude-opus-4-6".into());
    claude.efforts = vec!["low".into(), "high".into(), "max".into()];
    claude.default_effort = Some("high".into());
    claude.fast = true;
    let claude_models = vec![claude];
    let mut codex = make_model("codex:gpt-5.4", "GPT-5.4");
    codex.efforts = vec!["low".into(), "medium".into(), "high".into()];
    codex.default_effort = Some("medium".into());
    let codex_models = vec![codex];

    // Pi & Antigravity accept both prefixed and bare IDs and keep host-prefixed IDs.
    for input_model in ["pi:explabs/deepseek", "explabs/deepseek"] {
        let s = launch_settings_for(
            &json!({"prompt":"Run","harness":"pi","model":input_model}),
            "pi",
            Settings::default(),
            Kind::Pi,
            &pi_models,
            true,
        )
        .unwrap();
        assert_eq!(s.model.as_deref(), Some("pi:explabs/deepseek"));
    }
    for input_model in ["antigravity:gemini-4-neon", "gemini-4-neon"] {
        let s = launch_settings_for(
            &json!({"prompt":"Run","harness":"antigravity","model":input_model,"effort":"xhigh"}),
            "antigravity",
            Settings::default(),
            Kind::Antigravity,
            &agy_models,
            true,
        )
        .unwrap();
        assert_eq!(s.model.as_deref(), Some("antigravity:gemini-4-neon"));
        assert_eq!(s.effort.as_deref(), Some("xhigh"));
    }

    // Claude & Codex match listed host entries (keeping default_effort & modelSettings) AND direct concrete IDs.
    for input_model in ["claude:opus", "opus"] {
        let s = launch_settings_for(
            &json!({"prompt":"Run","harness":"claude","model":input_model,"modelSettings":{"fast":"true"}}),
            "claude",
            Settings::default(),
            Kind::Claude,
            &claude_models,
            true,
        )
        .unwrap();
        assert_eq!(s.model.as_deref(), Some("claude:opus"));
        assert_eq!(s.effort.as_deref(), Some("high"));
        assert!(s.fast);
    }
    let pinned = launch_settings_for(
        &json!({"prompt":"Run","harness":"claude","model":"claude:claude-opus-4-6"}),
        "claude",
        Settings::default(),
        Kind::Claude,
        &claude_models,
        true,
    )
    .unwrap();
    assert_eq!(pinned.model.as_deref(), Some("claude:claude-opus-4-6"));
    assert_eq!(pinned.effort.as_deref(), Some("high"));

    let unlisted = launch_settings_for(
        &json!({"prompt":"Run","harness":"claude","model":"claude:claude-haiku-4-5","effort":"low"}),
        "claude",
        Settings::default(),
        Kind::Claude,
        &claude_models,
        true,
    )
    .unwrap();
    assert_eq!(unlisted.model.as_deref(), Some("claude:claude-haiku-4-5"));
    assert_eq!(unlisted.effort.as_deref(), Some("low"));

    for input_model in ["codex:gpt-5.4", "gpt-5.4"] {
        let s = launch_settings_for(
            &json!({"prompt":"Run","harness":"codex","model":input_model}),
            "codex",
            Settings::default(),
            Kind::Codex,
            &codex_models,
            true,
        )
        .unwrap();
        assert_eq!(s.model.as_deref(), Some("codex:gpt-5.4"));
        assert_eq!(s.effort.as_deref(), Some("medium"));
    }
}
