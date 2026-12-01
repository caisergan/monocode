//! Builds MonoCode Host on this computer from the fork's dev branch. "Update
//! Host" installs that package, because the release packages are upstream's
//! and lack the fork's host changes.
use super::ssh::Job;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

pub const REPOSITORY: &str = "https://github.com/caisergan/monocode.git";
pub const BRANCH: &str = "dev";
/// `npm ci` reruns only when the lockfile differs from the one recorded here.
const LOCK_MARKER: &str = "node_modules/.monocode-host-lock";

pub struct HostPackage {
    pub file: String,
    pub bytes: Vec<u8>,
    pub sha256: String,
    pub version: String,
    /// Set when `bytes` leaves out Node: the machine's host has the same one.
    pub reuse_node: Option<String>,
}

fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let text = text.trim();
    let start = text
        .char_indices()
        .rev()
        .nth(1999)
        .map_or(0, |(index, _)| index);
    text[start..].to_string()
}

const BUILD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);
const HEAD_TTL: Duration = Duration::from_secs(5 * 60);

static HEAD: std::sync::Mutex<Option<(Instant, Option<String>)>> = std::sync::Mutex::new(None);

pub(super) fn run(job: Option<&Job>, command: Command, what: &str) -> Result<String, String> {
    run_with_timeout(job, command, what, BUILD_TIMEOUT)
}

fn run_with_timeout(
    job: Option<&Job>,
    mut command: Command,
    what: &str,
    timeout: Duration,
) -> Result<String, String> {
    // Keep a PATH the caller chose, such as one with portable build tools.
    let path = command
        .get_envs()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        .and_then(|(_, value)| value.map(|value| value.to_os_string()));
    crate::scm::shell::apply_gui_env(&mut command);
    if let Some(path) = path {
        command.env("PATH", path);
    }
    // An app started from a git hook or terminal must not aim git elsewhere.
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            command.env_remove(key);
        }
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|e| format!("{what} failed: could not start {e}"))?;
    let read = |mut reader: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut output = Vec::new();
            let _ = reader.read_to_end(&mut output);
            output
        })
    };
    let stdout = read(Box::new(child.stdout.take().unwrap()));
    let stderr = read(Box::new(child.stderr.take().unwrap()));
    let deadline = Instant::now() + timeout;
    let status = loop {
        let cancelled = job.is_some_and(|job| job.cancelled.load(Ordering::Relaxed));
        if cancelled || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(if cancelled {
                "Connection cancelled".into()
            } else {
                format!("{what} timed out")
            });
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(error) => return Err(format!("{what} failed: {error}")),
        }
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    if !status.success() {
        let detail = tail(if stderr.is_empty() { &stdout } else { &stderr });
        return Err(format!("{what} failed: {detail}"));
    }
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

fn git(mut command: Command, dir: Option<&Path>) -> Command {
    crate::git::scrub_git_env(&mut command);
    if let Some(dir) = dir {
        command.arg("-C").arg(dir);
    }
    // Global hooks (core.hooksPath) would run in a checkout nobody edits.
    command.args(["-c", "core.hooksPath=/dev/null"]);
    command
}

fn parse_head(output: &str) -> Result<String, String> {
    output
        .split_whitespace()
        .next()
        .filter(|commit| commit.len() == 40 && commit.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_string)
        .ok_or_else(|| format!("{BRANCH} was not found in {REPOSITORY}"))
}

/// The commit at the tip of the source branch.
pub fn latest_commit() -> Result<String, String> {
    if crate::scm::shell::resolve_gui_binary("git").is_none() {
        return latest_commit_over_http();
    }
    let mut command = git(Command::new("git"), None);
    command.args(["ls-remote", REPOSITORY, &format!("refs/heads/{BRANCH}")]);
    parse_head(&run_with_timeout(
        None,
        command,
        "Checking the host source",
        CHECK_TIMEOUT,
    )?)
}

/// [`latest_commit`] without Git, which Windows does not ship: the refs Git's
/// smart HTTP protocol lists before a clone.
fn latest_commit_over_http() -> Result<String, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout(CHECK_TIMEOUT)
        .build();
    let body = agent
        .get(&format!("{REPOSITORY}/info/refs?service=git-upload-pack"))
        .set("User-Agent", "git/2 (MonoCode)")
        .call()
        .map_err(|e| format!("Checking the host source failed: {e}"))?
        .into_string()
        .map_err(|e| format!("Checking the host source failed: {e}"))?;
    parse_advertised_head(&body)
}

