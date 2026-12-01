import { GIT_REPO_ENV_VARS } from "./git-env";

// Git hooks (e.g. pre-push in linked worktrees) export GIT_DIR / GIT_WORK_TREE,
// and user ~/.gitconfig can configure core.hooksPath or commit.gpgsign that
// mutate TempDir test repos (e.g. pre-commit hooks creating untracked files).
for (const key of GIT_REPO_ENV_VARS) {
  delete process.env[key];
}
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
