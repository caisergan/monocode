import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  clampUsedPercent,
  DAILY_WINDOW_MINUTES,
  formatResetDuration,
  formatWindowLabel,
  MONTHLY_WINDOW_MINUTES,
  parseClaudeOAuthUsage,
  parseCodexRateLimits,
  parseOpencodeGoUsage,
  parseResetTimestamp,
  RATE_LIMIT_MIN_REFETCH_MS,
  RATE_LIMIT_POLL_MS,
  SESSION_WINDOW_MINUTES,
  WEEKLY_WINDOW_MINUTES,
  type ProviderRateLimits,
} from "../src/features/providers/model/rateLimits";
import { asRecord } from "../src/integrations/harness/providers/codex/codexProtocol";
import { providerLaunch, resolveProvider } from "./process";

const exec = promisify(execFile);

const HTTP_TIMEOUT_MS = 10_000;
const CLI_TIMEOUT_MS = 15_000;
const MAX_READ_BYTES = 1024 * 1024;
const LOW_HEADROOM_PERCENT = 20;

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const PI_CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const DEVIN_DEFAULT_API_SERVER = "https://server.codeium.com";
const DEVIN_USER_STATUS_PATH =
  "/exa.seat_management_pb.SeatManagementService/GetUserStatus";

export type UsageProvider =
  | "claude"
  | "codex"
  | "antigravity"
  | "opencode"
  | "pi"
  | "hermes"
  | "devin";

export const USAGE_PROVIDERS: readonly UsageProvider[] = [
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "pi",
  "hermes",
  "devin",
];

export function isUsageProvider(value: unknown): value is UsageProvider {
  return (
    typeof value === "string" &&
    (USAGE_PROVIDERS as readonly string[]).includes(value)
  );
}

export type UsageWindow = {
  usedPercent: number;
  minutes: number;
  resetsAt: number | null;
};

export type UsageWindowGroup = {
  name: string;
  models: string | null;
  windows: UsageWindow[];
};

export type UsageSnapshot = {
  windows: UsageWindow[];
  groups: UsageWindowGroup[];
  updatedAt: number;
};

export type UsageFetchResult =
  | { ok: true; snapshot: UsageSnapshot }
  | { ok: false; message: string; unavailable: boolean };

export type MobileUsageMeter = {
  title: string;
  usedPercent: number;
  percent: number;
  label: string;
  reset: string;
};

export type MobileUsageGroup = {
  name: string;
  models: string | null;
  meters: MobileUsageMeter[];
};

export type MobileUsageSnapshot = {
  status: {
    tone: "ready" | "low" | "exhausted" | "checking" | "unknown";
    label: string;
    detail: string | null;
  };
  updatedAt: number;
  stale: boolean;
  meters: MobileUsageMeter[];
  groups?: MobileUsageGroup[];
};

export type MobileUsageResponse = {
  accounts: Record<string, MobileUsageSnapshot>;
};

export type UsageFetcher = (
  provider: UsageProvider,
  model?: string,
) => Promise<UsageFetchResult>;

type UsageFetchFailure = Extract<UsageFetchResult, { ok: false }>;

function ok(snapshot: UsageSnapshot): UsageFetchResult {
  return { ok: true, snapshot: orderSnapshot(snapshot) };
}

function unavailable(message: string): UsageFetchFailure {
  return { ok: false, message, unavailable: true };
}

function failed(message: string): UsageFetchFailure {
  return { ok: false, message, unavailable: false };
}

function orderSnapshot(snapshot: UsageSnapshot): UsageSnapshot {
  const byMinutes = (a: UsageWindow, b: UsageWindow) => a.minutes - b.minutes;
  return {
    updatedAt: snapshot.updatedAt,
    windows: [...snapshot.windows].sort(byMinutes),
    groups: snapshot.groups.map((group) => ({
      ...group,
      windows: [...group.windows].sort(byMinutes),
    })),
  };
}

function windowsFromRateLimits(limits: ProviderRateLimits): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const w of [limits.session, limits.weekly, limits.monthly]) {
    if (!w) continue;
    windows.push({
      usedPercent: clampUsedPercent(w.usedPercent),
      minutes: w.windowMinutes,
      resetsAt: w.resetsAt,
    });
  }
  return windows;
}

// MARK: serialization (matches crates/monocode-gpui/src/shell/mobile_host.rs)

export function serializeUsageMeters(
  windows: readonly UsageWindow[],
  now: number,
  showRemaining = false,
): MobileUsageMeter[] {
  const meters: MobileUsageMeter[] = [];
  for (const window of windows) {
    let title: string;
    if (window.minutes === SESSION_WINDOW_MINUTES) title = "5h";
    else if (window.minutes === DAILY_WINDOW_MINUTES) title = "Daily";
    else if (window.minutes === WEEKLY_WINDOW_MINUTES) title = "Weekly";
    else if (window.minutes === MONTHLY_WINDOW_MINUTES) title = "Monthly";
    else if (window.minutes > 0) title = formatWindowLabel(window.minutes);
    else continue;

    const used = clampUsedPercent(window.usedPercent);
    const percent = showRemaining ? 100 - used : used;
    const reset =
      window.resetsAt == null
        ? formatWindowLabel(window.minutes)
        : window.resetsAt <= now
          ? "reset due"
          : `Resets in ${formatResetDuration(window.resetsAt - now)}`;

    meters.push({
      title,
      usedPercent: used,
      percent,
      label: `${Math.round(percent)}% ${showRemaining ? "left" : "used"}`,
      reset,
    });
  }
  return meters;
}

