//! Git worktrees on a remote project's machine, for the app actions a remote
//! session's agent calls (`worktrees.*`, and `agents.start`'s checkout).
//! Paths are the host's own, as the agent on that machine sees them.
use super::{default_connections, parse_remote_path};
use crate::store::RemoteProject;
use serde_json::{json, Value};

/// A path as the host names it: the host part of a desktop `remote://` path,
/// or the path itself.
pub fn host_path(path: &str) -> String {
    parse_remote_path(path)
        .map(|remote| remote.host_path)
        .unwrap_or_else(|| path.to_owned())
}

/// Whether two host paths name the same directory, however the agent wrote
/// it: either slash, a trailing slash, and on Windows any letter case.
pub fn same_host_path(a: &str, b: &str) -> bool {
    let normal = |path: &str| path.replace('\\', "/").trim_end_matches('/').to_owned();
    let (a, b) = (normal(a), normal(b));
    let windows = a.as_bytes().get(1) == Some(&b':');
    if windows {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

fn request(project: &RemoteProject, method: &str, params: Value) -> Result<Value, String> {
    let connections = default_connections()?;
    let machine = connections.machine_for_environment(&project.environment_id)?;
    connections.request(&machine.id, method, params)
}

/// `{worktrees:[{path,branch,…}], defaultRoot}` of the project's repository.
pub fn list(project: &RemoteProject) -> Result<Value, String> {
    request(
        project,
        "git.worktrees",
        json!({"projectId": project.project_id}),
    )
}

/// A new worktree beside the repository, from `base` as `source` (a host
/// checkout of the project) sees it. It does not wait for running sessions,
/// so a lead can make its agents' worktrees mid-turn.
pub fn create(
    project: &RemoteProject,
    source: Option<&str>,
    branch: &str,
    base: Option<&str>,
    existing: bool,
) -> Result<Value, String> {
    let mut params = json!({
        "projectId": project.project_id,
        "branch": branch,
        "base": base.unwrap_or("HEAD"),
        "existing": existing,
        "concurrent": true,
    });
    if let Some(source) = source {
        params["cwd"] = json!(source);
    }
    request(project, "git.worktreeCreate", params)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_paths_compare_as_the_host_names_them() {
        assert_eq!(
            host_path("remote://env/C:/Users/EGE/repo"),
            "C:/Users/EGE/repo"
        );
        assert_eq!(host_path("C:\\Users\\EGE\\repo"), "C:\\Users\\EGE\\repo");
        assert!(same_host_path(
            "C:\\Users\\EGE\\repo-wt\\",
            "c:/users/ege/repo-wt"
        ));
        assert!(same_host_path("/home/a/repo/", "/home/a/repo"));
        assert!(!same_host_path("/home/a/Repo", "/home/a/repo"));
    }
}
