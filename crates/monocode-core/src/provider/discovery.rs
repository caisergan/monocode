//! Some unrelated programs also install `pi`, `omp`, `fx`, `grok` or `dsh`. As in the
//! legacy binary resolver, verify their CLI contract before marking them installed.
use super::*;
use std::sync::OnceLock;

/// How long a failed `--help` probe is remembered for the same binary path and
/// modification time so unrelated or broken binaries aren't re-probed repeatedly.
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq, Eq)]
struct IdentityEntry {
    modified: Option<std::time::SystemTime>,
    matched: bool,
    checked_at: Instant,
}
type IdentityCache = HashMap<(Kind, PathBuf), IdentityEntry>;

pub(super) fn matches(kind: Kind, path: &Path) -> bool {
    if kind == Kind::Cursor {
        if path.components().any(|p| p.as_os_str() == ".grok") {
            return false;
        }
        if path.file_stem().is_some_and(|name| name == "agent") {
            // Inspect only one symlink hop, as in the Tauri resolver. Never
            // mistake Grok's unrelated `agent` shim for Cursor.
            return std::fs::read_link(path).ok().is_some_and(|target| {
                target
                    .to_string_lossy()
                    .to_lowercase()
                    .contains("cursor-agent")
            });
        }
    }
    if !matches!(
        kind,
        Kind::Pi | Kind::Omp | Kind::Fx | Kind::Grok | Kind::Dsh
    ) {
        return true;
    }
    static CACHE: OnceLock<Mutex<IdentityCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    matches_with(
        cache,
        kind,
        path,
        Instant::now,
        NEGATIVE_CACHE_TTL,
        probe_help,
    )
}

fn matches_with(
    cache: &Mutex<IdentityCache>,
    kind: Kind,
    path: &Path,
    now: impl Fn() -> Instant,
    negative_ttl: Duration,
    probe: impl FnOnce(Kind, &Path) -> bool,
) -> bool {
    let key = (kind, path.to_path_buf());
    let modified = path.metadata().ok().and_then(|m| m.modified().ok());
    if let Some(entry) = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()
    {
        if entry.modified == modified {
            if entry.matched {
                return true;
            }
            if now().saturating_duration_since(entry.checked_at) < negative_ttl {
                return false;
            }
        }
    }
    let valid = probe(kind, path);
    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(
        key,
        IdentityEntry {
            modified,
            matched: valid,
            checked_at: now(),
        },
    );
    valid
}

fn probe_help(kind: Kind, path: &Path) -> bool {
    let mut command = Command::new(path);
    command
        .arg("--help")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::scm::shell::apply_gui_env(&mut command);
    process::isolate(&mut command);
    let Ok(mut child) = command.spawn() else {
        return false;
    };
    let _registration = process::register(child.id());
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    let reader = thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.take(64 * 1024).read_to_string(&mut text);
        let _ = tx.send(text);
    });
    let text = rx.recv_timeout(Duration::from_secs(3)).unwrap_or_default();
    process::terminate(&mut child);
    drop(rx);
    let _ = reader.join();
    help_matches(kind, &text.to_lowercase())
}
fn help_matches(kind: Kind, text: &str) -> bool {
    match kind {
        Kind::Pi | Kind::Omp => text.contains("--mode") && text.contains("rpc"),
        Kind::Fx => {
            text.contains("acp") && (text.contains("fx.sh") || text.contains("coding agent"))
        }
        Kind::Grok => text.contains("agent") && (text.contains("x.ai") || text.contains("grok")),
        Kind::Dsh => text.contains("deepseek harness") && text.contains("--profile"),
        _ => true,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unrelated_binaries_with_the_same_name() {
        assert!(!help_matches(
            Kind::Fx,
            "fx: command-line json processing tool"
        ));
        assert!(help_matches(
            Kind::Fx,
            "fx: coding agent. acp stdio. https://fx.sh"
        ));
        assert!(!help_matches(
            Kind::Pi,
            "pi: print digits of pi --precision"
        ));
        assert!(help_matches(Kind::Pi, "pi --mode rpc"));
        assert!(help_matches(Kind::Grok, "grok build: x.ai agent stdio"));
        assert!(!help_matches(
            Kind::Dsh,
            "dsh - dancer's shell, or distributed shell. -m machine -a all"
        ));
        assert!(help_matches(
            Kind::Dsh,
            "usage: dsh [--profile] <name>\ndsh: boot a deepseek harness profile"
        ));
    }

    #[test]
    fn negative_probe_cache_suppresses_repeats_until_ttl_or_file_change() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("fx");
        std::fs::write(&binary, "not-fx-coding-agent").unwrap();
        let cache = Mutex::new(IdentityCache::new());
        let t0 = Instant::now();
        let mut probes = 0;

        // First probe fails and is cached negatively.
        assert!(!matches_with(
            &cache,
            Kind::Fx,
            &binary,
            || t0,
            NEGATIVE_CACHE_TTL,
            |_, _| {
                probes += 1;
                false
            },
        ));
        assert_eq!(probes, 1);

        // Within TTL with the same mtime, the negative cache short-circuits without probing.
        assert!(!matches_with(
            &cache,
            Kind::Fx,
            &binary,
            || t0 + Duration::from_secs(30),
            NEGATIVE_CACHE_TTL,
            |_, _| {
                probes += 1;
                true
            },
        ));
        assert_eq!(probes, 1);

        // A different Kind at the same path is cached independently.
        assert!(!matches_with(
            &cache,
            Kind::Pi,
            &binary,
            || t0 + Duration::from_secs(30),
            NEGATIVE_CACHE_TTL,
            |_, _| {
                probes += 1;
                false
            },
        ));
        assert_eq!(probes, 2);

        // Once TTL expires, the binary is probed again and a positive result replaces the negative one.
        assert!(matches_with(
            &cache,
            Kind::Fx,
            &binary,
            || t0 + NEGATIVE_CACHE_TTL,
            NEGATIVE_CACHE_TTL,
            |_, _| {
                probes += 1;
                true
            },
        ));
        assert_eq!(probes, 3);

        // Positive entries stay cached past the negative TTL while mtime is unchanged.
        assert!(matches_with(
            &cache,
            Kind::Fx,
            &binary,
            || t0 + NEGATIVE_CACHE_TTL * 10,
            NEGATIVE_CACHE_TTL,
            |_, _| {
                probes += 1;
                false
            },
        ));
        assert_eq!(probes, 3);

        // Removing the file changes its metadata (`Some(mtime)` -> `None`), invalidating the cache immediately.
        std::fs::remove_file(&binary).unwrap();
        assert!(!matches_with(
            &cache,
            Kind::Fx,
            &binary,
            || t0 + NEGATIVE_CACHE_TTL * 10,
            NEGATIVE_CACHE_TTL,
            |_, _| {
                probes += 1;
                false
            },
        ));
        assert_eq!(probes, 4);

        // Creating a new file changes `None` -> `Some(mtime)` and bypasses the negative cache immediately.
        std::fs::write(&binary, "fx coding agent").unwrap();
        assert!(matches_with(
            &cache,
            Kind::Fx,
            &binary,
            || t0 + NEGATIVE_CACHE_TTL * 10 + Duration::from_secs(1),
            NEGATIVE_CACHE_TTL,
            |_, _| {
                probes += 1;
                true
            },
        ));
        assert_eq!(probes, 5);
    }
}