function snapshotHeadroom(snapshot: UsageSnapshot, now: number): number | null {
  const windows =
    snapshot.windows.length > 0
      ? snapshot.windows
      : (snapshot.groups[0]?.windows ?? []);
  if (windows.length === 0) return null;
  return Math.min(
    ...windows.map((window) =>
      window.resetsAt != null && window.resetsAt <= now
        ? 100
        : 100 - clampUsedPercent(window.usedPercent),
    ),
  );
}

function exhaustedReset(snapshot: UsageSnapshot): number | null {
  const windows =
    snapshot.windows.length > 0
      ? snapshot.windows
      : (snapshot.groups[0]?.windows ?? []);
  const exhausted = windows.filter((window) => window.usedPercent >= 100);
  if (
    exhausted.length === 0 ||
    exhausted.some((window) => window.resetsAt == null)
  ) {
    return null;
  }
  return Math.max(...exhausted.map((window) => window.resetsAt!));
}

export function serializeHostUsage(
  entry: {
    snapshot: UsageSnapshot | null;
    error: { message: string; unavailable: boolean } | null;
    fetching: boolean;
  },
  now = Date.now(),
  showRemaining = false,
): MobileUsageSnapshot {
  const { snapshot, error, fetching } = entry;
  let status: MobileUsageSnapshot["status"];
  const headroom = snapshot ? snapshotHeadroom(snapshot, now) : null;
  if (snapshot && headroom != null) {
    if (headroom <= 0) {
      const resetAt = exhaustedReset(snapshot);
      status = {
        tone: "exhausted",
        label: "Exhausted",
        detail:
          resetAt != null && resetAt > now
            ? `back in ${formatResetDuration(resetAt - now)}`
            : null,
      };
    } else if (headroom <= LOW_HEADROOM_PERCENT) {
      status = {
        tone: "low",
        label: "Running low",
        detail: `${Math.round(headroom)}% left`,
      };
    } else {
      status = { tone: "ready", label: "Ready", detail: null };
    }
  } else if (fetching || (!snapshot && !error)) {
    status = { tone: "checking", label: "Checking…", detail: null };
  } else {
    status = {
      tone: "unknown",
      label: error?.message || "Usage unavailable",
      detail: null,
    };
  }

  const meters = snapshot
    ? serializeUsageMeters(snapshot.windows, now, showRemaining)
    : [];
  const groups =
    snapshot && snapshot.groups.length > 0
      ? snapshot.groups.map((group) => ({
          name: group.name,
          models: group.models,
          meters: serializeUsageMeters(group.windows, now, showRemaining),
        }))
      : undefined;

  return {
    status,
    updatedAt: snapshot?.updatedAt ?? 0,
    stale: fetching || error != null,
    meters,
    ...(groups ? { groups } : {}),
  };
}

// MARK: cache

type CacheEntry = {
  snapshot: UsageSnapshot | null;
  error: { message: string; unavailable: boolean } | null;
  attemptedAt: number;
  inflight: Promise<void> | null;
};

function cacheKey(provider: UsageProvider, model?: string): string {
  if (provider === "pi") {
    const cleaned = (model ?? "").replace(/^pi:/, "");
    const billing = cleaned.split("/")[0] ?? "";
    return `${provider}:${billing}`;
  }
  if (provider === "hermes") {
    const cleaned = (model ?? "").replace(/^hermes:/, "");
    const billing = cleaned.split(/[:/]/)[0] ?? "";
    return `${provider}:${billing}`;
  }
  return provider;
}

export class HostUsageCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly fetcher: UsageFetcher = fetchProviderUsage,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async read(
    provider: UsageProvider,
    options: { refresh?: boolean; model?: string; showRemaining?: boolean } = {},
  ): Promise<MobileUsageResponse> {
    const key = cacheKey(provider, options.model);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { snapshot: null, error: null, attemptedAt: 0, inflight: null };
      this.entries.set(key, entry);
    }

    const current = this.now();
    const hasReset =
      entry.snapshot?.windows.some(
        (w) =>
          w.resetsAt != null &&
          w.resetsAt > entry!.snapshot!.updatedAt &&
          w.resetsAt <= current,
      ) ?? false;
    const ttl =
      hasReset || (entry.error != null && !entry.error.unavailable)
        ? RATE_LIMIT_MIN_REFETCH_MS
        : RATE_LIMIT_POLL_MS;
    const fresh = entry.attemptedAt > 0 && current - entry.attemptedAt < ttl;

    if (options.refresh) {
      await this.startProbe(entry, provider, options.model);
    } else if (entry.snapshot) {
      if (!fresh) {
        // Stale-while-revalidate: immediately return the cached snapshot while
        // refreshing in the background.
        void this.startProbe(entry, provider, options.model).catch(
          () => undefined,
        );
      }
    } else if (entry.inflight) {
      // Single-flight coalescing: await the in-flight probe instead of
      // returning an empty "Checking…" response.
      await entry.inflight;
    } else if (!fresh) {
      await this.startProbe(entry, provider, options.model);
    }

    return {
      accounts: {
        default: serializeHostUsage(
          {
            snapshot: entry.snapshot,
            error: entry.error,
            fetching: entry.inflight != null,
          },
          this.now(),
          options.showRemaining === true,
        ),
      },
    };
  }

  private startProbe(
    entry: CacheEntry,
    provider: UsageProvider,
    model?: string,
  ): Promise<void> {
    if (!entry.inflight) {
      const promise = this.probe(entry, provider, model).finally(() => {
        entry.attemptedAt = this.now();
        if (entry.inflight === promise) {
          entry.inflight = null;
        }
      });
      entry.inflight = promise;
    }
    return entry.inflight;
  }

  private async probe(
    entry: CacheEntry,
    provider: UsageProvider,
    model?: string,
  ): Promise<void> {
    let result: UsageFetchResult;
    try {
      result = await this.fetcher(provider, model);
    } catch (error) {
      result = failed(
        error instanceof Error ? error.message : "Usage unavailable",
      );
    }
    if (result.ok) {
      entry.snapshot = result.snapshot;
      entry.error = null;
    } else {
      if (result.unavailable) entry.snapshot = null;
      entry.error = {
        message: result.message,
        unavailable: result.unavailable,
      };
    }
  }
}

