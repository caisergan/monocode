#!/usr/bin/env node
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KNOWN_DISALLOWED = ["pnpm", "yarn", "bun"];

export function detectPackageManager(env = process.env) {
  const userAgent = (env.npm_config_user_agent || "").trim();
  if (userAgent) {
    const token = userAgent.split(/\s+/)[0] || "";
    const slashIndex = token.indexOf("/");
    const name = (slashIndex === -1 ? token : token.slice(0, slashIndex)).toLowerCase();
    if (name) return name;
  }

  const execPath = (env.npm_execpath || "").trim();
  if (execPath) {
    const normalized = execPath.replaceAll("\\", "/").toLowerCase();
    const base = basename(normalized);
    for (const pm of KNOWN_DISALLOWED) {
      if (base.includes(pm) || normalized.includes(`/${pm}/`)) {
        return pm;
      }
    }
    if (base.includes("npm") || normalized.includes("/npm/")) {
      return "npm";
    }
  }

  return null;
}

export function checkNpmOnly(env = process.env) {
  const detected = detectPackageManager(env);
  if (!detected || detected === "npm") {
    return { ok: true, detected };
  }

  return {
    ok: false,
    detected,
    message: [
      `[monocode] Unsupported package manager "${detected}".`,
      "MonoCode uses npm only (package-lock.json is the source of truth).",
      "Non-hoisted installs such as pnpm break CodeMirror, Vitest, and TypeScript.",
      "Use `npm ci` (or `npm install`) instead.",
    ].join("\n"),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkNpmOnly(process.env);
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
}