/// Finds the branch in a `git-upload-pack` advertisement, whose pkt-lines read
/// `<4 hex length><commit> <ref>` with capabilities after a NUL on the first.
fn parse_advertised_head(body: &str) -> Result<String, String> {
    let wanted = format!("refs/heads/{BRANCH}");
    body.split('\n')
        .filter_map(|line| line.split('\0').next()?.rsplit_once(' '))
        .find(|(_, name)| *name == wanted)
        .and_then(|(left, _)| left.get(left.len().checked_sub(40)?..))
        .filter(|commit| commit.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_string)
        .ok_or_else(|| format!("{BRANCH} was not found in {REPOSITORY}"))
}

/// Returns the cached source branch tip without performing network I/O.
pub fn peek_latest_commit() -> Option<String> {
    HEAD.lock()
        .ok()
        .and_then(|head| head.as_ref().and_then(|(_, commit)| commit.clone()))
}

/// Whether the cached source branch tip is still within its five-minute TTL.
pub fn latest_commit_is_fresh() -> bool {
    HEAD.lock()
        .ok()
        .and_then(|head| head.as_ref().map(|(at, _)| at.elapsed() < HEAD_TTL))
        .unwrap_or(false)
}

/// [`latest_commit`], asked at most every five minutes; None when it failed.
/// Does not hold the cache mutex while the network check runs.
pub fn latest_commit_cached() -> Option<String> {
    {
        let head = HEAD.lock().ok()?;
        if let Some((at, commit)) = head.as_ref() {
            if at.elapsed() < HEAD_TTL {
                return commit.clone();
            }
        }
    }
    let commit = latest_commit().ok();
    if let Ok(mut head) = HEAD.lock() {
        *head = Some((Instant::now(), commit.clone()));
    }
    commit
}

/// Prints the machine's platform and the Node of the host it runs, if any.
pub const MACHINE_PROBE: &str = r#"printf 'MONOCODE_UNAME %s %s\n' "$(uname -s)" "$(uname -m)"
R=$(cat "$HOME/.monocode-host/runtime-path" 2>/dev/null) && [ -x "$R/bin/node" ] &&
  printf 'MONOCODE_NODE %s\nMONOCODE_NODE_VERSION %s\n' "$R/bin/node" "$("$R/bin/node" --version)"
true
"#;

/// [`MACHINE_PROBE`] for a Windows host, run by PowerShell. The package
/// always carries its own Node there, so it reports only the architecture.
pub const WINDOWS_MACHINE_PROBE: &str = "$arch = $env:PROCESSOR_ARCHITEW6432\nif (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }\nWrite-Output \"MONOCODE_UNAME Windows $arch\"\n";

pub struct Machine {
    /// The package target, such as `linux-x64`.
    pub target: String,
    /// The installed host's Node executable and its `--version`.
    pub node: Option<(String, String)>,
}

/// Reads [`MACHINE_PROBE`] output, which may follow login shell noise.
pub fn parse_machine(output: &str) -> Result<Machine, String> {
    let field = |name: &str| {
        output
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix(name)?.strip_prefix(' '))
    };
    let mut uname = field("MONOCODE_UNAME").unwrap_or("").split_whitespace();
    let (system, machine) = (uname.next().unwrap_or(""), uname.next().unwrap_or(""));
    let os = match system {
        "Linux" => "linux",
        "Darwin" => "darwin",
        "Windows" => "win32",
        _ => return Err(format!("Unsupported host platform: {system} {machine}")),
    };
    let arch = match machine.to_ascii_lowercase().as_str() {
        "x86_64" | "amd64" => "x64",
        "arm64" | "aarch64" => "arm64",
        _ => return Err(format!("Unsupported host platform: {system} {machine}")),
    };
    let node = field("MONOCODE_NODE")
        .zip(field("MONOCODE_NODE_VERSION"))
        .map(|(path, version)| (path.to_string(), version.trim().to_string()));
    Ok(Machine {
        target: format!("{os}-{arch}"),
        node,
    })
}