// MARK: provider probes

export async function fetchProviderUsage(
  provider: UsageProvider,
  model?: string,
): Promise<UsageFetchResult> {
  switch (provider) {
    case "antigravity":
      return fetchAntigravityUsage();
    case "claude":
      return fetchClaudeUsage();
    case "codex":
      return fetchCodexUsage();
    case "opencode":
      return fetchOpencodeUsage();
    case "hermes":
      return fetchHermesUsage(model);
    case "pi":
      return fetchPiUsage(model);
    case "devin":
      return fetchDevinUsage();
  }
}

async function readBoundedText(path: string): Promise<string | null> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!info.isFile() || info.size > MAX_READ_BYTES) {
    throw new Error("Configuration file is too large or unreadable.");
  }
  return readFile(path, "utf8");
}

async function readResponseText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return response.text();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_READ_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Usage response exceeded its size limit.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function envVar(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

// MARK: Antigravity

export function parseAntigravityUsage(
  output: string,
  now = Date.now(),
): UsageFetchResult {
  const trimmed = output.trim();
  if (!trimmed) return failed("Antigravity usage came back empty.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return unavailable(trimmed.split(/\r?\n/, 1)[0] || trimmed);
  }
  const root = asRecord(parsed);
  const command = asRecord(root?.command);
  const data = asRecord(command?.data);
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups: UsageWindowGroup[] = [];

  for (const entry of rawGroups) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const buckets = Array.isArray(rec.buckets) ? rec.buckets : [];
    const windows: UsageWindow[] = [];
    for (const bucket of buckets) {
      const b = asRecord(bucket);
      if (!b || typeof b.window !== "string") continue;
      let minutes: number;
      if (b.window === "5h") minutes = SESSION_WINDOW_MINUTES;
      else if (b.window === "daily" || b.window === "1d")
        minutes = DAILY_WINDOW_MINUTES;
      else if (b.window === "weekly") minutes = WEEKLY_WINDOW_MINUTES;
      else if (b.window === "monthly") minutes = MONTHLY_WINDOW_MINUTES;
      else continue;
      const remaining =
        typeof b.remaining_fraction === "number" &&
        Number.isFinite(b.remaining_fraction)
          ? b.remaining_fraction
          : null;
      if (remaining == null) continue;
      // An untouched window reports the Unix epoch ("1970-01-01T00:00:00Z").
      const resetMs = parseResetTimestamp(b.reset_time);
      windows.push({
        usedPercent: clampUsedPercent((1 - remaining) * 100),
        minutes,
        resetsAt: resetMs != null && resetMs > 0 ? resetMs : null,
      });
    }
    if (!name || windows.length === 0) continue;
    const description =
      typeof rec.description === "string"
        ? rec.description
            .trim()
            .replace(/^Models within this group:\s*/, "")
            .trim()
        : "";
    groups.push({
      name,
      models: description || null,
      windows,
    });
  }

  // Gemini first: its limits are the primary pill's.
  groups.sort(
    (a, b) =>
      Number(!a.name.toLowerCase().includes("gemini")) -
      Number(!b.name.toLowerCase().includes("gemini")),
  );
  const gemini = groups[0];
  if (!gemini || !gemini.name.toLowerCase().includes("gemini")) {
    const responseText =
      typeof root?.response === "string" ? root.response.trim() : "";
    return unavailable(
      responseText || "No Antigravity Gemini quota is available for this account.",
    );
  }
  return ok({
    windows: [...gemini.windows],
    groups,
    updatedAt: now,
  });
}

async function fetchAntigravityUsage(): Promise<UsageFetchResult> {
  let binary: string;
  try {
    binary = await resolveProvider("antigravity");
  } catch {
    return unavailable("Antigravity CLI not found");
  }
  try {
    const launch = await providerLaunch(binary, [
      "-p",
      "/usage",
      "--output-format",
      "json",
    ]);
    const { stdout } = await exec(launch.command, launch.args, {
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: MAX_READ_BYTES,
      windowsHide: true,
    });
    return parseAntigravityUsage(stdout);
  } catch (error) {
    return antigravityProbeFailure(error);
  }
}

