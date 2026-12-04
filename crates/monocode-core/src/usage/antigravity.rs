//! Antigravity quota, read with the CLI's own `agy -p /usage --output-format
//! json`: no model turn, and MonoCode never touches agy's Google login. Each
//! model group (Gemini Models, Claude and GPT models, etc.) has its own limits.
//! The account tier is enriched via official `agy acp` `session/new` metadata.
use super::{FetchError, Snapshot, Window, WindowGroup, now_ms, timestamp};
use crate::provider::Kind;
use serde_json::Value;

pub(super) fn fetch_for(profile: &crate::accounts::Profile) -> Result<Snapshot, FetchError> {
    if profile.id != crate::accounts::DEFAULT {
        match crate::accounts::antigravity::load_profile(profile) {
            Ok(Some(
                crate::accounts::antigravity::AntigravityProfileConfig::GeminiApiKey { .. },
            )) => {
                return Err(FetchError::unavailable(
                    "Gemini API key profiles bill through Google AI Studio.",
                ));
            }
            Ok(None) => {
                return Err(FetchError::unavailable(
                    "Antigravity profile is not configured.",
                ));
            }
            Err(error) => return Err(FetchError::failed(error)),
            Ok(Some(crate::accounts::antigravity::AntigravityProfileConfig::Adc { .. })) => {}
        }
    }
    if crate::provider::resolve(Kind::Antigravity).is_none() {
        return Err(FetchError::unavailable("Antigravity CLI not found"));
    }
    let output = crate::accounts::login::cli_output(
        Kind::Antigravity,
        &["-p", "/usage", "--output-format", "json"],
        profile,
    )
    .map_err(map_cli_error)?;
    let mut snapshot = match parse(&output) {
        Ok(snapshot) => snapshot,
        Err(err) => {
            if profile.id != crate::accounts::DEFAULT && err.unavailable {
                let _ = crate::accounts::antigravity::fetch_tier(profile);
            }
            return Err(err);
        }
    };
    let tier = crate::accounts::antigravity::fetch_tier(profile);
    snapshot.identity = if profile.id == crate::accounts::DEFAULT {
        Some(crate::accounts::Identity {
            email: None,
            name: None,
            plan: Some(tier.unwrap_or_else(|| "Google Account".into())),
            organization: None,
        })
    } else {
        profile.identity(Kind::Antigravity).map(|mut identity| {
            if let Some(tier) = tier {
                identity.plan = Some(tier);
            }
            identity
        })
    };
    Ok(snapshot)
}

fn map_cli_error(error: String) -> FetchError {
    if error.to_ascii_lowercase().contains("cli not found") {
        FetchError::unavailable(error)
    } else {
        FetchError::failed(error)
    }
}

fn group_order(name: &str) -> u8 {
    let lower = name.to_lowercase();
    if lower.contains("gemini") {
        0
    } else if lower.contains("claude") {
        1
    } else {
        2
    }
}