/// Checks out the latest source branch under `data_dir` and packages the host
/// for `machine`.
pub(crate) fn build(data_dir: &Path, machine: &Machine, job: &Job) -> Result<HostPackage, String> {
    let tools = super::host_tools::toolchain(data_dir, job)?;
    build_with(data_dir, machine, job, &tools)
}

fn build_with(
    data_dir: &Path,
    machine: &Machine,
    job: &Job,
    tools: &super::host_tools::Toolchain,
) -> Result<HostPackage, String> {
    let target = machine.target.as_str();
    let dir: PathBuf = data_dir.join("host-source");
    if dir.join(".git").is_dir() {
        job.message(&format!("Fetching the latest {BRANCH} branch…"));
        let mut fetch = git(tools.git(), Some(&dir));
        fetch.args(["fetch", "--depth", "1", REPOSITORY, BRANCH]);
        run(Some(job), fetch, "Fetching the host source")?;
        let mut checkout = git(tools.git(), Some(&dir));
        checkout.args(["checkout", "--force", "--detach", "FETCH_HEAD"]);
        run(Some(job), checkout, "Checking out the host source")?;
    } else {
        job.message("Downloading the MonoCode source…");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
        let mut clone = git(tools.git(), None);
        clone
            .args([
                "clone",
                "--depth",
                "1",
                "--single-branch",
                "--branch",
                BRANCH,
                REPOSITORY,
            ])
            .arg(&dir);
        run(Some(job), clone, "Downloading the host source")?;
    }

    let lock = std::fs::read(dir.join("package-lock.json")).map_err(|e| e.to_string())?;
    let lock = format!("{:x}", Sha256::digest(&lock));
    if std::fs::read_to_string(dir.join(LOCK_MARKER))
        .ok()
        .as_deref()
        != Some(lock.as_str())
    {
        job.message("Installing build tools (the first update takes a few minutes)…");
        let mut install = tools.npm();
        // Lifecycle scripts are not needed to bundle the host.
        install
            .args(["ci", "--ignore-scripts", "--no-audit", "--no-fund"])
            .current_dir(&dir);
        run(Some(job), install, "Installing build tools")?;
        std::fs::write(dir.join(LOCK_MARKER), &lock).map_err(|e| e.to_string())?;
    }

    job.message("Building MonoCode Host…");
    let mut package = tools.npm();
    package
        .args(["run", "host:package", "--", "--target", target])
        .current_dir(&dir);
    run(Some(job), package, "Building MonoCode Host")?;

    let windows = target.starts_with("win32-");
    let file = format!(
        "monocode-host-{target}.{}",
        if windows { "zip" } else { "tar.gz" }
    );
    let output = dir.join("build/host-packages");
    let read_json = |path: PathBuf| -> Result<serde_json::Value, String> {
        serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())
    };
    let field = |value: &serde_json::Value, key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| format!("The host package has no {key}"))
    };
    let version = field(&read_json(dir.join("package.json"))?, "version")?;
    let node_version = field(
        &read_json(output.join(target).join("version.json"))?,
        "nodeVersion",
    )?;
    // Node is most of the package; a slow uplink takes minutes to send it.
    // Windows packages keep node.exe; the bootstrap there has no way to reuse one.
    let reuse_node = machine
        .node
        .as_ref()
        .filter(|_| !windows)
        .filter(|(_, installed)| *installed == format!("v{node_version}"))
        .map(|(path, _)| path.clone());
    let archive = if reuse_node.is_some() {
        let slim = output.join(format!("without-node-{file}"));
        let mut tar = Command::new("tar");
        tar.arg("-czf")
            .arg(&slim)
            .arg("-C")
            .arg(output.join(target))
            .args(["--exclude", "./bin/node", "."])
            .env("COPYFILE_DISABLE", "1");
        run(Some(job), tar, "Packing MonoCode Host")?;
        slim
    } else {
        output.join(&file)
    };
    let bytes = std::fs::read(archive).map_err(|e| e.to_string())?;
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    Ok(HostPackage {
        file,
        bytes,
        sha256,
        version,
        reuse_node,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_platform_and_installed_node_from_the_probe() {
        let machine = parse_machine(
            "Welcome to Ubuntu\nMONOCODE_UNAME Linux x86_64\nMONOCODE_NODE /home/me/.monocode-host/runtime/a b/bin/node\nMONOCODE_NODE_VERSION v24.21.0\n",
        )
        .unwrap();
        assert_eq!(machine.target, "linux-x64");
        assert_eq!(
            machine.node,
            Some((
                "/home/me/.monocode-host/runtime/a b/bin/node".into(),
                "v24.21.0".into()
            ))
        );
        let fresh = parse_machine("MONOCODE_UNAME Darwin arm64\n").unwrap();
        assert_eq!(fresh.target, "darwin-arm64");
        assert_eq!(fresh.node, None);
        assert_eq!(
            parse_machine("MONOCODE_UNAME Linux aarch64")
                .unwrap()
                .target,
            "linux-arm64"
        );
        assert!(parse_machine("MONOCODE_UNAME FreeBSD amd64").is_err());
        assert!(parse_machine("MONOCODE_UNAME Linux riscv64").is_err());
        assert!(parse_machine("").is_err());
    }

    /// Builds a Windows host package from the source branch with portable
    /// Git and Node.js, as a Windows desktop without either does on its first
    /// "Update Host". MONOCODE_E2E_DATA=<scratch dir> to run.
    #[test]
    #[ignore = "downloads Git and Node.js, clones the source branch and builds it"]
    fn builds_a_package_with_portable_tools() {
        let data = PathBuf::from(std::env::var("MONOCODE_E2E_DATA").expect("MONOCODE_E2E_DATA"));
        let job = Job::new();
        let tools = super::super::host_tools::toolchain_with(&data, &job, |_| None).unwrap();
        let machine = parse_machine("MONOCODE_UNAME Windows AMD64\r\n").unwrap();
        let started = Instant::now();
        let package = build_with(&data, &machine, &job, &tools).unwrap();
        eprintln!(
            "built {} ({} bytes) in {:?}",
            package.file,
            package.bytes.len(),
            started.elapsed()
        );
        assert_eq!(package.file, "monocode-host-win32-x64.zip");
        assert!(package.reuse_node.is_none());
        assert!(package.bytes.len() > 10 << 20);
    }

    #[test]
    fn reads_the_windows_architecture_from_powershell() {
        let machine = parse_machine("noise\r\nMONOCODE_UNAME Windows AMD64\r\n").unwrap();
        assert_eq!(machine.target, "win32-x64");
        assert!(machine.node.is_none());
        assert_eq!(
            parse_machine("MONOCODE_UNAME Windows ARM64\r\n")
                .unwrap()
                .target,
            "win32-arm64"
        );
        assert!(parse_machine("MONOCODE_UNAME Windows x86\r\n").is_err());
        assert!(WINDOWS_MACHINE_PROBE.contains("PROCESSOR_ARCHITEW6432"));
    }

    #[test]
    fn reads_the_branch_head_from_the_http_advertisement() {
        let dev = "3f8ee43b2a88ec2f0c7147a082ccfd84d7bab127";
        let main = "09d04436aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let body = format!(
            "001e# service=git-upload-pack\n0000015a{main} HEAD\0multi_ack thin-pack symref=HEAD:refs/heads/main\n003f{dev} refs/heads/dev\n0042{dev} refs/heads/dev-old\n003f{main} refs/heads/main\n0000"
        );
        assert_eq!(parse_advertised_head(&body).unwrap(), dev);
        assert!(parse_advertised_head("001e# service=git-upload-pack\n0000").is_err());
        assert!(parse_advertised_head("0010 refs/heads/dev\n").is_err());
    }

    #[test]
    fn reads_the_branch_head_from_ls_remote() {
        let commit = "1d1a7e275e9902c28307ba9e57b8570ec0e697cc";
        assert_eq!(
            parse_head(&format!("{commit}\trefs/heads/dev\n")).unwrap(),
            commit
        );
        assert!(parse_head("").is_err());
        assert!(parse_head("not-a-commit\trefs/heads/dev").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn run_with_timeout_stops_slow_source_checks() {
        // Warm up the login-shell PATH OnceLock so timing measures only the command timeout.
        let _ = crate::scm::shell::resolve_gui_binary("sh");
        let mut command = Command::new("sleep");
        command.arg("30");
        let started = Instant::now();
        let error = run_with_timeout(
            None,
            command,
            "Checking the host source",
            Duration::from_millis(150),
        )
        .unwrap_err();
        assert!(error.contains("timed out"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
