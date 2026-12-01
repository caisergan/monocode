#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
const GPUI_MANIFEST = "crates/monocode-gpui/Cargo.toml";
const RUST_TEST_ATTR_RE = /#\[(?:[\w:]+::)?test(?:\s*\([^\]]*\))?\]/;

const SCRIPT_TEST_MAP = new Map([
  ["scripts/dev-native.mjs", "scripts/dev-native.test.mjs"],
  ["scripts/dev-native.test.mjs", "scripts/dev-native.test.mjs"],
  ["scripts/bundle-native-macos.sh", "scripts/bundle-native-macos.test.mjs"],
  ["scripts/bundle-native-macos.test.mjs", "scripts/bundle-native-macos.test.mjs"],
  ["scripts/enforce-npm.mjs", "scripts/enforce-npm.test.mjs"],
  ["scripts/enforce-npm.test.mjs", "scripts/enforce-npm.test.mjs"],
  ["scripts/package-native.mjs", "scripts/package-native.test.mjs"],
  ["scripts/package-native.test.mjs", "scripts/package-native.test.mjs"],
  ["scripts/native-release.mjs", "scripts/native-release.test.mjs"],
  ["scripts/native-release.test.mjs", "scripts/native-release.test.mjs"],
  ["scripts/release-channel.cjs", "scripts/release-channel.test.cjs"],
  ["scripts/release-channel.test.cjs", "scripts/release-channel.test.cjs"],
  ["scripts/test-changed.mjs", "scripts/test-changed.test.mjs"],
  ["scripts/test-changed.test.mjs", "scripts/test-changed.test.mjs"],
  ["scripts/native-dependencies.test.mjs", "scripts/native-dependencies.test.mjs"],
]);

export const GIT_REPO_ENV_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_QUARANTINE_PATH",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
];

export const NON_NPM_ARTIFACTS = [
  "node_modules/.pnpm",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

export function buildChildEnv(baseEnv = process.env, stepEnv = undefined) {
  const env = { ...baseEnv };
  for (const key of GIT_REPO_ENV_VARS) {
    delete env[key];
  }
  return stepEnv ? { ...env, ...stepEnv } : env;
}

export function buildTestStepEnv(
  baseEnv = process.env,
  stepEnv = undefined,
  platform = process.platform,
) {
  return buildChildEnv(baseEnv, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    ...stepEnv,
  });
}

export function detectNonNpmArtifacts(root, fsOps = defaultFsOps()) {
  return NON_NPM_ARTIFACTS.filter((relPath) => fsOps.exists(join(root, relPath)));
}

export function stepUsesNodeModules(step) {
  if (step.command === "npx") return true;
  if (step.command === process.execPath) {
    const entry = step.args[0] || "";
    return entry.startsWith("node_modules/") || entry === "host/build.mjs";
  }
  return false;
}

function normalizePath(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

function uniqueSorted(items) {
  return [...new Set(items.filter(Boolean))].sort();
}

export function parseArgs(argv = [], env = process.env) {
  const options = {
    base: env.TEST_CHANGED_BASE || "",
    head: env.TEST_CHANGED_HEAD || "HEAD",
    committedOnly: env.TEST_CHANGED_COMMITTED_ONLY === "1",
    dryRun: false,
    fast: false,
    fullRust: false,
    typecheck: true,
    browser: false,
    files: null,
    help: false,
  };

  if (env.TEST_CHANGED_FILES_SET === "1") {
    options.files = (env.TEST_CHANGED_FILES || "")
      .split(/\r?\n/)
      .map(normalizePath)
      .filter(Boolean);
  }

  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--fast") {
      options.fast = true;
    } else if (arg === "--full-rust") {
      options.fullRust = true;
    } else if (arg === "--committed-only") {
      options.committedOnly = true;
    } else if (arg === "--no-typecheck") {
      options.typecheck = false;
    } else if (arg === "--browser") {
      options.browser = true;
    } else if (arg === "--base") {
      const value = argv[i + 1];
      if (!value) throw new Error("--base requires a git ref");
      options.base = value;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      options.base = arg.slice("--base=".length);
    } else if (arg === "--head") {
      const value = argv[i + 1];
      if (!value) throw new Error("--head requires a git ref");
      options.head = value;
      i += 1;
    } else if (arg.startsWith("--head=")) {
      options.head = arg.slice("--head=".length);
    } else if (arg === "--files") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--files requires a comma-separated list");
      options.files = value.split(",").map(normalizePath).filter(Boolean);
      i += 1;
    } else if (arg.startsWith("--files=")) {
      options.files = arg.slice("--files=".length).split(",").map(normalizePath).filter(Boolean);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 0) {
    options.files = positional.map(normalizePath).filter(Boolean);
  }

  return options;
}

