use super::Profile;
use crate::provider::Kind;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
#[derive(Clone, Serialize, Deserialize, Default, Debug, PartialEq)]
pub struct Identity {
    pub email: Option<String>,
    pub name: Option<String>,
    pub plan: Option<String>,
    pub organization: Option<String>,
}
pub(super) fn read(profile: &Profile, kind: Kind) -> Option<Identity> {
    let dir = profile.directory(kind).ok()?;
    match kind {
        Kind::Claude => claude_identity(dir),
        Kind::Codex => codex_identity(dir),
        Kind::Antigravity => antigravity_identity(profile),
        _ => None,
    }
}
fn home() -> Option<PathBuf> {
    super::home()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn capitalize(value: &str) -> String {
    let mut chars = value.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

fn claude_identity(dir: Option<PathBuf>) -> Option<Identity> {
    let path = match dir {
        Some(dir) => dir.join(".claude.json"),
        None => home()?.join(".claude.json"),
    };
    parse_claude_identity(&read_json(&path)?)
}

/// Parse the `oauthAccount` block Claude Code writes to `.claude.json`.
fn parse_claude_identity(config: &Value) -> Option<Identity> {
    let account = config.get("oauthAccount")?;
    // organizationType is e.g. "claude_max", "claude_pro", "claude_team".
    let plan = text(account, "organizationType")
        .map(|kind| capitalize(kind.strip_prefix("claude_").unwrap_or(&kind)));
    Some(Identity {
        email: text(account, "emailAddress"),
        name: text(account, "displayName").or_else(|| text(account, "fullName")),
        plan,
        organization: text(account, "organizationName"),
    })
}

fn codex_identity(dir: Option<PathBuf>) -> Option<Identity> {
    let dir = match dir {
        Some(dir) => dir,
        None => std::env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .or_else(|| home().map(|home| home.join(".codex")))?,
    };
    parse_codex_identity(&read_json(&dir.join("auth.json"))?)
}

/// Parse the claims of the `id_token` in Codex's `auth.json`.
fn parse_codex_identity(auth: &Value) -> Option<Identity> {
    let id_token = auth.get("tokens")?.get("id_token")?.as_str()?;
    let payload = id_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    let openai = claims.get("https://api.openai.com/auth");
    let organization = openai
        .and_then(|auth| auth.get("organizations"))
        .and_then(Value::as_array)
        .and_then(|orgs| {
            orgs.iter()
                .find(|org| org.get("is_default").and_then(Value::as_bool) == Some(true))
        })
        .and_then(|org| text(org, "title"));
    Some(Identity {
        email: text(&claims, "email").or_else(|| {
            claims
                .get("https://api.openai.com/profile")
                .and_then(|profile| text(profile, "email"))
        }),
        name: text(&claims, "name"),
        plan: openai
            .and_then(|auth| text(auth, "chatgpt_plan_type"))
            .map(|plan| capitalize(&plan)),
        organization,
    })
}

fn antigravity_identity(profile: &Profile) -> Option<Identity> {
    if profile.id == super::DEFAULT {
        return Some(Identity {
            email: None,
            name: None,
            plan: Some(
                super::antigravity::cached_tier(profile)
                    .unwrap_or_else(|| "Google Account".into()),
            ),
            organization: None,
        });
    }
    let config = super::antigravity::load_profile(profile).ok()??;
    match config {
        super::antigravity::AntigravityProfileConfig::Adc {
            credentials_path,
            quota_project,
            location,
        } => {
            let project = quota_project.or_else(|| {
                super::antigravity::adc_quota_project_from_file(Path::new(&credentials_path))
            });
            let loc = location.unwrap_or_else(|| "global".into());
            let name = match &project {
                Some(project) => format!("{project} · {loc}"),
                None => loc,
            };
            Some(Identity {
                email: None,
                name: Some(name),
                plan: Some(
                    super::antigravity::cached_tier(profile)
                        .unwrap_or_else(|| "Google Cloud ADC".into()),
                ),
                organization: project,
            })
        }
        super::antigravity::AntigravityProfileConfig::GeminiApiKey { base_url } => Some(Identity {
            email: None,
            name: Some(base_url.unwrap_or_else(|| "Google AI Studio".into())),
            plan: Some("Gemini API Key".into()),
            organization: None,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn identity(
        email: Option<&str>,
        name: Option<&str>,
        plan: Option<&str>,
        organization: Option<&str>,
    ) -> Option<Identity> {
        Some(Identity {
            email: email.map(String::from),
            name: name.map(String::from),
            plan: plan.map(String::from),
            organization: organization.map(String::from),
        })
    }

    fn codex_auth(claims: Value) -> Value {
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&claims).unwrap());
        json!({ "tokens": { "id_token": format!("header.{payload}.signature") } })
    }

    #[test]
    fn claude_reads_oauth_account() {
        let config = json!({
            "oauthAccount": {
                "emailAddress": "ada@example.com",
                "displayName": "Ada",
                "fullName": "Ada Lovelace",
                "organizationType": "claude_team",
                "organizationName": "Acme"
            }
        });
        assert_eq!(
            parse_claude_identity(&config),
            identity(
                Some("ada@example.com"),
                Some("Ada"),
                Some("Team"),
                Some("Acme")
            )
        );
    }

    #[test]
    fn claude_falls_back_to_full_name_and_keeps_missing_email_optional() {
        let config = json!({
            "oauthAccount": { "fullName": "Ada Lovelace", "organizationType": "claude_max" }
        });
        assert_eq!(
            parse_claude_identity(&config),
            identity(None, Some("Ada Lovelace"), Some("Max"), None)
        );
    }

    #[test]
    fn claude_without_oauth_account_is_signed_out() {
        assert_eq!(parse_claude_identity(&json!({ "numStartups": 3 })), None);
    }

    #[test]
    fn codex_reads_id_token_claims() {
        let auth = codex_auth(json!({
            "email": "ada@example.com",
            "name": "Ada",
            "https://api.openai.com/auth": {
                "chatgpt_plan_type": "plus",
                "organizations": [
                    { "title": "Other", "is_default": false },
                    { "title": "Personal", "is_default": true }
                ]
            }
        }));
        assert_eq!(
            parse_codex_identity(&auth),
            identity(
                Some("ada@example.com"),
                Some("Ada"),
                Some("Plus"),
                Some("Personal")
            )
        );
    }

    #[test]
    fn codex_falls_back_to_namespaced_profile_email() {
        let auth = codex_auth(json!({
            "https://api.openai.com/profile": { "email": "ada@example.com" }
        }));
        assert_eq!(
            parse_codex_identity(&auth),
            identity(Some("ada@example.com"), None, None, None)
        );
    }

    #[test]
    fn codex_rejects_malformed_tokens() {
        let token = |id_token: &str| json!({ "tokens": { "id_token": id_token } });
        assert_eq!(parse_codex_identity(&token("no-dots")), None);
        assert_eq!(parse_codex_identity(&token("header.!!!.signature")), None);
        let not_json = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("not json");
        assert_eq!(
            parse_codex_identity(&token(&format!("h.{not_json}.s"))),
            None
        );
        assert_eq!(
            parse_codex_identity(&json!({ "OPENAI_API_KEY": "sk-x" })),
            None
        );
    }

    #[test]
    fn antigravity_identity_covers_default_adc_api_key_and_unconfigured() {
        let _lock = super::super::antigravity::lock_antigravity_binary_test();
        struct DefaultTierGuard;
        impl Drop for DefaultTierGuard {
            fn drop(&mut self) {
                super::super::antigravity::invalidate_tier(&Profile::default());
            }
        }
        let _default_guard = DefaultTierGuard;
        super::super::antigravity::invalidate_tier(&Profile::default());

        let root = tempfile::tempdir().unwrap();

        assert_eq!(
            Profile::default().identity(Kind::Antigravity),
            identity(None, None, Some("Google Account"), None)
        );
        super::super::antigravity::remember_tier(&Profile::default(), "Google AI Ultra");
        assert_eq!(
            Profile::default().identity(Kind::Antigravity),
            identity(None, None, Some("Google AI Ultra"), None)
        );
        super::super::antigravity::invalidate_tier(&Profile::default());

        let unconfigured = Profile::new("empty-agy", root.path());
        assert_eq!(unconfigured.identity(Kind::Antigravity), None);

        let adc_file = root.path().join("adc.json");
        std::fs::write(
            &adc_file,
            r#"{"type":"authorized_user","quota_project_id":"file-proj"}"#,
        )
        .unwrap();
        let adc_explicit = Profile::new("adc-explicit", root.path());
        super::super::antigravity::save_profile(
            &adc_explicit,
            &super::super::antigravity::AntigravityProfileInput::Adc {
                credentials_path: adc_file.to_string_lossy().into_owned(),
                quota_project: Some("override-proj".into()),
                location: Some("us-central1".into()),
            },
        )
        .unwrap();
        assert_eq!(
            adc_explicit.identity(Kind::Antigravity),
            identity(
                None,
                Some("override-proj · us-central1"),
                Some("Google Cloud ADC"),
                Some("override-proj")
            )
        );
        super::super::antigravity::remember_tier(&adc_explicit, "Gemini Enterprise");
        assert_eq!(
            adc_explicit.identity(Kind::Antigravity),
            identity(
                None,
                Some("override-proj · us-central1"),
                Some("Gemini Enterprise"),
                Some("override-proj")
            )
        );
        super::super::antigravity::invalidate_tier(&adc_explicit);

        let adc_inferred = Profile::new("adc-inferred", root.path());
        super::super::antigravity::save_profile(
            &adc_inferred,
            &super::super::antigravity::AntigravityProfileInput::Adc {
                credentials_path: adc_file.to_string_lossy().into_owned(),
                quota_project: None,
                location: None,
            },
        )
        .unwrap();
        assert_eq!(
            adc_inferred.identity(Kind::Antigravity),
            identity(
                None,
                Some("file-proj · global"),
                Some("Google Cloud ADC"),
                Some("file-proj")
            )
        );

        let adc_bare_file = root.path().join("adc-bare.json");
        std::fs::write(&adc_bare_file, r#"{"type":"authorized_user"}"#).unwrap();
        let adc_bare = Profile::new("adc-bare", root.path());
        super::super::antigravity::save_profile(
            &adc_bare,
            &super::super::antigravity::AntigravityProfileInput::Adc {
                credentials_path: adc_bare_file.to_string_lossy().into_owned(),
                quota_project: None,
                location: None,
            },
        )
        .unwrap();
        assert_eq!(
            adc_bare.identity(Kind::Antigravity),
            identity(None, Some("global"), Some("Google Cloud ADC"), None)
        );

        let api_default_url = Profile::new("key-default", root.path());
        super::super::antigravity::save_profile(
            &api_default_url,
            &super::super::antigravity::AntigravityProfileInput::GeminiApiKey {
                api_key: "secret".into(),
                base_url: None,
            },
        )
        .unwrap();
        assert_eq!(
            api_default_url.identity(Kind::Antigravity),
            identity(None, Some("Google AI Studio"), Some("Gemini API Key"), None)
        );

        let api_custom_url = Profile::new("key-custom", root.path());
        super::super::antigravity::save_profile(
            &api_custom_url,
            &super::super::antigravity::AntigravityProfileInput::GeminiApiKey {
                api_key: "secret".into(),
                base_url: Some("https://proxy.example.test".into()),
            },
        )
        .unwrap();
        assert_eq!(
            api_custom_url.identity(Kind::Antigravity),
            identity(
                None,
                Some("https://proxy.example.test"),
                Some("Gemini API Key"),
                None
            )
        );
    }
}
