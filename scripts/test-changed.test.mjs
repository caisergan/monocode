import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildChildEnv,
  buildTestStepEnv,
  collapseRustFilters,
  deriveRustModuleFilter,
  detectNonNpmArtifacts,
  parseArgs,
  planChecks,
  resolveDefaultBase,
  resolveSharedCargoTargetDir,
  stepUsesNodeModules,
} from "./test-changed.mjs";

function fakeFs(entries = {}) {
  const normalized = new Map(
    Object.entries(entries).map(([key, value]) => [key.replaceAll("\\", "/"), value]),
  );
  return {
    exists(p) {
      const k = p.replaceAll("\\", "/");
      if (normalized.has(k)) return true;
      for (const existing of normalized.keys()) {
        if (existing.startsWith(`${k}/`)) return true;
      }
      return false;
    },
    readText(p) {
      const value = normalized.get(p.replaceAll("\\", "/"));
      if (typeof value !== "string") throw new Error(`ENOENT: ${p}`);
      return value;
    },
    readdir(p) {
      const prefix = `${p.replaceAll("\\", "/")}/`;
      const names = new Set();
      for (const existing of normalized.keys()) {
        if (existing.startsWith(prefix)) {
          names.add(existing.slice(prefix.length).split("/")[0]);
        }
      }
      return [...names];
    },
  };
}

test("parseArgs reads CLI flags and pre-push env vars", () => {
  const fromEnv = parseArgs([], {
    TEST_CHANGED_BASE: "abc123",
    TEST_CHANGED_HEAD: "def456",
    TEST_CHANGED_COMMITTED_ONLY: "1",
    TEST_CHANGED_FILES_SET: "1",
    TEST_CHANGED_FILES: "docs/a.md\nsrc/app/App.tsx\n",
  });
  assert.equal(fromEnv.base, "abc123");
  assert.equal(fromEnv.head, "def456");
  assert.equal(fromEnv.committedOnly, true);
  assert.deepEqual(fromEnv.files, ["docs/a.md", "src/app/App.tsx"]);

  const emptyEnv = parseArgs([], {
    TEST_CHANGED_FILES_SET: "1",
    TEST_CHANGED_FILES: "",
  });
  assert.deepEqual(emptyEnv.files, []);

  const fromCli = parseArgs(["--dry-run", "--fast", "--no-typecheck", "--base", "origin/dev", "src/a.ts"], {});
  assert.equal(fromCli.dryRun, true);
  assert.equal(fromCli.fast, true);
  assert.equal(fromCli.typecheck, false);
  assert.equal(fromCli.base, "origin/dev");
  assert.deepEqual(fromCli.files, ["src/a.ts"]);
});

test("deriveRustModuleFilter scopes accurately with sibling tests.rs and inline tests", () => {
  const fsOps = fakeFs({
    "/repo/crates/monocode-core/src/mono/bridge.rs": "pub fn bridge() {}",
    "/repo/crates/monocode-core/src/mono/tests.rs": "#[test] fn works() {}",
    "/repo/crates/monocode-core/src/provider/acp.rs": "#[test] fn parses() {}",
    "/repo/crates/monocode-core/src/provider/kind.rs": "pub enum Kind {}",
    "/repo/crates/monocode-gpui/src/conversation/follow_up.rs": "#[gpui::test] fn steers() {}",
    "/repo/src-tauri/src/checkpoint/turn.rs": "pub fn turn() {}",
    "/repo/src-tauri/src/checkpoint/turn/tests.rs": "#[test] fn ok() {}",
  });

  assert.equal(deriveRustModuleFilter("/repo/crates/monocode-core/src", "lib.rs", fsOps), null);
  assert.equal(deriveRustModuleFilter("/repo/crates/monocode-core/src", "mono/bridge.rs", fsOps), "mono::");
  assert.equal(deriveRustModuleFilter("/repo/crates/monocode-core/src", "mono/tests.rs", fsOps), "mono::");
  assert.equal(deriveRustModuleFilter("/repo/crates/monocode-core/src", "provider/acp.rs", fsOps), "provider::acp::");
  assert.equal(deriveRustModuleFilter("/repo/crates/monocode-core/src", "provider/kind.rs", fsOps), "provider::");
  assert.equal(
    deriveRustModuleFilter("/repo/crates/monocode-gpui/src", "conversation/follow_up.rs", fsOps),
    "conversation::follow_up::",
  );
  assert.equal(
    deriveRustModuleFilter("/repo/src-tauri/src", "checkpoint/turn.rs", fsOps),
    "checkpoint::turn::",
  );
  assert.equal(deriveRustModuleFilter("/repo/src-tauri/src", "worktrees.rs", fsOps), "worktrees::");
});