function defaultFsOps() {
  return {
    exists: (p) => existsSync(p),
    readText: (p) => readFileSync(p, "utf8"),
    readdir: (p) => readdirSync(p),
  };
}

function fileHasRustTest(filePath, fsOps) {
  if (!fsOps.exists(filePath)) return false;
  try {
    return RUST_TEST_ATTR_RE.test(fsOps.readText(filePath));
  } catch {
    return false;
  }
}

/**
 * Derive a narrow `cargo test` module filter from a path relative to `<crate>/src/`.
 * Returns `null` when the change affects crate-wide entrypoints and should run the full crate.
 */
export function deriveRustModuleFilter(crateSrcDir, relFromSrc, fsOps = defaultFsOps()) {
  const normalized = normalizePath(relFromSrc);
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return null;

  const file = parts[parts.length - 1];
  const ext = extname(file);
  const stem = ext ? file.slice(0, -ext.length) : file;
  const dirParts = parts.slice(0, -1);

  if (ext !== ".rs") {
    return dirParts.length > 0 ? `${dirParts.join("::")}::` : null;
  }

  if (dirParts.length === 0) {
    if (stem === "lib" || stem === "main") return null;
    return `${stem}::`;
  }

  if (stem === "mod" || stem === "tests") {
    return `${dirParts.join("::")}::`;
  }

  if (stem.endsWith("_tests") || stem.endsWith("_test")) {
    return `${[...dirParts, stem].join("::")}::`;
  }

  const absDir = join(crateSrcDir, ...dirParts);
  if (fsOps.exists(join(absDir, "tests.rs"))) {
    return `${dirParts.join("::")}::`;
  }

  const absFile = join(crateSrcDir, ...parts);
  if (fileHasRustTest(absFile, fsOps) || fsOps.exists(join(absDir, stem, "tests.rs"))) {
    return `${[...dirParts, stem].join("::")}::`;
  }

  return `${dirParts.join("::")}::`;
}

export function collapseRustFilters(filters) {
  if (filters.includes(null)) return [];
  const sorted = uniqueSorted(filters);
  const collapsed = [];
  for (const filter of sorted) {
    if (!collapsed.some((prefix) => filter.startsWith(prefix))) {
      collapsed.push(filter);
    }
  }
  return collapsed;
}

export function hasGlobalCargoTargetDir(home = homedir(), fsOps = defaultFsOps()) {
  for (const name of ["config.toml", "config"]) {
    const configPath = join(home, ".cargo", name);
    if (!fsOps.exists(configPath)) continue;
    try {
      const content = fsOps.readText(configPath);
      if (/^\s*target-dir\s*=/m.test(content)) return true;
    } catch {
      // Ignore unreadable user cargo config.
    }
  }
  return false;
}

export function resolveSharedCargoTargetDir(
  root,
  workspaceSubdir,
  {
    env = process.env,
    gitExec = runGit,
    globalTargetDirConfigured = hasGlobalCargoTargetDir(),
  } = {},
) {
  if (env.CARGO_TARGET_DIR || globalTargetDirConfigured) return undefined;
  const gitDir = gitExec(root, ["rev-parse", "--git-dir"]);
  const commonDir = gitExec(root, ["rev-parse", "--git-common-dir"]);
  if (!gitDir || !commonDir) return undefined;
  const resolvedGitDir = resolve(root, gitDir);
  const resolvedCommonDir = resolve(root, commonDir);
  if (resolvedGitDir === resolvedCommonDir) return undefined;
  const mainCheckout = dirname(resolvedCommonDir);
  return workspaceSubdir ? join(mainCheckout, workspaceSubdir, "target") : join(mainCheckout, "target");
}

