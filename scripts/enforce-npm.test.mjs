import assert from "node:assert/strict";
import { test } from "node:test";
import { checkNpmOnly, detectPackageManager } from "./enforce-npm.mjs";

test("detectPackageManager identifies npm, pnpm, yarn, and bun from user agent", () => {
  assert.equal(
    detectPackageManager({ npm_config_user_agent: "npm/11.16.0 node/v24.0.0 darwin arm64" }),
    "npm",
  );
  assert.equal(
    detectPackageManager({ npm_config_user_agent: "pnpm/10.12.1 npm/? node/v24.0.0 darwin arm64" }),
    "pnpm",
  );
  assert.equal(
    detectPackageManager({ npm_config_user_agent: "yarn/4.5.0 npm/? node/v24.0.0 darwin arm64" }),
    "yarn",
  );
  assert.equal(
    detectPackageManager({ npm_config_user_agent: "bun/1.2.4 npm/? node/v24.0.0 darwin arm64" }),
    "bun",
  );
});

test("detectPackageManager falls back to npm_execpath when user agent is absent", () => {
  assert.equal(
    detectPackageManager({ npm_execpath: "/opt/homebrew/lib/node_modules/pnpm/bin/pnpm.cjs" }),
    "pnpm",
  );
  assert.equal(
    detectPackageManager({ npm_execpath: "C:\\Users\\dev\\AppData\\Roaming\\npm\\yarn.js" }),
    "yarn",
  );
  assert.equal(
    detectPackageManager({ npm_execpath: "/usr/local/lib/node_modules/npm/bin/npm-cli.js" }),
    "npm",
  );
  assert.equal(detectPackageManager({}), null);
});

test("checkNpmOnly allows npm and direct node invocation, blocks pnpm/yarn/bun", () => {
  assert.equal(checkNpmOnly({ npm_config_user_agent: "npm/11.16.0 node/v24.0.0" }).ok, true);
  assert.equal(checkNpmOnly({}).ok, true);

  for (const pm of ["pnpm", "yarn", "bun"]) {
    const res = checkNpmOnly({ npm_config_user_agent: `${pm}/1.0.0 node/v24.0.0` });
    assert.equal(res.ok, false);
    assert.equal(res.detected, pm);
    assert.match(res.message, /npm ci/);
  }
});