/**
 * As the desktop reads it: what agy printed counts whatever it exited with,
 * a timeout leaves the last reading in place, and Node's "Command failed: …"
 * line, with the binary's path, never reaches the phone.
 */
export function antigravityProbeFailure(error: unknown): UsageFetchResult {
  const failure = (error ?? {}) as {
    killed?: boolean;
    signal?: string | null;
    code?: unknown;
    stdout?: unknown;
  };
  if (failure.killed || failure.signal === "SIGTERM") {
    return failed("Antigravity usage timed out. Try refreshing.");
  }
  if (typeof failure.stdout === "string" && failure.stdout.trim()) {
    return parseAntigravityUsage(failure.stdout);
  }
  // Exited with nothing to read.
  if (typeof failure.code === "number") {
    return failed("Antigravity usage came back empty.");
  }
  return unavailable("Antigravity CLI could not start.");
}

// MARK: Claude Code

function claudeKeychainService(configDir: string | null): string {
  if (!configDir) return "Claude Code-credentials";
  const digest = createHash("sha256")
    .update(configDir.normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `Claude Code-credentials-${digest}`;
}

function parseClaudeCredentialBlob(
  raw: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;
  const oauth = asRecord(root.claudeAiOauth) ?? root;
  const token =
    typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "";
  return token ? oauth : null;
}

async function readClaudeCredentials(): Promise<Record<string, unknown> | null> {
  const configDir = envVar("CLAUDE_CONFIG_DIR");
  if (process.platform === "darwin") {
    try {
      const { stdout } = await exec(
        "/usr/bin/security",
        [
          "find-generic-password",
          "-s",
          claudeKeychainService(configDir),
          "-w",
        ],
        { timeout: 5_000, maxBuffer: MAX_READ_BYTES },
      );
      return parseClaudeCredentialBlob(stdout);
    } catch {
      /* no keychain entry; fall back to file */
    }
  }
  const dir = configDir ?? join(homedir(), ".claude");
  try {
    const raw = await readBoundedText(join(dir, ".credentials.json"));
    return raw ? parseClaudeCredentialBlob(raw) : null;
  } catch {
    return null;
  }
}

function claudeExpiredError(oauth: Record<string, unknown>): UsageFetchResult {
  const refreshToken =
    typeof oauth.refreshToken === "string" ? oauth.refreshToken.trim() : "";
  if (refreshToken) {
    return failed("Claude usage updates after your next Claude message.");
  }
  return unavailable(
    "Claude sign-in expired. Run claude auth login, then refresh.",
  );
}

async function fetchClaudeUsage(): Promise<UsageFetchResult> {
  const oauth = await readClaudeCredentials();
  if (!oauth) {
    return unavailable(
      "Sign in with claude auth login, then refresh usage.",
    );
  }
  const token = String(oauth.accessToken).trim();
  const expiresAt = parseResetTimestamp(oauth.expiresAt);
  if (expiresAt != null && expiresAt <= Date.now()) {
    return claudeExpiredError(oauth);
  }
  let response: Response;
  try {
    response = await fetch(CLAUDE_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.0",
      },
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch {
    return failed("Could not reach Claude usage. Try refreshing again.");
  }
  if (response.status === 401) return claudeExpiredError(oauth);
  if (response.status === 403) {
    return unavailable("Claude usage is unavailable for this account.");
  }
  if (!response.ok) {
    return failed(`Claude usage request failed (${response.status}).`);
  }
  const body = await readResponseText(response);
  const parsed = parseClaudeOAuthUsage(body);
  if (parsed.status === "error") {
    return failed(parsed.error ?? "Claude usage response was unexpected.");
  }
  const windows = windowsFromRateLimits(parsed);
  if (windows.length === 0) {
    return unavailable(
      "No Claude subscription usage available for this account.",
    );
  }
  return ok({ windows, groups: [], updatedAt: parsed.updatedAt });
}

// MARK: Codex

async function fetchCodexUsage(): Promise<UsageFetchResult> {
  let binary: string;
  try {
    binary = await resolveProvider("codex");
  } catch {
    return unavailable("Sign in with codex login, then refresh usage.");
  }
  let raw: unknown;
  try {
    const launch = await providerLaunch(binary, ["app-server"]);
    raw = await codexAppServerRequest(
      launch.command,
      launch.args,
      "account/rateLimits/read",
      {},
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      /not installed|not signed in|not authenticated|authentication required/i.test(
        message,
      )
    ) {
      return unavailable("Sign in with codex login, then refresh usage.");
    }
    return failed(message);
  }
  const parsed = parseCodexRateLimits(raw);
  const windows = windowsFromRateLimits(parsed);
  if (windows.length === 0 && !parsed.resetCredits) {
    return unavailable(
      "No Codex subscription usage available for this account.",
    );
  }
  return ok({ windows, groups: [], updatedAt: parsed.updatedAt });
}

function codexAppServerRequest(
  command: string,
  args: string[],
  method: string,
  params: unknown,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: homedir(),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let settled = false;
    let buffer = "";
    let step: "init" | "read" = "init";

    const finish = (error?: Error, result?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* already exited */
      }
      if (error) reject(error);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      finish(new Error("Codex usage probe timed out"));
    }, CLI_TIMEOUT_MS);

    const send = (payload: object) => {
      if (settled || !child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    child.once("error", (error) => finish(error));
    child.once("exit", () => finish(new Error("Codex usage probe exited")));
    // A write after Codex exits early fails with EPIPE; unheard, that error
    // would take the host down with it.
    child.stdin.on("error", (error) => finish(error));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_READ_BYTES) {
        finish(new Error("Codex usage response exceeded its size limit"));
        return;
      }
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg: Record<string, unknown> | null = null;
        try {
          msg = asRecord(JSON.parse(line));
        } catch {
          continue;
        }
        if (!msg) continue;
        if (msg.id != null && typeof msg.method === "string") {
          send({ id: msg.id, result: {} });
          continue;
        }
        if (msg.id === 1 && step === "init") {
          if (msg.error) {
            const errMsg = asRecord(msg.error)?.message;
            finish(
              new Error(
                typeof errMsg === "string" ? errMsg : "Codex initialize failed",
              ),
            );
            return;
          }
          step = "read";
          send({ method: "initialized" });
          send({ id: 2, method, params });
        } else if (msg.id === 2) {
          if (msg.error) {
            const errMsg = asRecord(msg.error)?.message;
            finish(
              new Error(
                typeof errMsg === "string"
                  ? errMsg
                  : "Codex usage request failed",
              ),
            );
          } else {
            finish(undefined, msg.result);
          }
          return;
        }
      }
    });

    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "monocode", title: "MonoCode", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