function findDirectSiblingTests(root, srcRelPath, fsOps) {
  const normalized = normalizePath(srcRelPath);
  if (/\.test\.[cm]?[jt]sx?$/.test(normalized)) {
    return fsOps.exists(join(root, normalized)) ? [normalized] : [];
  }
  const dir = posix.dirname(normalized);
  const ext = posix.extname(normalized);
  const stem = posix.basename(normalized, ext);
  const absDir = join(root, dir);
  if (!fsOps.exists(absDir)) return [];
  const matches = [];
  try {
    for (const entry of fsOps.readdir(absDir)) {
      if (
        entry === `${stem}.test.ts` ||
        entry === `${stem}.test.tsx` ||
        entry.startsWith(`${stem}.`) && /\.test\.tsx?$/.test(entry)
      ) {
        matches.push(posix.join(dir, entry));
      }
    }
  } catch {
    return [];
  }
  return matches;
}

function isDocOrMeta(file) {
  return (
    file.startsWith("docs/") ||
    file.startsWith(".github/ISSUE_TEMPLATE/") ||
    file === ".github/pull_request_template.md" ||
    file === ".gitignore" ||
    file === ".gitattributes" ||
    file === "AGENTS.md" ||
    file === "CLAUDE.md" ||
    file === "LICENSE" ||
    file === "NOTICE" ||
    file === "README.md" ||
    file === "CONTRIBUTING.md" ||
    file === "CHANGELOG.md" ||
    file === "CODE_OF_CONDUCT.md" ||
    file === "SECURITY.md" ||
    /\.md$/i.test(file)
  );
}

const VITEST_BIN = "node_modules/vitest/vitest.mjs";
const TSC_BIN = "node_modules/typescript/bin/tsc";
const PLAYWRIGHT_BIN = "node_modules/@playwright/test/cli.js";

function nodeToolStep(label, root, binRelPath, toolName, args, fsOps) {
  if (fsOps.exists(join(root, binRelPath))) {
    return {
      label,
      command: process.execPath,
      args: [binRelPath, ...args],
    };
  }
  return {
    label,
    command: "npx",
    args: [toolName, ...args],
  };
}

