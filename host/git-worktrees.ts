import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { cleanGitEnv } from "./git-env";

const exec = promisify(execFile);
const options = (cwd: string) => ({
  cwd,
  timeout: 10_000,
  maxBuffer: 1024 * 1024,
  env: cleanGitEnv(),
});

function available(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export type HostWorktree = {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  missing: boolean;
};
export type HostWorktrees = { worktrees: HostWorktree[]; defaultRoot: string };

function parse(text: string): HostWorktree[] {
  const trees: HostWorktree[] = [];
  let tree: HostWorktree | undefined;
  for (const field of text.split("\0")) {
    if (field.startsWith("worktree ")) {
      tree = {
        path: field.slice(9),
        branch: null,
        head: "",
        isMain: trees.length === 0,
        missing: false,
      };
      trees.push(tree);
    } else if (tree && field.startsWith("HEAD ")) {
      tree.head = field.slice(5);
    } else if (tree && field.startsWith("branch refs/heads/")) {
      tree.branch = field.slice("branch refs/heads/".length);
    }
  }
  return trees;
}

function registeredSync(cwd: string): HostWorktree[] {
  const output = execFileSync(
    "git",
    ["worktree", "list", "--porcelain", "-z"],
    {
      ...options(cwd),
      encoding: "utf8",
    },
  );
  return parse(output).map((tree) => ({
    ...tree,
    path: available(tree.path) ? realpathSync.native(tree.path) : tree.path,
  }));
}

export function resolveHostWorktree(
  projectCwd: string,
  requested: unknown,
): string {
  if (requested == null || requested === "" || requested === projectCwd)
    return projectCwd;
  if (
    typeof requested !== "string" ||
    requested.includes("\0") ||
    requested.length > 4096
  )
    throw new Error("Invalid working copy");
  const actual = available(requested) ? realpathSync.native(requested) : requested;
  if (actual === projectCwd) return projectCwd;
  const target = registeredSync(projectCwd).find(
    (tree) => tree.path === actual,
  );
  if (!target || !available(target.path))
    throw new Error("Choose an available worktree of this project");
  return realpathSync.native(target.path);
}

export async function resolveHostWorktreeAsync(
  projectCwd: string,
  requested: unknown,
): Promise<string> {
  if (requested == null || requested === "" || requested === projectCwd)
    return projectCwd;
  if (
    typeof requested !== "string" ||
    requested.includes("\0") ||
    requested.length > 4096
  )
    throw new Error("Invalid working copy");
  const actual = available(requested) ? realpathSync.native(requested) : requested;
  if (actual === projectCwd) return projectCwd;
  const listed = await hostWorktrees(projectCwd);
  if (!listed.worktrees.some((tree) => tree.path === actual && !tree.missing))
    throw new Error("Choose an available worktree of this project");
  return actual;
}

const NOT_A_GIT_REPO_ERROR =
  'Not a git repository — pass workspace: "shared" to run without a worktree';

function isNotGitRepoError(error: unknown): boolean {
  const parts = [
    error instanceof Error ? error.message : String(error),
    typeof (error as { stderr?: unknown } | null)?.stderr === "string"
      ? (error as { stderr: string }).stderr
      : "",
  ];
  return /not a git repository/i.test(parts.join("\n"));
}

/** Validates and resolves a worktree base ref/revspec (branch, tag, commit,
 *  or revspec such as `HEAD~1` or `origin/main~2`) to a commit SHA. */
export async function resolveBaseRef(
  sourceCwd: string,
  base: string,
  refs: readonly string[] = [],
): Promise<string> {
  if (
    typeof base !== "string" ||
    !base.trim() ||
    base.length > 255 ||
    base.startsWith("-") ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(base)
  ) {
    throw new Error("Invalid worktree base");
  }
  const source =
    base === "HEAD"
      ? "HEAD"
      : (refs.find(
          (ref) =>
            ref === `refs/heads/${base}` || ref === `refs/remotes/${base}`,
        ) ?? base);
  const target = source.endsWith("^{commit}") ? source : `${source}^{commit}`;
  try {
    const { stdout } = await exec(
      "git",
      ["rev-parse", "--verify", "--end-of-options", target],
      options(sourceCwd),
    );
    const commit = stdout.trim();
    if (!commit) throw new Error("Choose an available base branch");
    return commit;
  } catch (error) {
    if (isNotGitRepoError(error)) throw new Error(NOT_A_GIT_REPO_ERROR);
    throw new Error("Choose an available base branch");
  }
}

export async function hostWorktrees(cwd: string): Promise<HostWorktrees> {
  let stdout: string;
  try {
    ({ stdout } = await exec(
      "git",
      ["worktree", "list", "--porcelain", "-z"],
      options(cwd),
    ));
  } catch (error) {
    if (isNotGitRepoError(error)) throw new Error(NOT_A_GIT_REPO_ERROR);
    throw error;
  }
  const worktrees = parse(stdout).map((tree) => ({
    ...tree,
    path: available(tree.path) ? realpathSync.native(tree.path) : tree.path,
    missing: !available(tree.path),
  }));
  const main = worktrees[0];
  if (!main) throw new Error("No working copies found");
  return {
    worktrees,
    defaultRoot: join(dirname(main.path), `${basename(main.path)}-worktrees`),
  };
}

export async function createHostWorktree(
  cwd: string,
  branch: unknown,
  base: unknown,
  existing: unknown,
  sourceCwd = cwd,
): Promise<HostWorktree> {
  if (
    typeof branch !== "string" ||
    !branch ||
    branch.length > 120 ||
    branch.startsWith("-") ||
    branch.startsWith("@")
  )
    throw new Error("Enter a valid branch name");
  await exec("git", ["check-ref-format", "--branch", branch], options(cwd));
  if (
    typeof base !== "string" ||
    base.length > 255 ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(base) ||
    typeof existing !== "boolean" ||
    (!existing && (!base.trim() || base.startsWith("-")))
  )
    throw new Error("Invalid worktree base");
  const listed = await hostWorktrees(cwd);
  if (listed.worktrees.some((tree) => tree.branch === branch))
    throw new Error(
      "This branch already has a working copy. Select it from the picker.",
    );
  const slug = `wt-${branch.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const path = join(listed.defaultRoot, slug);
  if (existsSync(path))
    throw new Error(`${path} already exists. Choose another branch name.`);
  const refs = (
    await exec(
      "git",
      ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"],
      options(cwd),
    )
  ).stdout
    .split("\n")
    .filter(Boolean);
  let commit: string;
  if (existing) {
    const source = `refs/heads/${branch}`;
    if (!refs.includes(source))
      throw new Error("Choose an available base branch");
    try {
      commit = (
        await exec(
          "git",
          ["rev-parse", "--verify", "--end-of-options", `${source}^{commit}`],
          options(sourceCwd),
        )
      ).stdout.trim();
    } catch (error) {
      if (isNotGitRepoError(error)) throw new Error(NOT_A_GIT_REPO_ERROR);
      throw new Error("Choose an available base branch");
    }
  } else {
    commit = await resolveBaseRef(sourceCwd, base, refs);
  }
  await mkdir(listed.defaultRoot, { recursive: true });
  if (existing)
    await exec("git", ["worktree", "add", "--", path, branch], options(cwd));
  else
    await exec(
      "git",
      ["worktree", "add", "--no-track", "-b", branch, "--", path, commit],
      options(cwd),
    );
  const created = (await hostWorktrees(cwd)).worktrees.find(
    (tree) => tree.path === path,
  );
  if (!created)
    throw new Error(
      "Worktree created, but could not be found. Refresh the picker.",
    );
  return created;
}

/** Rename only the temporary branch created for this specific worktree. */
export async function renameHostWorktreeBranch(
  cwd: string,
  path: string,
  expectedBranch: string,
  branch: string,
  stillOwned: () => boolean = () => true,
): Promise<HostWorktree> {
  if (!/^mc\/[a-z0-9]{8}$/.test(expectedBranch))
    throw new Error("This is not an automatically created worktree branch");
  if (
    !branch ||
    branch.length > 120 ||
    branch.startsWith("-") ||
    branch.startsWith("@")
  )
    throw new Error("Enter a valid branch name");
  await exec("git", ["check-ref-format", "--branch", branch], options(cwd));
  const tree = (await hostWorktrees(cwd)).worktrees.find(
    (entry) => entry.path === path && !entry.missing,
  );
  if (!tree || tree.isMain || tree.branch !== expectedBranch)
    throw new Error("The worktree branch has changed");
  if (branch === expectedBranch) return tree;
  if (!stillOwned()) throw new Error("The session no longer owns this branch");
  await exec(
    "git",
    ["branch", "-m", expectedBranch, branch],
    options(tree.path),
  );
  const renamed = (await hostWorktrees(cwd)).worktrees.find(
    (entry) => entry.path === path,
  );
  if (!renamed)
    throw new Error("Branch renamed, but its worktree could not be found");
  return renamed;
}