// MARK: OpenCode Go & Hermes

function stripJsonc(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseJsonc(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw.trim()));
  } catch {
    try {
      return asRecord(JSON.parse(stripJsonc(raw)));
    } catch {
      return null;
    }
  }
}

function configGoApiKey(value: Record<string, unknown>): string | null {
  const providers = asRecord(value.provider);
  if (!providers) return null;
  for (const id of ["opencode-go", "opencode"]) {
    const entry = asRecord(providers[id]);
    const options = asRecord(entry?.options);
    const rawKey =
      typeof options?.apiKey === "string" ? options.apiKey.trim() : "";
    if (!rawKey) continue;
    const envMatch = /^\{env:([^}]+)\}$/.exec(rawKey);
    if (envMatch) {
      const resolved = envVar(envMatch[1]);
      if (resolved) return resolved;
      continue;
    }
    return rawKey;
  }
  return null;
}

function extractOpencodeGoKey(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  const go = asRecord(asRecord(parsed)?.["opencode-go"]);
  const key = typeof go?.key === "string" ? go.key.trim() : "";
  return key || null;
}

async function readOpencodeGoApiKey(): Promise<string | null> {
  const authContent = envVar("OPENCODE_AUTH_CONTENT");
  if (authContent) {
    try {
      const parsed = JSON.parse(authContent);
      if (asRecord(parsed)) {
        const go = asRecord(asRecord(parsed)?.["opencode-go"]);
        const key = typeof go?.key === "string" ? go.key.trim() : "";
        return key || null;
      }
    } catch {
      /* ignore malformed blob */
    }
  }

  const configContent = envVar("OPENCODE_CONFIG_CONTENT");
  if (configContent) {
    const parsed = parseJsonc(configContent);
    const key = parsed ? configGoApiKey(parsed) : null;
    if (key) return key;
  }

  const home = homedir();
  const configPaths: string[] = [];
  const customConfig = envVar("OPENCODE_CONFIG");
  if (customConfig) configPaths.push(customConfig);
  const xdgConfig = envVar("XDG_CONFIG_HOME");
  if (xdgConfig) {
    configPaths.push(
      join(xdgConfig, "opencode", "opencode.jsonc"),
      join(xdgConfig, "opencode", "opencode.json"),
    );
  }
  configPaths.push(
    join(home, ".config", "opencode", "opencode.jsonc"),
    join(home, ".config", "opencode", "opencode.json"),
  );
  for (const path of configPaths) {
    try {
      const raw = await readBoundedText(path);
      const parsed = raw ? parseJsonc(raw) : null;
      const key = parsed ? configGoApiKey(parsed) : null;
      if (key) return key;
    } catch {
      /* try next config */
    }
  }

  const appName = envVar("OPENCODE_APPNAME") ?? "opencode";
  const dataDir =
    envVar("OPENCODE_DATA_DIR") ??
    (envVar("XDG_DATA_HOME")
      ? join(envVar("XDG_DATA_HOME")!, appName)
      : join(home, ".local", "share", appName));
  const authCandidates = [
    join(dataDir, "auth.json"),
    join(home, "Library", "Application Support", "opencode", "auth.json"),
  ];
  for (const path of authCandidates) {
    try {
      const raw = await readBoundedText(path);
      if (raw) return extractOpencodeGoKey(raw);
    } catch {
      /* try next auth path */
    }
  }
  return null;
}