export function planChecks({
  files = [],
  root = defaultRoot,
  options = {},
  fsOps = defaultFsOps(),
  targetDirResolver = (subdir) => resolveSharedCargoTargetDir(root, subdir),
} = {}) {
  const normalizedFiles = uniqueSorted(files.map(normalizePath));
  const steps = [];
  const notes = [];

  const srcFiles = [];
  let needsWebTypecheck = false;
  const hostTsFiles = [];
  let needsHostBuild = false;
  let needsHostRuntimeDownloadTest = false;
  const mobileFiles = [];
  const scriptTests = [];
  const browserSpecs = [];
  let touchedBrowserSupport = false;

  const coreFilters = [];
  let touchedCore = false;
  const gpuiFilters = [];
  const gpuiIntegrationTests = [];
  let touchedGpui = false;
  const tauriFilters = [];
  let touchedTauri = false;
  let touchedMobileLink = false;

  for (const file of normalizedFiles) {
    if (isDocOrMeta(file)) continue;

    if (file.startsWith("src/")) {
      srcFiles.push(file);
      if (/\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file)) {
        needsWebTypecheck = true;
      }
      if (file.startsWith("src/styles/")) {
        touchedBrowserSupport = true;
      }
      continue;
    }

    if (file === "tsconfig.json" || file === "tsconfig.node.json") {
      needsWebTypecheck = true;
      continue;
    }

    if (file.startsWith("host/")) {
      if (file === "host/runtime-download.mjs" || file === "host/runtime-download.test.mjs") {
        needsHostRuntimeDownloadTest = true;
      } else if (file === "host/tsconfig.json") {
        needsHostBuild = true;
      } else if (file === "host/build.mjs" || file === "host/provider-guard.mjs") {
        needsHostBuild = true;
        hostTsFiles.push("host/cli.test.ts", "host/child-backend.test.ts");
      } else if (file.endsWith(".ts") && file !== "host/vitest.config.ts") {
        hostTsFiles.push(file);
        if (!file.endsWith(".test.ts")) {
          needsHostBuild = true;
        }
      }
      continue;
    }

    if (file.startsWith("mobile/") || file.startsWith("tests/mobile/")) {
      if (/\.(ts|tsx|js|jsx)$/.test(file) && !file.endsWith("vitest.config.ts")) {
        mobileFiles.push(file);
      }
      continue;
    }

    if (file.startsWith("tests/browser/")) {
      if (file.endsWith(".spec.ts")) {
        browserSpecs.push(file);
      } else {
        touchedBrowserSupport = true;
      }
      continue;
    }

    if (SCRIPT_TEST_MAP.has(file)) {
      scriptTests.push(SCRIPT_TEST_MAP.get(file));
      continue;
    }
    if (file.startsWith("scripts/") && /\.test\.[cm]?js$/.test(file)) {
      scriptTests.push(file);
      continue;
    }

    if (file.startsWith("crates/monocode-core/")) {
      touchedCore = true;
      if (file.startsWith("crates/monocode-core/src/")) {
        coreFilters.push(
          deriveRustModuleFilter(
            join(root, "crates/monocode-core/src"),
            file.slice("crates/monocode-core/src/".length),
            fsOps,
          ),
        );
      } else {
        coreFilters.push(null);
      }
      continue;
    }

    if (file.startsWith("crates/monocode-gpui/")) {
      if (file === "crates/monocode-gpui/dependency_guard.rs") {
        scriptTests.push("scripts/native-dependencies.test.mjs");
        continue;
      }
      if (file === "crates/monocode-gpui/Cargo.lock") {
        scriptTests.push("scripts/native-dependencies.test.mjs");
        touchedCore = true;
        coreFilters.push(null);
        touchedGpui = true;
        gpuiFilters.push(null);
        continue;
      }
      if (file === "crates/monocode-gpui/Cargo.toml") {
        touchedCore = true;
        coreFilters.push(null);
        touchedGpui = true;
        gpuiFilters.push(null);
        continue;
      }
      if (file.startsWith("crates/monocode-gpui/tests/") && file.endsWith(".rs")) {
        gpuiIntegrationTests.push(basename(file, ".rs"));
        continue;
      }
      touchedGpui = true;
      if (file.startsWith("crates/monocode-gpui/src/")) {
        gpuiFilters.push(
          deriveRustModuleFilter(
            join(root, "crates/monocode-gpui/src"),
            file.slice("crates/monocode-gpui/src/".length),
            fsOps,
          ),
        );
      } else {
        gpuiFilters.push(null);
      }
      continue;
    }

    if (file.startsWith("src-tauri/")) {
      touchedTauri = true;
      if (file.startsWith("src-tauri/src/")) {
        tauriFilters.push(
          deriveRustModuleFilter(
            join(root, "src-tauri/src"),
            file.slice("src-tauri/src/".length),
            fsOps,
          ),
        );
      } else if (file === "src-tauri/Cargo.toml" || file === "src-tauri/build.rs") {
        tauriFilters.push(null);
      }
      continue;
    }

    if (file.startsWith("crates/mobile-link/")) {
      touchedMobileLink = true;
      continue;
    }

    if (file === "Cargo.toml" || file === "Cargo.lock") {
      touchedTauri = true;
      tauriFilters.push(null);
      touchedMobileLink = true;
      continue;
    }
  }

  // 1. Web / Vitest (`src/`)
  if (srcFiles.length > 0) {
    const existingSrc = srcFiles.filter((file) => fsOps.exists(join(root, file)));
    if (options.fast) {
      const directTests = [];
      const fallbackRelated = [];
      for (const file of existingSrc) {
        const siblings = findDirectSiblingTests(root, file, fsOps);
        if (siblings.length > 0) {
          directTests.push(...siblings);
        } else {
          fallbackRelated.push(file);
        }
      }
      const uniqueDirect = uniqueSorted(directTests);
      if (uniqueDirect.length > 0) {
        steps.push(
          nodeToolStep(
            `web vitest (fast: ${uniqueDirect.length} file${uniqueDirect.length === 1 ? "" : "s"})`,
            root,
            VITEST_BIN,
            "vitest",
            ["run", ...uniqueDirect],
            fsOps,
          ),
        );
      }
      if (fallbackRelated.length > 0) {
        steps.push(
          nodeToolStep(
            `web vitest (related: ${fallbackRelated.length} source file${fallbackRelated.length === 1 ? "" : "s"})`,
            root,
            VITEST_BIN,
            "vitest",
            ["related", "--run", "--passWithNoTests", ...fallbackRelated],
            fsOps,
          ),
        );
      }
    } else if (existingSrc.length > 0) {
      steps.push(
        nodeToolStep(
          `web vitest (related to ${existingSrc.length} file${existingSrc.length === 1 ? "" : "s"})`,
          root,
          VITEST_BIN,
          "vitest",
          ["related", "--run", "--passWithNoTests", ...existingSrc],
          fsOps,
        ),
      );
    } else {
      // Only deletions in src/: check sibling tests if any still exist.
      const siblingTests = uniqueSorted(
        srcFiles.flatMap((file) => findDirectSiblingTests(root, file, fsOps)),
      );
      if (siblingTests.length > 0) {
        steps.push(
          nodeToolStep(
            `web vitest (${siblingTests.length} sibling test file${siblingTests.length === 1 ? "" : "s"})`,
            root,
            VITEST_BIN,
            "vitest",
            ["run", ...siblingTests],
            fsOps,
          ),
        );
      }
    }
  }

  if (needsWebTypecheck && options.typecheck !== false) {
    steps.push(
      nodeToolStep(
        "web typecheck (tsc --noEmit)",
        root,
        TSC_BIN,
        "tsc",
        ["--noEmit"],
        fsOps,
      ),
    );
  }

  // 2. Host (`host/`)
  if (needsHostBuild) {
    steps.push(
      nodeToolStep(
        "host typecheck (tsc --noEmit -p host/tsconfig.json)",
        root,
        TSC_BIN,
        "tsc",
        ["--noEmit", "-p", "host/tsconfig.json"],
        fsOps,
      ),
    );
    steps.push({
      label: "host build (host/build.mjs)",
      command: process.execPath,
      args: ["host/build.mjs"],
    });
  }
  const uniqueHostTs = uniqueSorted(hostTsFiles).filter((file) => fsOps.exists(join(root, file)));
  if (uniqueHostTs.length > 0) {
    steps.push(
      nodeToolStep(
        `host vitest (related to ${uniqueHostTs.length} file${uniqueHostTs.length === 1 ? "" : "s"})`,
        root,
        VITEST_BIN,
        "vitest",
        [
          "related",
          "--run",
          "--config",
          "host/vitest.config.ts",
          "--passWithNoTests",
          ...uniqueHostTs,
        ],
        fsOps,
      ),
    );
  }
  if (needsHostRuntimeDownloadTest) {
    steps.push({
      label: "host runtime download test",
      command: process.execPath,
      args: ["--test", "host/runtime-download.test.mjs"],
    });
  }

  // 3. Mobile (`mobile/` + `tests/mobile/`)
  const uniqueMobile = uniqueSorted(mobileFiles).filter((file) => fsOps.exists(join(root, file)));
  if (uniqueMobile.length > 0) {
    if (fsOps.exists(join(root, "mobile/node_modules"))) {
      steps.push(
        nodeToolStep(
          `mobile vitest (related to ${uniqueMobile.length} file${uniqueMobile.length === 1 ? "" : "s"})`,
          root,
          VITEST_BIN,
          "vitest",
          [
            "related",
            "--run",
            "--config",
            "mobile/vitest.config.ts",
            "--passWithNoTests",
            ...uniqueMobile.map((file) => resolve(root, file)),
          ],
          fsOps,
        ),
      );
    } else {
      notes.push(
        "Mobile files changed, but mobile/node_modules is not installed. Run `npm ci --prefix mobile` to run mobile tests.",
      );
    }
  }

  // 4. Script tests (`scripts/`)
  const uniqueScriptTests = uniqueSorted(scriptTests).filter((file) => fsOps.exists(join(root, file)));
  if (uniqueScriptTests.length > 0) {
    steps.push({
      label: `script tests (${uniqueScriptTests.length} file${uniqueScriptTests.length === 1 ? "" : "s"})`,
      command: process.execPath,
      args: ["--test", ...uniqueScriptTests],
    });
  }

  // 5. Native Rust (`crates/monocode-core`, `crates/monocode-gpui`)
  const gpuiTargetDir = touchedCore || touchedGpui || gpuiIntegrationTests.length > 0
    ? targetDirResolver("crates/monocode-gpui")
    : undefined;
  const gpuiEnv = gpuiTargetDir ? { CARGO_TARGET_DIR: gpuiTargetDir } : undefined;

  if (touchedCore) {
    const collapsed = options.fullRust ? [] : collapseRustFilters(coreFilters);
    const args = [
      "test",
      "--manifest-path",
      GPUI_MANIFEST,
      "--locked",
      "-p",
      "monocode-core",
      "--profile",
      "native-dev",
    ];
    if (collapsed.length > 0) {
      args.push("--", ...collapsed);
    }
    steps.push({
      label:
        collapsed.length > 0
          ? `monocode-core tests (${collapsed.join(", ")})`
          : "monocode-core tests (full crate)",
      command: "cargo",
      args,
      env: gpuiEnv,
    });
  }

  if (touchedGpui) {
    const collapsed = options.fullRust ? [] : collapseRustFilters(gpuiFilters);
    const args = [
      "test",
      "--manifest-path",
      GPUI_MANIFEST,
      "--locked",
      "-p",
      "monocode-gpui",
      "--bin",
      "monocode-gpui",
      "--profile",
      "native-dev",
      "--",
      "--test-threads=1",
      ...collapsed,
    ];
    steps.push({
      label:
        collapsed.length > 0
          ? `monocode-gpui tests (${collapsed.join(", ")})`
          : "monocode-gpui tests (full bin)",
      command: "cargo",
      args,
      env: gpuiEnv,
    });
  }

  for (const testTarget of uniqueSorted(gpuiIntegrationTests)) {
    steps.push({
      label: `monocode-gpui integration test (${testTarget})`,
      command: "cargo",
      args: [
        "test",
        "--manifest-path",
        GPUI_MANIFEST,
        "--locked",
        "-p",
        "monocode-gpui",
        "--test",
        testTarget,
        "--profile",
        "native-dev",
        "--",
        "--test-threads=1",
      ],
      env: gpuiEnv,
    });
  }

  // 6. Production Tauri Rust (`src-tauri`, `crates/mobile-link`)
  const tauriTargetDir = touchedTauri || touchedMobileLink
    ? targetDirResolver("")
    : undefined;
  const tauriEnv = tauriTargetDir ? { CARGO_TARGET_DIR: tauriTargetDir } : undefined;

  if (touchedMobileLink) {
    steps.push({
      label: "monocode-mobile-link tests",
      command: "cargo",
      args: ["test", "-p", "monocode-mobile-link", "--lib"],
      env: tauriEnv,
    });
  }

  if (touchedTauri) {
    const collapsed = options.fullRust ? [] : collapseRustFilters(tauriFilters);
    const args = ["test", "-p", "monocode", "--lib"];
    if (collapsed.length > 0) {
      args.push("--", ...collapsed);
    }
    steps.push({
      label:
        collapsed.length > 0
          ? `src-tauri tests (${collapsed.join(", ")})`
          : "src-tauri tests (full lib)",
      command: "cargo",
      args,
      env: tauriEnv,
    });
  }

  // 7. Browser E2E (`tests/browser/`)
  const uniqueSpecs = uniqueSorted(browserSpecs).filter((file) => fsOps.exists(join(root, file)));
  if (uniqueSpecs.length > 0) {
    if (options.browser) {
      steps.push(
        nodeToolStep(
          `browser playwright (${uniqueSpecs.length} spec${uniqueSpecs.length === 1 ? "" : "s"}, chromium)`,
          root,
          PLAYWRIGHT_BIN,
          "playwright",
          ["test", ...uniqueSpecs, "--project=chromium"],
          fsOps,
        ),
      );
    } else {
      notes.push(
        `Browser spec(s) changed (${uniqueSpecs.join(", ")}). Re-run with --browser or \`npx playwright test ${uniqueSpecs.join(" ")} --project=chromium\` to execute them.`,
      );
    }
  } else if (touchedBrowserSupport && !options.browser) {
    notes.push(
      "Styles or browser fixture files changed; run `npx playwright test <spec> --project=chromium` if layout/scrolling changed.",
    );
  }

  return { files: normalizedFiles, steps, notes };
}

