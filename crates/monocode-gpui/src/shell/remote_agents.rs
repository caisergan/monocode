//! agents.start for a lead on a remote machine. Its agents are host sessions
//! in the lead's project, in worktrees its host makes; the first turn creates
//! each one on the host, as a remote chat's first message does.
use super::*;
use monocode_core::{
    agent::Settings,
    app_access as app, orchestration as orch,
    remote::worktrees::{self, host_path, same_host_path},
};
use serde_json::{Value, json};

/// What a started agent needs from its launch: its session and settings,
/// whether this call created it, its branch and title, and for a fresh remote
/// agent the first prompt to send.
pub(super) type Started = (
    Session,
    Settings,
    bool,
    Option<String>,
    String,
    Option<String>,
);

/// The agent's title: the given title or its prompt's first line, after its name.
pub(super) fn agent_title(name: &str, input: &Value, prompt: &str) -> Result<String, String> {
    let title = app::optional_text(input, "title", 160)?.unwrap_or_else(|| {
        prompt
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or_default()
            .chars()
            .take(120)
            .collect()
    });
    Ok(format!("{name}: {}", title.trim()))
}

/// launch_settings takes the sessions.start shape.
pub(super) fn launch_input(input: &Value) -> Value {
    let mut launch = json!({});
    for key in [
        "prompt",
        "harness",
        "model",
        "modelSettings",
        "effort",
        "runtimeMode",
    ] {
        if let Some(value) = input.get(key) {
            launch[key] = value.clone();
        }
    }
    launch
}

/// A model the lead named without its harness prefix is the host's model of
/// that name, as models.list lists it. Preserves a Claude `[1m]` suffix.
fn qualify_model(launch: &mut Value, harness: &str, models: &[monocode_core::catalog::Model]) {
    let Some(model) = launch["model"].as_str() else {
        return;
    };
    let (base, suffix) = if harness == "claude" && model.to_ascii_lowercase().ends_with("[1m]") {
        (&model[..model.len() - 4], &model[model.len() - 4..])
    } else {
        (model, "")
    };
    let qualified_base = format!("{harness}:{base}");
    if !models.iter().any(|m| m.id == base) && models.iter().any(|m| m.id == qualified_base) {
        launch["model"] = json!(format!("{qualified_base}{suffix}"));
    }
}

/// Whether two checkouts are the same, for refusing a second agent in one.
pub(super) fn same_checkout(a: &str, b: &str) -> bool {
    if a.starts_with("remote://") || b.starts_with("remote://") {
        return same_host_path(&host_path(a), &host_path(b));
    }
    monocode_core::files::path_key(a) == monocode_core::files::path_key(b)
}

pub(super) struct RemoteStart<'a> {
    pub store: &'a Database,
    pub lead: i64,
    pub request: &'a str,
    pub fingerprint: &'a str,
    /// The lead's remote project path.
    pub project: &'a str,
    /// Where the lead works: its worktree or the project.
    pub lead_checkout: &'a str,
    pub lead_worktree: Option<String>,
    pub name: &'a str,
    pub harness: &'a str,
    pub kind: Kind,
    /// The lead's own harness.
    pub provider: &'a str,
    pub input: &'a Value,
    pub settings: Settings,
}

