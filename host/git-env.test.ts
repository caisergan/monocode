import { describe, expect, it } from "vitest";
import { cleanGitEnv, GIT_REPO_ENV_VARS } from "./git-env";

describe("cleanGitEnv", () => {
  it("strips hook-exported Git repo env vars while keeping explicit overrides", () => {
    const poisoned: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      GIT_DIR: "/host/.git/worktrees/feat",
      GIT_WORK_TREE: "/host/.worktrees/feat",
      GIT_COMMON_DIR: "/host/.git",
      GIT_INDEX_FILE: "/host/.git/worktrees/feat/index",
      GIT_QUARANTINE_PATH: "/tmp/q",
      GIT_CONFIG_PARAMETERS: "'core.bare=true'",
    };

    const env = cleanGitEnv({ LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" }, poisoned);

    expect(env.PATH).toBe("/usr/bin");
    expect(env.LC_ALL).toBe("C");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    for (const key of GIT_REPO_ENV_VARS) {
      expect(env[key]).toBeUndefined();
    }
  });
});