function runGit(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    env: buildChildEnv(process.env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) return "";
  return result.stdout.trim();
}

export function resolveDefaultBase(root, head, gitExec = runGit) {
  const upstream = gitExec(root, ["rev-parse", "--verify", "--quiet", "@{u}"]);
  if (upstream) {
    return gitExec(root, ["merge-base", head, upstream]) || upstream;
  }
  let bestBase = "";
  let bestCount = Number.POSITIVE_INFINITY;
  for (const candidate of ["origin/dev", "origin/main", "origin/master", "origin/HEAD"]) {
    const verified = gitExec(root, ["rev-parse", "--verify", "--quiet", candidate]);
    if (!verified) continue;
    const mergeBase = gitExec(root, ["merge-base", head, candidate]) || verified;
    const countRaw = gitExec(root, ["rev-list", "--count", `${mergeBase}..${head}`]);
    const count = Number.parseInt(countRaw, 10);
    if (Number.isFinite(count) && count < bestCount) {
      bestCount = count;
      bestBase = mergeBase;
    } else if (!bestBase) {
      bestBase = mergeBase;
    }
  }
  return bestBase;
}

export function collectChangedFiles(root, options) {
  if (Array.isArray(options.files)) {
    return uniqueSorted(options.files);
  }

  const head = options.head || "HEAD";
  const base = options.base || resolveDefaultBase(root, head);
  const collected = [];

  if (base) {
    const range = options.committedOnly ? [base, head] : [`${base}...${head}`];
    const diff = runGit(root, ["diff", "--name-only", ...range]);
    if (diff) collected.push(...diff.split(/\r?\n/));
  }

  if (!options.committedOnly) {
    const worktreeDiff = runGit(root, ["diff", "--name-only", "HEAD"]);
    if (worktreeDiff) collected.push(...worktreeDiff.split(/\r?\n/));
    const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard"]);
    if (untracked) collected.push(...untracked.split(/\r?\n/));
  }

  return uniqueSorted(collected.map(normalizePath));
}