test("collapseRustFilters merges nested prefixes and respects full-crate null", () => {
  assert.deepEqual(collapseRustFilters(["mono::bridge::", "mono::", "provider::acp::"]), [
    "mono::",
    "provider::acp::",
  ]);
  assert.deepEqual(collapseRustFilters(["mono::", null]), []);
});

test("planChecks runs zero tests for docs and metadata only changes", () => {
  const plan = planChecks({
    files: ["README.md", "docs/native/README.md", "AGENTS.md", ".gitignore"],
    root: "/repo",
    fsOps: fakeFs(),
    targetDirResolver: () => undefined,
  });
  assert.deepEqual(plan.steps, []);
});

test("planChecks narrows native GPUI Rust changes without running npm vitest or Tauri", () => {
  const fsOps = fakeFs({
    "/repo/crates/monocode-core/src/provider/acp.rs": "#[test] fn ok() {}",
    "/repo/crates/monocode-gpui/src/conversation/follow_up.rs": "#[gpui::test] fn ok() {}",
  });
  const plan = planChecks({
    files: [
      "crates/monocode-core/src/provider/acp.rs",
      "crates/monocode-gpui/src/conversation/follow_up.rs",
    ],
    root: "/repo",
    fsOps,
    targetDirResolver: (subdir) => join("/shared", subdir, "target"),
  });

  assert.equal(plan.steps.length, 2);
  assert.deepEqual(plan.steps[0].args, [
    "test",
    "--manifest-path",
    "crates/monocode-gpui/Cargo.toml",
    "--locked",
    "-p",
    "monocode-core",
    "--profile",
    "native-dev",
    "--",
    "provider::acp::",
  ]);
  assert.deepEqual(plan.steps[0].env, {
    CARGO_TARGET_DIR: "/shared/crates/monocode-gpui/target",
  });
  assert.deepEqual(plan.steps[1].args, [
    "test",
    "--manifest-path",
    "crates/monocode-gpui/Cargo.toml",
    "--locked",
    "-p",
    "monocode-gpui",
    "--bin",
    "monocode-gpui",
    "--profile",
    "native-dev",
    "--",
    "--test-threads=1",
    "conversation::follow_up::",
  ]);
});

