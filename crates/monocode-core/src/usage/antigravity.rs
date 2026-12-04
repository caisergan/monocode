//! Antigravity quota, read with the CLI's own `agy -p /usage --output-format
//! json`: no model turn, and MonoCode never touches agy's Google login. Each
//! model group has its own limits. The chip shows Gemini, the group MonoCode
//! runs; the popover shows every group.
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
    parse(&output)
}

fn map_cli_error(error: String) -> FetchError {
    if error.to_ascii_lowercase().contains("cli not found") {
        FetchError::unavailable(error)
    } else {
        FetchError::failed(error)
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
    // Gemini first: its limits are the chip's.
    groups.sort_by_key(|group| !group.name.to_lowercase().contains("gemini"));
    let Some(gemini) = groups
        .first()
        .filter(|group| group.name.to_lowercase().contains("gemini"))
    else {
        let message = value["response"]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or("No Antigravity Gemini quota is available for this account.");
        return Err(FetchError::unavailable(message.to_owned()));
    };
    Ok(Snapshot {
        windows: gemini.windows.clone(),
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
}