/// Off the main thread: validate the launch against the host's catalog,
/// reserve the agent's session and make its checkout on the host.
pub(super) fn start(start: RemoteStart) -> Result<Started, String> {
    let RemoteStart {
        store,
        lead,
        request,
        fingerprint,
        project,
        lead_checkout,
        lead_worktree,
        name,
        harness,
        kind,
        provider,
        input,
        settings,
    } = start;
    let catalog = match monocode_core::catalog::cached_remote_catalog(project) {
        Some(cached)
            if cached.providers.contains(&kind)
                && input["model"].as_str().is_none_or(|model| {
                    let list = cached.models.get(&kind).map(Vec::as_slice).unwrap_or(&[]);
                    let clean = if kind == Kind::Claude && model.to_ascii_lowercase().ends_with("[1m]") {
                        &model[..model.len() - 4]
                    } else {
                        model
                    };
                    let qualified = format!("{harness}:{clean}");
                    list.iter().any(|m| m.id == clean || m.id == qualified)
                        || (matches!(kind, Kind::Claude | Kind::Codex) && !list.is_empty())
                }) =>
        {
            cached
        }
        _ => monocode_core::catalog::remote_catalog(project)?,
    };
    if !catalog.providers.contains(&kind) {
        return Err(format!(
            "{} is not installed on this machine; run models.list",
            kind.label()
        ));
    }
    let models = catalog.models.get(&kind).cloned().unwrap_or_default();
    let mut launch = launch_input(input);
    qualify_model(&mut launch, harness, &models);
    let source = if harness == provider {
        kind.id()
    } else {
        provider
    };
    let mut settings = app::launch_settings_for(&launch, source, settings, kind, &models, true)?;
    settings.revision = 0;
    let prompt = app::prompt(input)?;
    let title = agent_title(name, input, &prompt)?;
    let (mut summary, fresh, remote, existing_settings, lead_ref) = {
        let store = locked(store)?;
        let (summary, fresh) =
            store.create_app_session(lead, request, fingerprint, harness, project)?;
        let existing_settings = (!fresh)
            .then(|| store.agent_settings(summary.id))
            .transpose()?
            .flatten();
        let lead_ref = store.remote_session(lead)?.and_then(|binding| {
            Some(monocode_core::store::RemoteAgentOf {
                session_id: binding.session_id?,
                name: name.to_owned(),
                title: Some(binding.summary.title),
            })
        });
        (
            summary,
            fresh,
            store.remote_project_for(project)?,
            existing_settings,
            lead_ref,
        )
    };
    if !fresh {
        let persisted = existing_settings.unwrap_or(settings);
        let branch = persisted.worktree_cwd.as_deref().and_then(|cwd| {
            let host_cwd = host_path(cwd);
            let listed = worktrees::list(&remote).ok()?;
            listed["worktrees"]
                .as_array()?
                .iter()
                .find(|tree| {
                    tree["path"]
                        .as_str()
                        .is_some_and(|tree| same_host_path(tree, &host_cwd))
                })
                .and_then(|tree| tree["branch"].as_str().map(str::to_owned))
        });
        let title = if summary.title.is_empty() {
            title
        } else {
            summary.title.clone()
        };
        return Ok((summary, persisted, false, branch, title, None));
    }
    // The host may take a while; the store stays free meanwhile.
    let mut branch = None;
    let checkout = (|| -> Result<(), String> {
        let environment = &remote.environment_id;
        if let Some(path) = input["checkout"].as_str() {
            let listed = worktrees::list(&remote)?;
            let tree = listed["worktrees"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|tree| {
                    tree["path"]
                        .as_str()
                        .is_some_and(|tree| same_host_path(tree, &host_path(path)))
                })
                .ok_or_else(|| {
                    format!("{path} is not a worktree of this project; run worktrees.list")
                })?;
            let path = tree["path"].as_str().unwrap_or_default();
            settings.worktree_cwd = Some(monocode_core::remote::remote_path(environment, path));
            branch = tree["branch"].as_str().map(str::to_owned);
        } else if input["workspace"] == "shared" {
            settings.worktree_cwd = lead_worktree;
        } else {
            let tree = worktrees::create(
                &remote,
                Some(&host_path(lead_checkout)),
                &format!("mc/agent-{name}-{}", summary.id.unsigned_abs()),
                input["base"].as_str(),
                false,
            )
            .map_err(|e| {
                format!("Could not create the agent's worktree: {e}. Use workspace \"shared\" to run it in your checkout.")
            })?;
            let path = tree["path"].as_str().ok_or("The host made no worktree")?;
            settings.worktree_cwd = Some(monocode_core::remote::remote_path(environment, path));
            branch = tree["branch"].as_str().map(str::to_owned);
        }
        Ok(())
    })();
    let mut store = locked(store)?;
    if let Err(error) = checkout {
        let _ = store.release_app_session(lead, request, summary.id);
        return Err(error);
    }
    let checkout = host_path(settings.worktree_cwd.as_deref().unwrap_or(project));
    store.title(summary.id, &title)?;
    if let Some(mut binding) = store.remote_session(summary.id)? {
        binding.summary.title = title.clone();
        binding.agent_of = lead_ref;
        store.save_remote_session(&binding)?;
    }
    summary.title = title.clone();
    store.configure_agent(summary.id, harness, &settings)?;
    summary.has_messages = true;
    let first = orch::worker_prompt(name, &checkout, branch.as_deref(), &prompt);
    Ok((summary, settings, true, branch, title, Some(first)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bare_host_model_name_takes_the_harness_prefix_models_list_shows() {
        let model = |id: &str| monocode_core::catalog::Model {
            id: id.into(),
            name: id.into(),
            alias_target: None,
            efforts: vec![],
            default_effort: None,
            fast: false,
            thinking: false,
            default: false,
            tiers: vec![],
            controls: vec![],
        };
        let models = [model("pi:explabs/deepseek"), model("plain")];
        let mut launch = json!({"model":"explabs/deepseek"});
        qualify_model(&mut launch, "pi", &models);
        assert_eq!(launch["model"], "pi:explabs/deepseek");
        let mut launch = json!({"model":"plain"});
        qualify_model(&mut launch, "pi", &models);
        assert_eq!(launch["model"], "plain");
        let mut launch = json!({"model":"unknown"});
        qualify_model(&mut launch, "pi", &models);
        assert_eq!(launch["model"], "unknown");
    }

    #[test]
    fn qualify_model_and_launch_settings_match_pi_antigravity_claude_and_codex_host_catalogs() {
        let model = |id: &str, efforts: &[&str], default_effort: Option<&str>| {
            monocode_core::catalog::Model {
                id: id.into(),
                name: id.into(),
                alias_target: None,
                efforts: efforts.iter().map(|e| (*e).to_owned()).collect(),
                default_effort: default_effort.map(str::to_owned),
                fast: false,
                thinking: false,
                default: false,
                tiers: vec![],
                controls: vec![],
            }
        };
        let cases = [
            (
                "pi",
                vec![model("pi:explabs/deepseek", &["medium", "high"], Some("medium"))],
                "explabs/deepseek",
                "pi:explabs/deepseek",
                "pi:explabs/deepseek",
                None,
                None,
            ),
            (
                "antigravity",
                vec![model("antigravity:gemini-4-carbon", &["low", "high"], Some("low"))],
                "gemini-4-carbon",
                "antigravity:gemini-4-carbon",
                "antigravity:gemini-4-carbon",
                None,
                None,
            ),
            (
                "claude",
                vec![model("claude:claude-opus-4-6", &["medium", "high"], Some("high"))],
                "claude-opus-4-6",
                "claude:claude-opus-4-6",
                "claude:claude-opus-4-6",
                Some("high"),
                None,
            ),
            (
                "claude",
                vec![model("claude:claude-opus-4-6", &["medium", "high"], Some("high"))],
                "claude-opus-4-6[1m]",
                "claude:claude-opus-4-6[1m]",
                "claude:claude-opus-4-6",
                Some("high"),
                Some("1m"),
            ),
            (
                "codex",
                vec![model("codex:gpt-5.4", &["medium", "xhigh"], Some("medium"))],
                "gpt-5.4",
                "codex:gpt-5.4",
                "codex:gpt-5.4",
                Some("medium"),
                None,
            ),
        ];
        for (
            harness,
            models,
            stripped,
            qualified,
            expected_model,
            expected_effort,
            expected_context,
        ) in cases
        {
            for requested in [stripped, qualified] {
                let mut launch = json!({"model": requested});
                qualify_model(&mut launch, harness, &models);
                assert_eq!(launch["model"], qualified, "{harness} requested={requested}");
                let settings = app::launch_settings_for(
                    &launch,
                    harness,
                    monocode_core::agent::Settings::default(),
                    monocode_core::provider::Kind::from_id(harness),
                    &models,
                    true,
                )
                .unwrap();
                assert_eq!(
                    settings.model.as_deref(),
                    Some(expected_model),
                    "launch_settings_for must preserve host-prefixed ID for {harness} requested={requested}"
                );
                assert_eq!(settings.effort.as_deref(), expected_effort);
                assert_eq!(
                    settings.model_settings.get("context").map(String::as_str),
                    expected_context
                );
            }
        }
    }

    #[test]
    fn checkouts_compare_in_the_hosts_own_paths() {
        assert!(same_checkout(
            "remote://env/C:/Users/EGE/repo-wt",
            "C:\\Users\\EGE\\repo-wt"
        ));
        assert!(!same_checkout("remote://env/C:/a", "remote://env/C:/b"));
        assert!(same_checkout("/work/repo", "/work/repo/"));
    }

    #[test]
    fn an_agent_title_leads_with_its_name() {
        assert_eq!(
            agent_title("check", &json!({}), "\n  Audit the checker\nmore").unwrap(),
            "check: Audit the checker"
        );
        assert_eq!(
            agent_title("abi", &json!({"title":"ABI audit"}), "x").unwrap(),
            "abi: ABI audit"
        );
    }
}