test("planChecks scopes web src changes via vitest related + tsc, and supports --fast", () => {
  const fsOps = fakeFs({
    "/repo/src/shared/lib/numbers.ts": "export const x = 1;",
    "/repo/src/shared/lib/numbers.test.ts": "test();",
  });

  const normal = planChecks({
    files: ["src/shared/lib/numbers.ts"],
    root: "/repo",
    fsOps,
    targetDirResolver: () => undefined,
  });
  assert.equal(normal.steps.length, 2);
  assert.deepEqual(normal.steps[0].args, [
    "vitest",
    "related",
    "--run",
    "--passWithNoTests",
    "src/shared/lib/numbers.ts",
  ]);
  assert.deepEqual(normal.steps[1].args, ["tsc", "--noEmit"]);

  const fast = planChecks({
    files: ["src/shared/lib/numbers.ts"],
    root: "/repo",
    options: { fast: true, typecheck: false },
    fsOps,
    targetDirResolver: () => undefined,
  });
  assert.equal(fast.steps.length, 1);
  assert.deepEqual(fast.steps[0].args, ["vitest", "run", "src/shared/lib/numbers.test.ts"]);

  const withLocalBins = planChecks({
    files: ["src/shared/lib/numbers.ts"],
    root: "/repo",
    options: { fast: true, typecheck: true },
    fsOps: fakeFs({
      "/repo/src/shared/lib/numbers.ts": "export const x = 1;",
      "/repo/src/shared/lib/numbers.test.ts": "test();",
      "/repo/node_modules/vitest/vitest.mjs": "",
      "/repo/node_modules/typescript/bin/tsc": "",
    }),
    targetDirResolver: () => undefined,
  });
  assert.deepEqual(withLocalBins.steps[0].command, process.execPath);
  assert.deepEqual(withLocalBins.steps[0].args, [
    "node_modules/vitest/vitest.mjs",
    "run",
    "src/shared/lib/numbers.test.ts",
  ]);
  assert.deepEqual(withLocalBins.steps[1].command, process.execPath);
  assert.deepEqual(withLocalBins.steps[1].args, [
    "node_modules/typescript/bin/tsc",
    "--noEmit",
  ]);
});

test("planChecks routes host, script, and dependency_guard changes accurately", () => {
  const fsOps = fakeFs({
    "/repo/host/git-worktrees.ts": "",
    "/repo/scripts/dev-native.mjs": "",
    "/repo/scripts/dev-native.test.mjs": "",
    "/repo/scripts/native-dependencies.test.mjs": "",
  });
  const plan = planChecks({
    files: [
      "host/git-worktrees.ts",
      "scripts/dev-native.mjs",
      "crates/monocode-gpui/dependency_guard.rs",
    ],
    root: "/repo",
    fsOps,
    targetDirResolver: () => undefined,
  });

  assert.deepEqual(
    plan.steps.map((step) => [step.command, step.args]),
    [
      ["npx", ["tsc", "--noEmit", "-p", "host/tsconfig.json"]],
      [process.execPath, ["host/build.mjs"]],
      [
        "npx",
        [
          "vitest",
          "related",
          "--run",
          "--config",
          "host/vitest.config.ts",
          "--passWithNoTests",
          "host/git-worktrees.ts",
        ],
      ],
      [
        process.execPath,
        ["--test", "scripts/dev-native.test.mjs", "scripts/native-dependencies.test.mjs"],
      ],
    ],
  );
});

test("resolveSharedCargoTargetDir points linked worktrees to main checkout unless global target-dir is set", () => {
  const gitExec = (_root, args) => {
    if (args[1] === "--git-dir") return "/repos/monocode/.git/worktrees/feat-x";
    if (args[1] === "--git-common-dir") return "/repos/monocode/.git";
    return "";
  };
  assert.equal(
    resolveSharedCargoTargetDir("/repos/monocode/.worktrees/feat-x", "crates/monocode-gpui", {
      env: {},
      gitExec,
      globalTargetDirConfigured: false,
    }),
    "/repos/monocode/crates/monocode-gpui/target",
  );
  assert.equal(
    resolveSharedCargoTargetDir("/repos/monocode/.worktrees/feat-x", "", {
      env: {},
      gitExec,
      globalTargetDirConfigured: true,
    }),
    undefined,
  );
  assert.equal(
    resolveSharedCargoTargetDir("/repos/monocode/.worktrees/feat-x", "", {
      env: { CARGO_TARGET_DIR: "/custom/target" },
      gitExec,
      globalTargetDirConfigured: false,
    }),
    undefined,
  );
});