async function fetchOpencodeGoWithKey(
  apiKey: string | null,
): Promise<UsageFetchResult> {
  if (!apiKey) return unavailable("OpenCode Go not connected");
  let response: Response;
  try {
    response = await fetch(OPENCODE_GO_USAGE_URL, {
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    return failed(
      `OpenCode Go usage request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (response.status === 403) {
    return unavailable("No OpenCode Go subscription");
  }
  if (response.status === 401) {
    return failed("OpenCode Go sign-in expired");
  }
  if (!response.ok) {
    return failed(`OpenCode Go usage request failed (${response.status})`);
  }
  const body = await readResponseText(response);
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return failed("OpenCode Go response was not JSON");
  }
  const parsed = parseOpencodeGoUsage(json);
  const windows = windowsFromRateLimits(parsed);
  if (windows.length === 0) {
    return failed("OpenCode Go usage response was unexpected");
  }
  return ok({ windows, groups: [], updatedAt: parsed.updatedAt });
}

async function fetchOpencodeUsage(): Promise<UsageFetchResult> {
  return fetchOpencodeGoWithKey(await readOpencodeGoApiKey());
}

export function parseHermesConfiguredProvider(config: string): string | null {
  let inModel = false;
  for (const line of config.split(/\r?\n/)) {
    const indented = /^[ \t]/.test(line);
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    if (!indented) {
      inModel = text === "model:";
      continue;
    }
    if (inModel && text.startsWith("provider:")) {
      const raw = text
        .slice("provider:".length)
        .split(" #")[0]
        .trim()
        .replace(/^['"]|['"]$/g, "");
      return raw || null;
    }
  }
  return null;
}

export function parseEnvValue(env: string, name: string): string | null {
  const lines = env.split(/\r?\n/).reverse();
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (!line.startsWith(name)) continue;
    const afterName = line.slice(name.length).trimStart();
    if (!afterName.startsWith("=")) continue;
    const rawValue = afterName.slice(1).trim();
    let value: string;
    if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
      const quote = rawValue[0];
      value = rawValue.slice(1).split(quote)[0] ?? "";
    } else {
      value = rawValue.split(" #")[0].trim();
    }
    if (value) return value;
  }
  return null;
}

function isHermesOpencodeGo(provider: string): boolean {
  return (
    provider === "go" ||
    provider === "opencode_go" ||
    provider === "opencode-go-sub" ||
    provider.startsWith("opencode-go")
  );
}

async function fetchHermesUsage(model?: string): Promise<UsageFetchResult> {
  const hermesHome = envVar("HERMES_HOME") ?? join(homedir(), ".hermes");
  const cleaned = (model ?? "").trim().replace(/^hermes:/, "");
  const splitIdx = cleaned.search(/[:/]/);
  let billing = splitIdx > 0 ? cleaned.slice(0, splitIdx).trim() : "";
  if (!billing) {
    try {
      const config = await readBoundedText(join(hermesHome, "config.yaml"));
      billing = (config ? parseHermesConfiguredProvider(config) : null) ?? "";
    } catch {
      billing = "";
    }
  }
  billing = billing.toLowerCase();
  if (!isHermesOpencodeGo(billing)) {
    return unavailable(
      billing
        ? `No subscription usage is available for Hermes on ${billing}.`
        : "Hermes has no provider configured.",
    );
  }
  let apiKey: string | null = null;
  try {
    const envContent = await readBoundedText(join(hermesHome, ".env"));
    if (envContent) apiKey = parseEnvValue(envContent, "OPENCODE_GO_API_KEY");
  } catch {
    /* fall back to process env */
  }
  apiKey ??= envVar("OPENCODE_GO_API_KEY");
  if (!apiKey) {
    return unavailable("Hermes has no OPENCODE_GO_API_KEY in its .env.");
  }
  return fetchOpencodeGoWithKey(apiKey);
}

// MARK: Pi

type PiBilling = "anthropic" | "openai-codex";

function piAgentDir(): string | null {
  const override = envVar("PI_CODING_AGENT_DIR");
  const home = homedir();
  if (override) {
    if (override === "~") return home;
    if (override.startsWith("~/") || override.startsWith("~\\")) {
      return join(home, override.slice(2));
    }
    return isAbsolute(override) ? override : null;
  }
  return join(home, ".pi", "agent");
}

function hasPiAuthOverride(value: unknown): boolean {
  const rec = asRecord(value);
  if (!rec) return false;
  if (["apiKey", "baseUrl", "headers", "authHeader"].some((k) => k in rec)) {
    return true;
  }
  if (Array.isArray(rec.models) && rec.models.some(hasPiAuthOverride)) {
    return true;
  }
  const overrides = asRecord(rec.modelOverrides);
  if (overrides && Object.values(overrides).some(hasPiAuthOverride)) {
    return true;
  }
  return false;
}

function validHeaderValue(value: string): boolean {
  return value.trim().length > 0 && /^[\x21-\x7e]+$/.test(value);
}

async function readPiAuthEntry(
  dir: string,
  billing: PiBilling,
): Promise<
  | { ok: true; access: string; expires: number; accountId: string | null }
  | UsageFetchFailure
> {
  try {
    const modelsRaw = await readBoundedText(join(dir, "models.json"));
    if (modelsRaw) {
      const modelsJson = asRecord(JSON.parse(modelsRaw));
      const providers = asRecord(modelsJson?.providers);
      if (hasPiAuthOverride(providers?.[billing])) {
        return unavailable(
          "Usage is unavailable for custom Pi authentication or endpoints.",
        );
      }
    }
  } catch {
    return failed("Could not read Pi configuration.");
  }

  let authJson: Record<string, unknown> | null = null;
  try {
    const raw = await readBoundedText(join(dir, "auth.json"));
    if (raw) authJson = asRecord(JSON.parse(raw));
  } catch {
    return failed("Could not read Pi configuration.");
  }

  const entry = asRecord(authJson?.[billing]);
  if (entry?.type === "api_key") {
    return unavailable("Subscription usage is unavailable for Pi API keys.");
  }
  if (entry?.type !== "oauth") {
    return unavailable("Sign in to this provider through Pi, then refresh usage.");
  }
  const access =
    typeof entry.access === "string" && validHeaderValue(entry.access)
      ? entry.access
      : null;
  const expires =
    typeof entry.expires === "number" && Number.isFinite(entry.expires)
      ? entry.expires
      : null;
  if (!access || expires == null) {
    return failed("Pi credentials are invalid. Sign in through Pi again.");
  }
  if (expires <= Date.now()) {
    return unavailable(
      "Pi sign-in expired. Resume or sign in through Pi, then refresh usage.",
    );
  }
  const accountId =
    typeof entry.accountId === "string" && validHeaderValue(entry.accountId)
      ? entry.accountId
      : null;
  if (billing === "openai-codex" && !accountId) {
    return unavailable(
      "Pi's Codex account could not be identified. Sign in through Pi again.",
    );
  }
  return { ok: true, access, expires, accountId };
}

async function fetchPiUsage(model?: string): Promise<UsageFetchResult> {
  const dir = piAgentDir();
  if (!dir) {
    return unavailable(
      "Pi usage needs an absolute configuration directory. Check PI_CODING_AGENT_DIR.",
    );
  }
  const cleaned = (model ?? "").replace(/^pi:/, "").trim();
  let billing: PiBilling | null = null;
  if (cleaned.startsWith("anthropic/")) billing = "anthropic";
  else if (cleaned.startsWith("openai-codex/")) billing = "openai-codex";
  else if (cleaned) {
    return unavailable("Subscription usage is unavailable for this Pi model");
  } else {
    // When no active Pi model is specified, check whichever OAuth provider is configured.
    try {
      const raw = await readBoundedText(join(dir, "auth.json"));
      const authJson = raw ? asRecord(JSON.parse(raw)) : null;
      if (asRecord(authJson?.anthropic)?.type === "oauth") {
        billing = "anthropic";
      } else if (asRecord(authJson?.["openai-codex"])?.type === "oauth") {
        billing = "openai-codex";
      }
    } catch {
      /* handled below */
    }
    if (!billing) {
      return unavailable(
        "Subscription usage is unavailable for this Pi model",
      );
    }
  }

  const cred = await readPiAuthEntry(dir, billing);
  if (!cred.ok) return cred;

  const url =
    billing === "anthropic" ? CLAUDE_USAGE_URL : PI_CODEX_USAGE_URL;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cred.access}`,
    "User-Agent": "monocode",
  };
  if (billing === "anthropic") {
    headers["anthropic-beta"] = "oauth-2025-04-20";
  } else if (cred.accountId) {
    headers["ChatGPT-Account-Id"] = cred.accountId;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch {
    return failed("Could not fetch Pi usage. Try refreshing.");
  }

  // Pi owns token rotation; discard if credentials changed mid-flight.
  const after = await readPiAuthEntry(dir, billing);
  if (
    !after.ok ||
    after.access !== cred.access ||
    after.expires !== cred.expires ||
    after.accountId !== cred.accountId
  ) {
    return failed(
      "Pi credentials changed. Refresh usage to read the current account.",
    );
  }

  if (response.status === 401) {
    return unavailable(
      "Pi sign-in expired. Sign in through Pi, then refresh usage.",
    );
  }
  if (response.status === 403) {
    return unavailable("Usage is unavailable for this Pi account.");
  }
  if (response.status !== 200) {
    return failed("Could not fetch Pi usage. Try refreshing.");
  }

  const body = await readResponseText(response);
  if (billing === "anthropic") {
    const parsed = parseClaudeOAuthUsage(body);
    const windows = windowsFromRateLimits(parsed);
    if (parsed.status === "error" || windows.length === 0) {
      return failed("Pi usage response was unexpected. Try refreshing.");
    }
    return ok({ windows, groups: [], updatedAt: parsed.updatedAt });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(body);
  } catch {
    return failed("Pi usage response was unexpected. Try refreshing.");
  }
  const limits = asRecord(asRecord(parsedJson)?.rate_limit);
  if (!limits) {
    return failed("Pi usage response was unexpected. Try refreshing.");
  }
  const windows: UsageWindow[] = [];
  for (const key of ["primary_window", "secondary_window"]) {
    const raw = asRecord(limits[key]);
    if (!raw) continue;
    const seconds =
      typeof raw.limit_window_seconds === "number" &&
      Number.isInteger(raw.limit_window_seconds) &&
      raw.limit_window_seconds > 0 &&
      raw.limit_window_seconds % 60 === 0
        ? raw.limit_window_seconds
        : null;
    const used =
      typeof raw.used_percent === "number" &&
      Number.isFinite(raw.used_percent) &&
      raw.used_percent >= 0 &&
      raw.used_percent <= 100
        ? raw.used_percent
        : null;
    if (seconds == null || used == null) {
      return failed("Pi usage response was unexpected. Try refreshing.");
    }
    const resetsAt =
      raw.reset_at == null ? null : parseResetTimestamp(raw.reset_at);
    windows.push({
      usedPercent: used,
      minutes: seconds / 60,
      resetsAt,
    });
  }
  if (windows.length === 0) {
    return failed("Pi usage response was unexpected. Try refreshing.");
  }
  return ok({ windows, groups: [], updatedAt: Date.now() });
}

// MARK: Devin

function parseSimpleTomlStrings(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("[")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    const match = /^"([^"]*)"|^'([^']*)'/.exec(val);
    if (match) result[key] = (match[1] ?? match[2] ?? "").trim();
  }
  return result;
}

async function readDevinCredentials(): Promise<{
  apiKey: string;
  apiServer: string;
} | null> {
  const home = homedir();
  const dirs: string[] = [];
  if (process.platform === "win32") {
    if (envVar("APPDATA")) dirs.push(envVar("APPDATA")!);
  } else {
    if (envVar("XDG_DATA_HOME")) dirs.push(envVar("XDG_DATA_HOME")!);
    dirs.push(join(home, ".local", "share"));
    if (envVar("XDG_CONFIG_HOME")) dirs.push(envVar("XDG_CONFIG_HOME")!);
  }
  dirs.push(join(home, ".config"));
  for (const dir of [...new Set(dirs)]) {
    try {
      const raw = await readBoundedText(join(dir, "devin", "credentials.toml"));
      if (!raw) continue;
      const table = parseSimpleTomlStrings(raw);
      const apiKey =
        table.windsurf_api_key || table.devin_api_key || table.api_key || "";
      if (!apiKey) continue;
      const server = table.api_server_url?.startsWith("https://")
        ? table.api_server_url.replace(/\/+$/, "")
        : DEVIN_DEFAULT_API_SERVER;
      return { apiKey, apiServer: server };
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

function devinNumber(rec: Record<string, unknown>, key: string): number | null {
  const value = rec[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function parseDevinUserStatus(
  body: unknown,
  now = Date.now(),
): UsageFetchResult {
  const status = asRecord(asRecord(body)?.userStatus);
  if (!status) return failed("Devin usage response was unexpected");
  const plan = asRecord(status.planStatus) ?? {};
  const info = asRecord(plan.planInfo) ?? {};
  const windows: UsageWindow[] = [];

  for (const [prefix, minutes] of [
    ["Daily", DAILY_WINDOW_MINUTES],
    ["Weekly", WEEKLY_WINDOW_MINUTES],
  ] as const) {
    if (
      info[`hide${prefix}Quota`] === true ||
      plan[`hide${prefix}Quota`] === true
    ) {
      continue;
    }
    const lower = prefix.toLowerCase();
    const resetsUnix = devinNumber(plan, `${lower}QuotaResetAtUnix`);
    if (resetsUnix == null) continue;
    const remaining = clampUsedPercent(
      devinNumber(plan, `${lower}QuotaRemainingPercent`) ?? 0,
    );
    windows.push({
      usedPercent: clampUsedPercent(100 - remaining),
      minutes,
      resetsAt: parseResetTimestamp(resetsUnix),
    });
  }
  return ok({ windows, groups: [], updatedAt: now });
}

async function readDevinCliVersion(binary: string): Promise<string | null> {
  const launch = await providerLaunch(binary, ["--version"]);
  const { stdout } = await exec(launch.command, launch.args, {
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    windowsHide: true,
  });
  const match = /\d+(?:\.\d+)+/.exec(stdout);
  return match ? match[0] : null;
}

export async function fetchDevinUsage(
  deps: {
    resolveBinary?: () => Promise<string>;
    readCredentials?: () => Promise<{
      apiKey: string;
      apiServer: string;
    } | null>;
    readVersion?: (binary: string) => Promise<string | null>;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<UsageFetchResult> {
  const resolveBinary = deps.resolveBinary ?? (() => resolveProvider("devin"));
  const readCredentials = deps.readCredentials ?? readDevinCredentials;
  const readVersion = deps.readVersion ?? readDevinCliVersion;
  const fetchImpl = deps.fetchImpl ?? fetch;

  let binary: string;
  try {
    binary = await resolveBinary();
  } catch {
    return unavailable("Devin CLI not found");
  }
  const credentials = await readCredentials();
  if (!credentials) return unavailable("Devin not signed in");

  let cliVersion: string;
  try {
    const version = await readVersion(binary);
    if (!version) return failed("Devin CLI version unknown");
    cliVersion = version;
  } catch {
    return unavailable("Devin CLI not found");
  }

  let response: Response;
  try {
    response = await fetchImpl(
      `${credentials.apiServer}${DEVIN_USER_STATUS_PATH}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
        },
        body: JSON.stringify({
          metadata: {
            apiKey: credentials.apiKey,
            ideName: "monocode",
            ideVersion: "0.1.0",
            extensionName: "devin-cli",
            extensionVersion: cliVersion,
          },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      },
    );
  } catch (error) {
    return failed(
      `Devin usage request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (response.status === 401 || response.status === 403) {
    return failed("Devin sign-in expired");
  }
  if (!response.ok) {
    return failed(`Devin usage request failed (${response.status})`);
  }
  const body = await readResponseText(response);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return failed("Devin usage response was unexpected");
  }
  return parseDevinUserStatus(parsed);
}
