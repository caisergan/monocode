//! Git and Node.js for building MonoCode Host on this computer. Windows ships
//! neither, so when one is missing there the app downloads a pinned portable
//! copy into its data folder, checks it against its checksum and keeps it for
//! later updates. On macOS and Linux the installed tools are used.
use super::ssh::Job;
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::Ordering;
use std::time::Duration;

/// The Node.js the host package itself carries (`host/package.mjs`).
const NODE_VERSION: &str = "24.21.0";
const MINGIT_VERSION: &str = "2.56.1";
/// The host's build tools (Vite, TypeScript) need a current Node.js.
const MIN_NODE_MAJOR: u32 = 22;

pub(crate) struct Toolchain {
    git: PathBuf,
    /// The program that runs npm, and the npm CLI script when it is `node`.
    npm: (PathBuf, Option<PathBuf>),
    /// Portable tool folders, put first on PATH so npm scripts use them too.
    path: Vec<PathBuf>,
}

impl Toolchain {
    pub(crate) fn git(&self) -> Command {
        self.command(&self.git)
    }

    pub(crate) fn npm(&self) -> Command {
        let mut command = self.command(&self.npm.0);
        if let Some(cli) = &self.npm.1 {
            command.arg(cli);
        }
        command
    }

    fn command(&self, program: &Path) -> Command {
        let mut command = Command::new(program);
        if !self.path.is_empty() {
            let rest = crate::scm::shell::gui_search_path();
            let path = std::env::join_paths(
                self.path
                    .iter()
                    .cloned()
                    .chain(std::env::split_paths(&OsString::from(rest))),
            )
            .unwrap_or_default();
            command.env("PATH", path);
        }
        command
    }
}

/// The installed Git and Node.js, or portable copies on Windows.
pub(crate) fn toolchain(data_dir: &Path, job: &Job) -> Result<Toolchain, String> {
    toolchain_with(data_dir, job, crate::scm::shell::resolve_gui_binary)
}

/// [`toolchain`] with `installed` finding the installed programs.
pub(crate) fn toolchain_with(
    data_dir: &Path,
    job: &Job,
    installed: impl Fn(&str) -> Option<PathBuf>,
) -> Result<Toolchain, String> {
    let tools = data_dir.join("host-tools");
    let mut path = Vec::new();
    let git = match installed("git") {
        Some(git) => git,
        None if cfg!(windows) => {
            let dir = portable(&tools, job, &mingit())?.join("cmd");
            path.push(dir.clone());
            dir.join("git.exe")
        }
        None => {
            return Err(
                "Updating the host builds it on this computer, which needs Git. Install Git and try again."
                    .into(),
            )
        }
    };
    let installed_npm = installed("node")
        .filter(|node| node_major(node).is_some_and(|major| major >= MIN_NODE_MAJOR))
        .and(installed("npm"));
    let npm = match installed_npm {
        Some(npm) => (npm, None),
        None if cfg!(windows) => {
            let dir = portable(&tools, job, &node())?;
            path.insert(0, dir.clone());
            (
                dir.join("node.exe"),
                Some(dir.join("node_modules").join("npm").join("bin").join("npm-cli.js")),
            )
        }
        None => {
            return Err(format!(
                "Updating the host builds it on this computer, which needs Node.js {MIN_NODE_MAJOR} or later with npm. Install it and try again."
            ))
        }
    };
    Ok(Toolchain { git, npm, path })
}

/// The major version `node --version` reports.
fn node_major(node: &Path) -> Option<u32> {
    let mut command = Command::new(node);
    command.arg("--version");
    let output = super::host_source::run(None, command, "Checking Node.js").ok()?;
    parse_node_major(&output)
}

fn parse_node_major(version: &str) -> Option<u32> {
    version
        .trim()
        .strip_prefix('v')?
        .split('.')
        .next()?
        .parse()
        .ok()
}

struct Portable {
    label: &'static str,
    /// Folder under `host-tools`, versioned so an upgrade unpacks beside it.
    folder: String,
    url: String,
    sha256: &'static str,
    /// The folder the archive wraps its files in, if any.
    inner: Option<String>,
    /// A file that only a complete unpack has.
    check: &'static str,
}

fn arm64() -> bool {
    std::env::consts::ARCH == "aarch64"
}

fn node() -> Portable {
    let (arch, sha256) = if arm64() {
        (
            "arm64",
            "8779b1bde1d39f8d420e3b57aa657b39891af434d3de44a919044cec06785921",
        )
    } else {
        (
            "x64",
            "158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541",
        )
    };
    let stem = format!("node-v{NODE_VERSION}-win-{arch}");
    Portable {
        label: "Node.js",
        folder: stem.clone(),
        url: format!("https://nodejs.org/dist/v{NODE_VERSION}/{stem}.zip"),
        sha256,
        inner: Some(stem),
        check: "node.exe",
    }
}