function formatCommand(step) {
  const envPrefix = step.env
    ? Object.entries(step.env)
        .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
        .join(" ") + " "
    : "";
  const formattedArgs = step.args.map((arg) => (/[\s"'$`]/.test(arg) ? JSON.stringify(arg) : arg));
  return `${envPrefix}${step.command} ${formattedArgs.join(" ")}`;
}

function printHelp() {
  console.log(`Usage: npm run test:changed -- [options] [files...]

Run only the test slices affected by changed files instead of the full suite.

Options:
  --base <ref>       Git base ref to diff against (default: @{u} or origin/dev)
  --head <ref>       Git head ref (default: HEAD)
  --committed-only   Diff only committed changes between base and head
  --files <a,b,...>  Explicit comma-separated changed file list
  --fast             For src/, run direct sibling tests before falling back to vitest related
  --full-rust        Run affected Rust crates without module-path filtering
  --no-typecheck     Skip \`tsc --noEmit\` even when src/ TS files changed
  --browser          Run matching Playwright browser specs (Chromium) when specs changed
  --dry-run          Print the planned commands without running them
  -h, --help         Show this help
`);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`[test:changed] ${error.message}`);
    process.exit(2);
  }

  if (options.help) {
    printHelp();
    process.exit(0);
  }

  const root = defaultRoot;
  const files = collectChangedFiles(root, options);
  const plan = planChecks({ files, root, options });

  if (plan.steps.length === 0) {
    console.log(
      files.length === 0
        ? "[test:changed] No changed files detected; nothing to run."
        : `[test:changed] No affected test suites for ${files.length} changed file(s).`,
    );
    for (const note of plan.notes) {
      console.log(`[test:changed] Note: ${note}`);
    }
    process.exit(0);
  }

  console.log(
    `[test:changed] Planned ${plan.steps.length} check(s) for ${files.length} changed file(s):`,
  );
  for (const step of plan.steps) {
    console.log(`  - ${step.label}: ${formatCommand(step)}`);
  }
  for (const note of plan.notes) {
    console.log(`[test:changed] Note: ${note}`);
  }

  const nonNpmArtifacts = plan.steps.some(stepUsesNodeModules)
    ? detectNonNpmArtifacts(root)
    : [];
  if (nonNpmArtifacts.length > 0) {
    const lockfiles = nonNpmArtifacts.filter((entry) => entry !== "node_modules/.pnpm");
    const fixCmd = lockfiles.length > 0 ? `rm -f ${lockfiles.join(" ")} && npm ci` : "npm ci";
    const message = `[test:changed] Detected non-npm install artifact(s) (${nonNpmArtifacts.join(", ")}). MonoCode requires npm; run \`${fixCmd}\` to restore locked dependencies.`;
    if (options.dryRun) {
      console.warn(message);
      process.exit(0);
    }
    console.error(message);
    process.exit(1);
  }

  if (options.dryRun) {
    process.exit(0);
  }

  for (const step of plan.steps) {
    console.log(`\n[test:changed] ==> ${step.label}`);
    const result = spawnSync(step.command, step.args, {
      cwd: root,
      env: buildTestStepEnv(process.env, step.env),
      stdio: "inherit",
    });
    if (result.error) {
      console.error(`[test:changed] Failed to spawn ${step.command}: ${result.error.message}`);
      process.exit(1);
    }
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