test("resolveDefaultBase picks the closest remote branch merge-base when no upstream is set", () => {
  const gitExec = (_root, args) => {
    if (args[0] === "rev-parse" && args[3] === "@{u}") return "";
    if (args[0] === "rev-parse" && args[3] === "origin/dev") return "sha-dev";
    if (args[0] === "rev-parse" && args[3] === "origin/main") return "sha-main";
    if (args[0] === "rev-parse" && args[3] === "origin/HEAD") return "sha-main";
    if (args[0] === "merge-base" && args[2] === "origin/dev") return "mb-dev";
    if (args[0] === "merge-base" && args[2] === "origin/main") return "mb-main";
    if (args[0] === "merge-base" && args[2] === "origin/HEAD") return "mb-main";
    if (args[0] === "rev-list" && args[2] === "mb-dev..HEAD") return "1";
    if (args[0] === "rev-list" && args[2] === "mb-main..HEAD") return "351";
    return "";
  };
  assert.equal(resolveDefaultBase("/repo", "HEAD", gitExec), "mb-dev");
});

test("buildChildEnv strips Git hook repo-local env vars while preserving step overrides", () => {
  const env = buildChildEnv(
    {
      PATH: "/usr/bin",
      GIT_DIR: "/repo/.git/worktrees/wt-1",
      GIT_WORK_TREE: "/repo/.worktrees/wt-1",
      GIT_COMMON_DIR: "/repo/.git",
      GIT_INDEX_FILE: "/repo/.git/worktrees/wt-1/index",
      GIT_PREFIX: "",
      GIT_QUARANTINE_PATH: "/tmp/quarantine",
      GIT_CONFIG_PARAMETERS: "'core.bare=true'",
      KEEP_ME: "1",
    },
    { CARGO_TARGET_DIR: "/repo/crates/monocode-gpui/target" },
  );

  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.KEEP_ME, "1");
  assert.equal(env.CARGO_TARGET_DIR, "/repo/crates/monocode-gpui/target");
  assert.equal("GIT_DIR" in env, false);
  assert.equal("GIT_WORK_TREE" in env, false);
  assert.equal("GIT_COMMON_DIR" in env, false);
  assert.equal("GIT_INDEX_FILE" in env, false);
  assert.equal("GIT_PREFIX" in env, false);
  assert.equal("GIT_QUARANTINE_PATH" in env, false);
  assert.equal("GIT_CONFIG_PARAMETERS" in env, false);

  const unixTestEnv = buildTestStepEnv(
    { GIT_DIR: "/repo/.git" },
    { CARGO_TARGET_DIR: "/target" },
    "darwin",
  );
  assert.equal("GIT_DIR" in unixTestEnv, false);
  assert.equal(unixTestEnv.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(unixTestEnv.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(unixTestEnv.CARGO_TARGET_DIR, "/target");

  const winTestEnv = buildTestStepEnv({}, undefined, "win32");
  assert.equal(winTestEnv.GIT_CONFIG_GLOBAL, "NUL");
});

test("detectNonNpmArtifacts flags pnpm/yarn/bun install artifacts and stepUsesNodeModules scopes it", () => {
  const cleanFs = fakeFs({
    "/repo/package-lock.json": "{}",
    "/repo/node_modules/vitest/vitest.mjs": "",
  });
  assert.deepEqual(detectNonNpmArtifacts("/repo", cleanFs), []);

  const poisonedFs = fakeFs({
    "/repo/pnpm-lock.yaml": "lockfileVersion: '9.0'",
    "/repo/node_modules/.pnpm/lock.yaml": "",
  });
  assert.deepEqual(detectNonNpmArtifacts("/repo", poisonedFs), [
    "node_modules/.pnpm",
    "pnpm-lock.yaml",
  ]);

  assert.equal(
    stepUsesNodeModules({ command: process.execPath, args: ["node_modules/vitest/vitest.mjs"] }),
    true,
  );
  assert.equal(stepUsesNodeModules({ command: process.execPath, args: ["host/build.mjs"] }), true);
  assert.equal(stepUsesNodeModules({ command: "npx", args: ["tsc", "--noEmit"] }), true);
  assert.equal(stepUsesNodeModules({ command: "cargo", args: ["test"] }), false);
  assert.equal(
    stepUsesNodeModules({ command: process.execPath, args: ["--test", "scripts/enforce-npm.test.mjs"] }),
    false,
  );
});