fn mingit() -> Portable {
    let (arch, sha256) = if arm64() {
        (
            "arm64",
            "96571e442e90523a90e5fd8661b4c4e43bc192910f3c6db938816e6955b4cc8c",
        )
    } else {
        (
            "64-bit",
            "4a92850b6e917da4fd010669b614b55dccf5b0ec333a534cc4be4700dfefdafd",
        )
    };
    Portable {
        label: "Git",
        folder: format!("mingit-{MINGIT_VERSION}-{arch}"),
        url: format!(
            "https://github.com/git-for-windows/git/releases/download/v{MINGIT_VERSION}.windows.1/MinGit-{MINGIT_VERSION}-{arch}.zip"
        ),
        sha256,
        inner: None,
        check: "cmd/git.exe",
    }
}

/// Unpacks `tool` under `tools` the first time, and returns its folder.
fn portable(tools: &Path, job: &Job, tool: &Portable) -> Result<PathBuf, String> {
    let dir = tools.join(&tool.folder);
    if dir.join(tool.check).is_file() {
        return Ok(dir);
    }
    job.message(&format!(
        "Downloading {} for the host build (first update only)…",
        tool.label
    ));
    let bytes =
        download(&tool.url, job).map_err(|e| format!("Could not download {}: {e}", tool.label))?;
    if format!("{:x}", Sha256::digest(&bytes)) != tool.sha256 {
        return Err(format!(
            "The {} download did not match its checksum.",
            tool.label
        ));
    }
    let staging = tools.join(format!(".{}-{}", tool.folder, std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = (|| {
        let archive = staging.join("download.zip");
        std::fs::write(&archive, bytes).map_err(|e| e.to_string())?;
        // Windows 10 and later include bsdtar, which reads zip files.
        let tar = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("System32").join("tar.exe"))
            .filter(|tar| tar.is_file())
            .unwrap_or_else(|| "tar".into());
        let mut unpack = Command::new(tar);
        unpack.arg("-xf").arg(&archive).arg("-C").arg(&staging);
        super::host_source::run(Some(job), unpack, &format!("Unpacking {}", tool.label))?;
        std::fs::remove_file(&archive).map_err(|e| e.to_string())?;
        let unpacked = tool
            .inner
            .as_ref()
            .map_or_else(|| staging.clone(), |inner| staging.join(inner));
        if !unpacked.join(tool.check).is_file() {
            return Err(format!("The {} download is incomplete.", tool.label));
        }
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::rename(&unpacked, &dir).map_err(|e| e.to_string())
    })();
    let _ = std::fs::remove_dir_all(&staging);
    result.map(|()| dir)
}

fn download(url: &str, job: &Job) -> Result<Vec<u8>, String> {
    let response = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(60))
        .build()
        .get(url)
        .call()
        .map_err(|e| e.to_string())?;
    let mut reader = response.into_reader().take(256 * 1024 * 1024);
    let mut bytes = Vec::new();
    let mut buffer = vec![0; 1 << 16];
    loop {
        if job.cancelled.load(Ordering::Relaxed) {
            return Err("Connection cancelled".into());
        }
        let count = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            return Ok(bytes);
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_node_major_version() {
        assert_eq!(parse_node_major("v24.21.0\n"), Some(24));
        assert_eq!(parse_node_major("v9.11.2"), Some(9));
        assert_eq!(parse_node_major("24.1.0"), None);
    }

    #[test]
    fn portable_tools_are_pinned_release_archives() {
        for tool in [node(), mingit()] {
            assert!(tool.url.starts_with("https://"));
            assert_eq!(tool.sha256.len(), 64);
            assert!(tool.url.ends_with(".zip"));
        }
        let node = node();
        assert_eq!(node.inner.as_deref(), Some(node.folder.as_str()));
        assert!(node.url.contains(&format!("v{NODE_VERSION}")));
        assert!(mingit()
            .url
            .contains(&format!("v{MINGIT_VERSION}.windows.1")));
    }

    /// Downloads and unpacks the portable tools, as a Windows desktop does on
    /// its first host update. MONOCODE_E2E_TOOLS=<scratch dir> to run.
    #[cfg(windows)]
    #[test]
    #[ignore = "downloads about 80 MB"]
    fn unpacks_portable_git_and_node() {
        let tools = PathBuf::from(std::env::var("MONOCODE_E2E_TOOLS").expect("MONOCODE_E2E_TOOLS"));
        let job = Job::new();
        for tool in [mingit(), node()] {
            let dir = portable(&tools, &job, &tool).unwrap();
            assert!(dir.join(tool.check).is_file());
            // A second call reuses the unpacked copy.
            assert_eq!(portable(&tools, &job, &tool).unwrap(), dir);
        }
    }
}