fn parse(output: &str) -> Result<Snapshot, FetchError> {
    let value: Value = serde_json::from_str(output.trim()).map_err(|_| {
        // A Gemini API key has no account quota; agy says so in plain text.
        let text = output.trim();
        if text.is_empty() {
            FetchError::failed("Antigravity usage came back empty.")
        } else {
            FetchError::unavailable(text.lines().next().unwrap_or(text).to_owned())
        }
    })?;
    let mut groups: Vec<WindowGroup> = value["command"]["data"]["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(group)
        .collect();
    // Gemini first, Claude second, any remaining groups after.
    groups.sort_by_key(|group| group_order(&group.name));
    let Some(primary) = groups.first() else {
        let message = value["response"]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or("No Antigravity quota is available for this account.");
        return Err(FetchError::unavailable(message.to_owned()));
    };
    Ok(Snapshot {
        windows: primary.windows.clone(),
        updated_at: now_ms(),
        groups,
        ..Default::default()
    })
}

fn group(value: &Value) -> Option<WindowGroup> {
    let windows: Vec<Window> = value["buckets"]
        .as_array()?
        .iter()
        .filter_map(|bucket| {
            let minutes = match bucket["window"].as_str()? {
                "5h" => 300,
                "daily" | "1d" => 1_440,
                "weekly" => 10_080,
                "monthly" => 43_200,
                _ => return None,
            };
            let remaining = bucket["remaining_fraction"].as_f64()?;
            Some(Window {
                used_percent: ((1. - remaining) * 100.).clamp(0., 100.),
                minutes,
                // An untouched window reports the epoch.
                resets_at: timestamp(&bucket["reset_time"]).filter(|at| *at > 0),
            })
        })
        .collect();
    let name = value["name"].as_str()?.trim();
    (!windows.is_empty() && !name.is_empty()).then(|| WindowGroup {
        name: name.to_owned(),
        models: value["description"]
            .as_str()
            .map(|text| {
                text.trim()
                    .trim_start_matches("Models within this group:")
                    .trim()
                    .to_owned()
            })
            .filter(|text| !text.is_empty()),
        windows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_group_is_kept_with_gemini_first_for_the_chip() {
        let output = r#"{"conversation_id":"","status":"SUCCESS","response":"…","num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5, GPT-OSS 120B","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0.1,"reset_time":"2026-12-01T00:00:00Z"},{"id":"3p-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]},{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.85,"reset_time":"2026-12-04T15:04:49Z"},{"id":"gemini-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}"#;
        let snapshot = parse(output).unwrap().ordered();
        let five_hour = &snapshot.windows[0];
        assert_eq!((five_hour.minutes, five_hour.used_percent), (300, 0.));
        assert_eq!(five_hour.resets_at, None);
        let weekly = &snapshot.windows[1];
        assert_eq!(weekly.minutes, 10_080);
        assert!((weekly.used_percent - 15.).abs() < 1e-6);
        assert_eq!(weekly.resets_at, Some(1_796_396_689_000));
        assert_eq!(snapshot.windows.len(), 2);
        let names: Vec<_> = snapshot.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, ["Gemini Models", "Claude and GPT models"]);
        assert_eq!(snapshot.groups[0].windows, snapshot.windows);
        let other = &snapshot.groups[1];
        assert_eq!(
            other.models.as_deref(),
            Some("Claude Opus 5.5, GPT-OSS 120B")
        );
        assert_eq!(
            other.windows.iter().map(|w| w.minutes).collect::<Vec<_>>(),
            [300, 10_080]
        );
        assert!((other.windows[1].used_percent - 90.).abs() < 1e-6);
    }

    #[test]
    fn plain_text_and_empty_groups_are_unavailable() {
        let error =
            parse("/usage is not available with a Gemini API key.\nSee AI Studio.").unwrap_err();
        assert!(error.unavailable);
        assert_eq!(
            error.message,
            "/usage is not available with a Gemini API key."
        );
        let error = parse(r#"{"response":"","command":{"data":{"groups":[]}}}"#).unwrap_err();
        assert!(error.unavailable);
        assert!(!parse("").unwrap_err().unavailable);
    }

    #[test]
    fn api_key_and_unconfigured_profiles_skip_cli_and_report_unavailable() {
        let _lock = crate::accounts::antigravity::lock_antigravity_binary_test();
        let root = tempfile::tempdir().unwrap();

        let api_profile = crate::accounts::Profile::new("usage-key", root.path());
        crate::accounts::antigravity::save_profile(
            &api_profile,
            &crate::accounts::antigravity::AntigravityProfileInput::GeminiApiKey {
                api_key: "test-key".into(),
                base_url: None,
            },
        )
        .unwrap();
        let err = fetch_for(&api_profile).unwrap_err();
        assert!(err.unavailable);
        assert_eq!(
            err.message,
            "Gemini API key profiles bill through Google AI Studio."
        );

        let unconfigured = crate::accounts::Profile::new("usage-empty", root.path());
        let err = fetch_for(&unconfigured).unwrap_err();
        assert!(err.unavailable);
        assert_eq!(err.message, "Antigravity profile is not configured.");
    }

    #[cfg(unix)]
    #[test]
    fn adc_profile_forwards_adc_environment_to_agy_usage_cli() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = crate::accounts::antigravity::lock_antigravity_binary_test();
        struct EnvGuard(&'static str, Option<std::ffi::OsString>);
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                unsafe {
                    if let Some(v) = &self.1 {
                        std::env::set_var(self.0, v);
                    } else {
                        std::env::remove_var(self.0);
                    }
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let adc_file = dir.path().join("adc.json");
        std::fs::write(
            &adc_file,
            r#"{"type":"authorized_user","quota_project_id":"usage-proj"}"#,
        )
        .unwrap();
        let profile = crate::accounts::Profile::new("usage-adc", dir.path());
        crate::accounts::antigravity::save_profile(
            &profile,
            &crate::accounts::antigravity::AntigravityProfileInput::Adc {
                credentials_path: adc_file.to_string_lossy().into_owned(),
                quota_project: None,
                location: Some("us-east1".into()),
            },
        )
        .unwrap();

        let fake_agy = dir.path().join("agy");
        std::fs::write(
            &fake_agy,
            format!(
                r#"#!/usr/bin/env python3
import json, os, sys
assert sys.argv[1:] == ['-p', '/usage', '--output-format', 'json']
assert os.environ.get('AGY_ADC_AUTH') == 'true'
assert os.environ.get('GOOGLE_APPLICATION_CREDENTIALS') == {:?}
assert os.environ.get('GOOGLE_CLOUD_QUOTA_PROJECT') == 'usage-proj'
assert os.environ.get('GOOGLE_CLOUD_PROJECT') == 'usage-proj'
assert os.environ.get('GOOGLE_CLOUD_LOCATION') == 'us-east1'
assert 'GEMINI_API_KEY' not in os.environ
print(json.dumps({{
    'command': {{
        'name': 'usage',
        'data': {{
            'groups': [{{
                'name': 'Gemini Models',
                'buckets': [{{'id': 'gemini-5h', 'window': '5h', 'remaining_fraction': 0.75, 'reset_time': '2026-12-04T15:04:49Z'}}]
            }}]
        }}
    }}
}}))
"#,
                adc_file.to_string_lossy().into_owned()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o700)).unwrap();

        let _guard = EnvGuard(
            "MONOCODE_ANTIGRAVITY_BINARY",
            std::env::var_os("MONOCODE_ANTIGRAVITY_BINARY"),
        );
        unsafe {
            std::env::set_var("MONOCODE_ANTIGRAVITY_BINARY", &fake_agy);
        }

        let snapshot = fetch_for(&profile).unwrap();
        assert_eq!(snapshot.windows.len(), 1);
        assert_eq!(snapshot.windows[0].minutes, 300);
        assert!((snapshot.windows[0].used_percent - 25.).abs() < 1e-6);
    }

    #[test]
    fn cli_errors_map_timeouts_and_exec_failures_to_failed_not_unavailable() {
        let missing = map_cli_error("Antigravity CLI not found".into());
        assert!(missing.unavailable);
        assert_eq!(missing.message, "Antigravity CLI not found");

        for transient in [
            "Provider request timed out",
            "Provider output exceeded its limit",
            "Permission denied (os error 13)",
        ] {
            let err = map_cli_error(transient.into());
            assert!(
                !err.unavailable,
                "expected `{transient}` to map to FetchError::failed"
            );
            assert_eq!(err.message, transient);
        }

        let _lock = crate::accounts::antigravity::lock_antigravity_binary_test();
        struct EnvGuard(&'static str, Option<std::ffi::OsString>);
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                unsafe {
                    if let Some(v) = &self.1 {
                        std::env::set_var(self.0, v);
                    } else {
                        std::env::remove_var(self.0);
                    }
                }
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let adc_file = dir.path().join("adc.json");
        std::fs::write(&adc_file, r#"{"type":"authorized_user"}"#).unwrap();
        let profile = crate::accounts::Profile::new("usage-adc-spawn-err", dir.path());
        crate::accounts::antigravity::save_profile(
            &profile,
            &crate::accounts::antigravity::AntigravityProfileInput::Adc {
                credentials_path: adc_file.to_string_lossy().into_owned(),
                quota_project: None,
                location: None,
            },
        )
        .unwrap();
        // Point MONOCODE_ANTIGRAVITY_BINARY to a non-executable directory so spawn fails.
        let _guard = EnvGuard(
            "MONOCODE_ANTIGRAVITY_BINARY",
            std::env::var_os("MONOCODE_ANTIGRAVITY_BINARY"),
        );
        unsafe {
            std::env::set_var("MONOCODE_ANTIGRAVITY_BINARY", dir.path());
        }
        let err = fetch_for(&profile).unwrap_err();
        assert!(!err.unavailable);
    }

    #[test]
    fn parse_keeps_claude_only_group_and_sorts_gemini_claude_other() {
        let claude_only = r#"{"command":{"name":"usage","data":{"groups":[{"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5, Claude Sonnet 5.5","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0.25,"reset_time":"2026-12-04T15:04:49Z"},{"id":"3p-5h","window":"5h","remaining_fraction":0.8,"reset_time":"2026-12-04T05:00:00Z"}]}]}}}"#;
        let snapshot = parse(claude_only).unwrap().ordered();
        assert_eq!(snapshot.groups.len(), 1);
        assert_eq!(snapshot.groups[0].name, "Claude and GPT models");
        assert_eq!(snapshot.windows, snapshot.groups[0].windows);
        assert_eq!(snapshot.windows.len(), 2);
        assert!((snapshot.windows[0].used_percent - 20.).abs() < 1e-6);
        assert!((snapshot.windows[1].used_percent - 75.).abs() < 1e-6);

        let mixed = r#"{"command":{"name":"usage","data":{"groups":[{"name":"Other models","buckets":[{"id":"o-5h","window":"5h","remaining_fraction":0.5,"reset_time":"1970-01-01T00:00:00Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-5h","window":"5h","remaining_fraction":0.7,"reset_time":"1970-01-01T00:00:00Z"}]},{"name":"Gemini Models","buckets":[{"id":"g-5h","window":"5h","remaining_fraction":0.9,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}"#;
        let snapshot = parse(mixed).unwrap();
        let names: Vec<_> = snapshot.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(
            names,
            ["Gemini Models", "Claude and GPT models", "Other models"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn fetch_for_populates_probed_tier_and_keeps_both_gemini_and_claude_groups() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = crate::accounts::antigravity::lock_antigravity_binary_test();
        struct EnvGuard(&'static str, Option<std::ffi::OsString>);
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                unsafe {
                    if let Some(v) = &self.1 {
                        std::env::set_var(self.0, v);
                    } else {
                        std::env::remove_var(self.0);
                    }
                }
            }
        }
        struct DefaultTierGuard;
        impl Drop for DefaultTierGuard {
            fn drop(&mut self) {
                crate::accounts::antigravity::invalidate_tier(&crate::accounts::Profile::default());
            }
        }
        let _default_guard = DefaultTierGuard;
        crate::accounts::antigravity::invalidate_tier(&crate::accounts::Profile::default());

        let dir = tempfile::tempdir().unwrap();
        let fake_agy = dir.path().join("agy");
        std::fs::write(
            &fake_agy,
            r#"#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:] == ['-p', '/usage', '--output-format', 'json']:
    print(json.dumps({
        'command': {
            'name': 'usage',
            'data': {
                'groups': [
                    {
                        'name': 'Claude and GPT models',
                        'description': 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
                        'buckets': [
                            {'id': '3p-weekly', 'window': 'weekly', 'remaining_fraction': 0.2, 'reset_time': '2026-12-08T00:00:00Z'},
                            {'id': '3p-5h', 'window': '5h', 'remaining_fraction': 0.6, 'reset_time': '2026-12-04T23:00:00Z'}
                        ]
                    },
                    {
                        'name': 'Gemini Models',
                        'buckets': [
                            {'id': 'gemini-weekly', 'window': 'weekly', 'remaining_fraction': 0.85, 'reset_time': '2026-12-08T00:00:00Z'},
                            {'id': 'gemini-5h', 'window': '5h', 'remaining_fraction': 0.9, 'reset_time': '2026-12-04T23:00:00Z'}
                        ]
                    }
                ]
            }
        }
    }))
elif sys.argv[1:] == ['acp']:
    if os.environ.get('FAIL_ACP_PROBE') == '1':
        sys.exit(1)
    for line in sys.stdin:
        req = json.loads(line)
        rid = req.get('id')
        m = req.get('method')
        if m == 'initialize':
            print(json.dumps({'jsonrpc': '2.0', 'id': rid, 'result': {'protocolVersion': 1}}), flush=True)
        elif m == 'session/new':
            print(json.dumps({
                'jsonrpc': '2.0',
                'id': rid,
                'result': {
                    'sessionId': 'usage-probe-1',
                    '_meta': {
                        'antigravity': {
                            'tier': {
                                'name': 'Google AI Ultra',
                                'id': 'g1-ultra-tier',
                                'upgradeUri': ''
                            }
                        }
                    }
                }
            }), flush=True)
        elif m == 'session/close':
            print(json.dumps({'jsonrpc': '2.0', 'id': rid, 'result': {}}), flush=True)
            break
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o700)).unwrap();

        let _bin_guard = EnvGuard(
            "MONOCODE_ANTIGRAVITY_BINARY",
            std::env::var_os("MONOCODE_ANTIGRAVITY_BINARY"),
        );
        let _fail_guard = EnvGuard("FAIL_ACP_PROBE", std::env::var_os("FAIL_ACP_PROBE"));
        unsafe {
            std::env::set_var("MONOCODE_ANTIGRAVITY_BINARY", &fake_agy);
            std::env::remove_var("FAIL_ACP_PROBE");
        }

        // 1. Live ACP tier probe populates identity.plan and preserves both groups.
        let snapshot = fetch_for(&crate::accounts::Profile::default())
            .unwrap()
            .ordered();
        assert_eq!(
            snapshot.identity.as_ref().and_then(|i| i.plan.as_deref()),
            Some("Google AI Ultra")
        );
        let group_names: Vec<_> = snapshot.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(group_names, ["Gemini Models", "Claude and GPT models"]);
        assert_eq!(snapshot.groups[0].windows.len(), 2);
        assert_eq!(snapshot.groups[1].windows.len(), 2);

        // 2. When ACP probe is unavailable and cache is empty, falls back to "Google Account".
        crate::accounts::antigravity::invalidate_tier(&crate::accounts::Profile::default());
        unsafe {
            std::env::set_var("FAIL_ACP_PROBE", "1");
        }
        let fallback = fetch_for(&crate::accounts::Profile::default())
            .unwrap()
            .ordered();
        assert_eq!(
            fallback.identity.as_ref().and_then(|i| i.plan.as_deref()),
            Some("Google Account")
        );
        assert_eq!(fallback.groups.len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn adc_profile_probes_acp_tier_even_when_usage_returns_no_quota_buckets() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = crate::accounts::antigravity::lock_antigravity_binary_test();
        struct EnvGuard(&'static str, Option<std::ffi::OsString>);
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                unsafe {
                    if let Some(v) = &self.1 {
                        std::env::set_var(self.0, v);
                    } else {
                        std::env::remove_var(self.0);
                    }
                }
            }
        }
        struct TierGuard(crate::accounts::Profile);
        impl Drop for TierGuard {
            fn drop(&mut self) {
                crate::accounts::antigravity::invalidate_tier(&self.0);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let adc_file = dir.path().join("adc.json");
        std::fs::write(
            &adc_file,
            r#"{"type":"authorized_user","quota_project_id":"enterprise-proj"}"#,
        )
        .unwrap();
        let profile = crate::accounts::Profile::new("usage-adc-no-quota", dir.path());
        crate::accounts::antigravity::save_profile(
            &profile,
            &crate::accounts::antigravity::AntigravityProfileInput::Adc {
                credentials_path: adc_file.to_string_lossy().into_owned(),
                quota_project: None,
                location: Some("us-central1".into()),
            },
        )
        .unwrap();
        let _adc_tier_guard = TierGuard(profile.clone());
        let _default_tier_guard = TierGuard(crate::accounts::Profile::default());
        crate::accounts::antigravity::invalidate_tier(&profile);
        crate::accounts::antigravity::invalidate_tier(&crate::accounts::Profile::default());

        let fake_agy = dir.path().join("agy");
        std::fs::write(
            &fake_agy,
            format!(
                r#"#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:] == ['-p', '/usage', '--output-format', 'json']:
    if os.environ.get('EMPTY_USAGE_OUTPUT') == '1':
        sys.exit(0)
    print(json.dumps({{
        'response': 'No quota buckets for GCP ADC.',
        'command': {{'name': 'usage', 'data': {{'groups': []}}}}
    }}))
elif sys.argv[1:] == ['acp']:
    assert os.environ.get('AGY_ADC_AUTH') == 'true'
    assert os.environ.get('GOOGLE_APPLICATION_CREDENTIALS') == {:?}
    for line in sys.stdin:
        req = json.loads(line)
        rid = req.get('id')
        m = req.get('method')
        if m == 'initialize':
            print(json.dumps({{'jsonrpc': '2.0', 'id': rid, 'result': {{'protocolVersion': 1}}}}), flush=True)
        elif m == 'session/new':
            print(json.dumps({{
                'jsonrpc': '2.0',
                'id': rid,
                'result': {{
                    'sessionId': 'adc-tier-probe-1',
                    '_meta': {{
                        'antigravity': {{
                            'tier': {{
                                'name': 'Gemini Enterprise Plus',
                                'id': 'gemini-enterprise-plus'
                            }}
                        }}
                    }}
                }}
            }}), flush=True)
        elif m == 'session/close':
            print(json.dumps({{'jsonrpc': '2.0', 'id': rid, 'result': {{}}}}), flush=True)
            break
"#,
                adc_file.to_string_lossy().into_owned()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o700)).unwrap();

        let _bin_guard = EnvGuard(
            "MONOCODE_ANTIGRAVITY_BINARY",
            std::env::var_os("MONOCODE_ANTIGRAVITY_BINARY"),
        );
        let _empty_guard = EnvGuard(
            "EMPTY_USAGE_OUTPUT",
            std::env::var_os("EMPTY_USAGE_OUTPUT"),
        );
        unsafe {
            std::env::set_var("MONOCODE_ANTIGRAVITY_BINARY", &fake_agy);
            std::env::remove_var("EMPTY_USAGE_OUTPUT");
        }

        // 1. Quota-unavailable JSON on an isolated ADC profile still probes ACP tier.
        let err = fetch_for(&profile).unwrap_err();
        assert!(err.unavailable);
        assert_eq!(err.message, "No quota buckets for GCP ADC.");
        assert_eq!(
            crate::accounts::antigravity::cached_tier(&profile).as_deref(),
            Some("Gemini Enterprise Plus")
        );
        assert_eq!(
            profile
                .identity(Kind::Antigravity)
                .and_then(|identity| identity.plan)
                .as_deref(),
            Some("Gemini Enterprise Plus")
        );

        // 2. Non-unavailable parse failure (empty output) does not probe ACP tier.
        crate::accounts::antigravity::invalidate_tier(&profile);
        unsafe {
            std::env::set_var("EMPTY_USAGE_OUTPUT", "1");
        }
        let err = fetch_for(&profile).unwrap_err();
        assert!(!err.unavailable);
        assert_eq!(crate::accounts::antigravity::cached_tier(&profile), None);

        // 3. Signed-out / quota-unavailable default profile does not probe ACP tier.
        unsafe {
            std::env::remove_var("EMPTY_USAGE_OUTPUT");
        }
        let err = fetch_for(&crate::accounts::Profile::default()).unwrap_err();
        assert!(err.unavailable);
        assert_eq!(
            crate::accounts::antigravity::cached_tier(&crate::accounts::Profile::default()),
            None
        );
    }
}
