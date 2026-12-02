import type {
  Attachment,
  RuntimeMode,
  TaskListItem,
  ToolPreview,
  TurnMetrics,
} from "../../../../features/sessions/model/session";
import {
  attachmentPathText,
  promptText,
} from "../../../../features/sessions/model/attachments";
import { parseResetTimestamp } from "../../../../features/providers/model/rateLimits";
import { usageLimitFromError } from "../../../../features/sessions/model/usageLimit";
import {
  isTaskListToolName,
  normalizeTaskListStatus,
  taskListFromToolInput,
} from "../../../../features/sessions/model/taskList";
import {
  questionPromptTitle,
  questionsFromUnknown,
  selectedAnswerLabels,
  type UserQuestionReply,
} from "../../../../features/sessions/model/userQuestion";
import {
  extractToolPreview,
  isAgentToolName,
  titleFromToolInput,
} from "../../core/preview";
import {
  nativeCommandInvocation,
  type NativeCommand,
} from "../../core/nativeCommands";
import { streamTextDelta } from "../../core/streamText";
import type {
  AppMcpServerSpec,
  ApprovalReply,
  HarnessEvent,
  LiveMcpServer,
} from "../../core/types";

/** Claude Code versions that first ship Opus 5.5 / Opus 5 / Sonnet 5 / Fable 5 / Opus 4.8 / 4.7. */
export const MINIMUM_CLAUDE_OPUS_5_5_VERSION = "2.1.280";
export const MINIMUM_CLAUDE_OPUS_5_VERSION = "2.1.219";
export const MINIMUM_CLAUDE_SONNET_5_VERSION = "2.1.197";
export const MINIMUM_CLAUDE_FABLE_5_VERSION = "2.1.169";
export const MINIMUM_CLAUDE_OPUS_4_8_VERSION = "2.1.154";
export const MINIMUM_CLAUDE_OPUS_4_7_VERSION = "2.1.111";

export const CLAUDE_SETTING_SOURCES = "user,project,local";

/**
 * Tool allowlist for `runtimeMode === "read-only"`. Removing Edit/Write/NotebookEdit
 * at the CLI level enforces read-only natively; keeping ToolSearch avoids sending
 * every deferred MCP schema up front on each request.
 */
export const CLAUDE_READ_ONLY_TOOLS = "Read,Glob,Grep,Bash,ToolSearch";

/** Safe read-only tools pre-allowed in `runtimeMode === "read-only"` (matches Rust provider.rs). */
export const CLAUDE_READ_ONLY_ALLOWED_TOOLS =
  "Read,Glob,Grep,Bash(git status *),Bash(git diff *),Bash(git log *),Bash(git show *),Bash(pwd),Bash(ls *),Bash(rg *)";

const CLAUDE_READ_ONLY_TOOL_NAMES = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "toolsearch",
  "webfetch",
  "websearch",
]);

const READ_ONLY_APP_ACTIONS = new Set([
  "help",
  "help agents",
  "agents.help",
  "projects.list",
  "models.list",
  "sessions.list",
  "sessions.search",
  "sessions.read",
  "folders.list",
  "notes.list",
  "notes.read",
  "worktrees.list",
  "agents.list",
  "agents.read",
  "agents.wait",
  "artifacts.list",
  "artifacts.read",
  "memory.read",
  "memory.search",
  "soul.read",
  "habits.list",
]);

/** App actions that only inspect state (matches Rust `mono::bridge::is_read_only_app_action`). */
export function isReadOnlyAppAction(action: string): boolean {
  return READ_ONLY_APP_ACTIONS.has(action.trim());
}

/**
 * Whether a `can_use_tool` request is safe to allow synchronously in `read-only` mode.
 * Allows pure read/search tools and, when `appMcpName` is active, read-only actions on
 * that MCP server (`mcp__<name>__*`).
 */
export function isClaudeReadOnlyTool(
  toolName: string,
  input?: Record<string, unknown>,
  appMcpName?: string,
): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (CLAUDE_READ_ONLY_TOOL_NAMES.has(normalized)) return true;
  const mcp = appMcpName?.trim().toLowerCase();
  if (mcp && normalized.startsWith(`mcp__${mcp}__`)) {
    const action = typeof input?.action === "string" ? input.action : "";
    return isReadOnlyAppAction(action);
  }
  return false;
}

export const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export type ClaudePermissionMode =
  "default" | "plan" | "acceptEdits" | "auto" | "bypassPermissions";

export type ClaudeControlRequest = {
  requestId: string;
  subtype: string;
  toolName?: string;
  input?: Record<string, unknown>;
  toolUseId?: string;
  /** Permission updates Claude proposes for "always allow". */
  permissionSuggestions?: Record<string, unknown>[];
};

export type ClaudeMappedLine = {
  events: HarnessEvent[];
  sessionId?: string;
  control?: ClaudeControlRequest;
  cancelRequestId?: string;
  turnCompleted?: {
    status: "completed" | "failed" | "interrupted" | "cancelled";
    error?: string;
  };
};

export type ClaudeCliSettings = {
  alwaysThinkingEnabled?: boolean;
  fastMode?: boolean;
  ultracode?: boolean;
  disableAllHooks?: boolean;
};

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

export function stringField(
  rec: Record<string, unknown> | null | undefined,
  key: string,
): string | undefined {
  if (!rec) return undefined;
  const value = rec[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function parseClaudeVersion(output: string): string | null {
  const match = output.match(/\d+\.\d+\.\d+/);
  return match?.[0] ?? null;
}

export function compareSemver(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * Supervised maps onto a flag like every other mode. Sending nothing left the
 * CLI free to fall back to `permissions.defaultMode` from the user's settings,
 * so a session the picker called Supervised could silently run as `auto`.
 * `default` is the value that asks; `manual` is its alias but needs CLI 2.1.200.
 */
export function runtimeModeToPermission(
  mode: RuntimeMode,
): ClaudePermissionMode {
  switch (mode) {
    case "read-only":
      return "plan";
    case "auto-accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "full-access":
      return "bypassPermissions";
    default:
      return "default";
  }
}

/** Older model ids that reject `xhigh` and want `max` instead. */
const LEGACY_XHIGH_AS_MAX = new Set([
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-opus-4-5",
  "claude-haiku-4-5",
  "claude-opus-4-1",
  "claude-opus-4-0",
  "claude-sonnet-4-0",
  "claude-sonnet-4-5",
]);

/**
 * Normalize a resolved Claude effort for `--effort`.
 * `ultracode` pairs with `xhigh`; `ultrathink` is a prompt prefix, not a CLI effort.
 */
export function normalizeClaudeCliEffort(
  effort: string | null | undefined,
  model: string | null | undefined,
): string | undefined {
  if (!effort || effort === "ultrathink") return undefined;
  if (effort === "ultracode") return "xhigh";
  if (effort === "xhigh" && model && LEGACY_XHIGH_AS_MAX.has(model)) {
    return "max";
  }
  if (effort === "max" && model === "claude-sonnet-4-6") return "high";
  return effort;
}

export function isClaudeUltracodeEffort(
  effort: string | null | undefined,
): boolean {
  return effort === "ultracode";
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  if (effort !== "ultrathink") return text;
  if (!text) return "Ultrathink:";
  // A prefix would turn a slash command into an ordinary prompt.
  if (claudeSlashCommandName(text)) return text;
  return `Ultrathink:\n${text}`;
}

/** Name of the slash command a prompt opens with, if it opens with one. */
export function claudeSlashCommandName(text: string): string | undefined {
  return /^\s*\/([^\s/\\]+)(?=\s|$)/.exec(text)?.[1];
}

export function resolveClaudeApiModelId(
  model: string,
  context?: string | null,
): string {
  if (context === "1m") return `${model}[1m]`;
  return model;
}

export function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function buildClaudeUserMessage(input: {
  text: string;
  attachments?: Attachment[];
  effort?: string | null;
}): Record<string, unknown> {
  const text = applyClaudePromptEffortPrefix(
    promptText(input.text, input.attachments ?? []),
    input.effort,
  );
  const content: Array<Record<string, unknown>> = [];
  if (text) content.push({ type: "text", text });
  for (const attachment of input.attachments ?? []) {
    content.push(
      imageContentBlock(attachment) ?? {
        type: "text",
        text: attachmentPathText(attachment),
      },
    );
  }
  return {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content,
    },
  };
}

function imageContentBlock(
  attachment: Attachment,
): Record<string, unknown> | null {
  if (attachment.kind !== "image" || !attachment.data) return null;
  const mime = normalizeImageMime(attachment.mimeType);
  if (!SUPPORTED_CLAUDE_IMAGE_MIME_TYPES.has(mime)) return null;
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: mime,
      data: attachment.data,
    },
  };
}

function normalizeImageMime(mime: string): string {
  if (mime === "image/jpg") return "image/jpeg";
  return mime;
}

export function buildClaudeSpawnArgs(input: {
  model?: string;
  effort?: string;
  permissionMode?: ClaudePermissionMode;
  runtimeMode?: RuntimeMode;
  tools?: string;
  allowedTools?: string[];
  appMcp?: AppMcpServerSpec;
  resume?: string;
  sessionId?: string;
  settings?: ClaudeCliSettings;
  includePartialMessages?: boolean;
  maxTurns?: number;
  isolated?: boolean;
}): string[] {
  const args = [
    "--output-format",
    "stream-json",
    "--verbose",
    "--input-format",
    "stream-json",
  ];
  if (!input.isolated) {
    args.push("--permission-prompt-tool", "stdio");
  }
  if (input.includePartialMessages !== false) {
    args.push("--include-partial-messages");
  }
  // Isolated spawns are MonoCode's own helper calls (titles, summaries); the
  // user's hooks have no business firing there. Interactive sessions inherit
  // whatever the caller decided so `~/.claude` hooks keep working.
  const settings: ClaudeCliSettings = {
    ...input.settings,
    ...(input.isolated ? { disableAllHooks: true } : {}),
  };
  if (input.isolated) {
    args.push("--no-session-persistence");
    args.push("--strict-mcp-config");
    args.push("--mcp-config", JSON.stringify({ mcpServers: {} }));
    args.push("--settings", JSON.stringify(settings));
  } else {
    args.push(`--setting-sources=${CLAUDE_SETTING_SOURCES}`);
    args.push("--settings", JSON.stringify(settings));
  }
  if (input.model) args.push("--model", input.model);
  if (input.effort) args.push("--effort", input.effort);
  const permissionMode =
    input.permissionMode ??
    (input.runtimeMode ? runtimeModeToPermission(input.runtimeMode) : undefined);
  if (permissionMode) {
    args.push("--permission-mode", permissionMode);
  }
  if (permissionMode === "bypassPermissions") {
    args.push("--allow-dangerously-skip-permissions");
  }
  if (!input.isolated) {
    const tools =
      input.tools ??
      (input.runtimeMode === "read-only" ? CLAUDE_READ_ONLY_TOOLS : undefined);
    const allowed: string[] = [...(input.allowedTools ?? [])];
    if (
      input.runtimeMode === "read-only" &&
      !allowed.includes(CLAUDE_READ_ONLY_ALLOWED_TOOLS)
    ) {
      allowed.push(CLAUDE_READ_ONLY_ALLOWED_TOOLS);
    }
    if (input.appMcp) {
      const serverName = input.appMcp.name.trim() || "monocode_app";
      args.push(
        "--mcp-config",
        JSON.stringify({
          mcpServers: {
            [serverName]: {
              type: "stdio",
              command: input.appMcp.command,
              args: input.appMcp.args,
              env: input.appMcp.env,
            },
          },
        }),
      );
      if (input.appMcp.autoApprove !== false) {
        const allowEntry = `mcp__${serverName}`;
        if (!allowed.includes(allowEntry)) allowed.push(allowEntry);
      }
    }
    if (tools !== undefined) args.push("--tools", tools);
    if (allowed.length > 0) args.push("--allowedTools", allowed.join(","));
  }
  if (input.resume) args.push("--resume", input.resume);
  if (input.sessionId) args.push("--session-id", input.sessionId);
  if (input.maxTurns) args.push("--max-turns", String(input.maxTurns));
  return args;
}

export function buildControlRequest(
  requestId: string,
  request: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "control_request",
    request_id: requestId,
    request,
  };
}

export function buildControlResponse(
  requestId: string,
  response: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response,
    },
  };
}

export type ClaudeControlResponse = {
  requestId: string;
  ok: boolean;
  payload: Record<string, unknown> | null;
  error?: string;
};

export function parseControlResponse(
  rec: Record<string, unknown>,
): ClaudeControlResponse | null {
  if (stringField(rec, "type") !== "control_response") return null;
  const nested = asRecord(rec.response);
  const requestId =
    stringField(nested, "request_id") ?? stringField(rec, "request_id") ?? "";
  if (!requestId) return null;
  const subtype = stringField(nested, "subtype") ?? "";
  if (subtype === "error") {
    return {
      requestId,
      ok: false,
      payload: null,
      error: stringField(nested, "error") ?? "control request failed",
    };
  }
  if (subtype && subtype !== "success") return null;
  return {
    requestId,
    ok: true,
    payload: asRecord(nested?.response) ?? {},
  };
}

/** Servers from an `mcp_status` reply, skipping rows without a name. */
export function mcpServersFromStatus(
  payload: Record<string, unknown> | null,
): LiveMcpServer[] {
  const rows = Array.isArray(payload?.mcpServers) ? payload.mcpServers : [];
  return rows.flatMap((row) => {
    const rec = asRecord(row);
    const name = stringField(rec, "name");
    const status = stringField(rec, "status");
    if (!name || !status) return [];
    const error = stringField(rec, "error");
    const scope = stringField(rec, "scope");
    return [
      {
        name,
        status,
        ...(error ? { error } : {}),
        ...(scope ? { scope } : {}),
      },
    ];
  });
}

/** Rows from a `list_models` control response, or null if this line is something else. */
export function listModelsFromControlResponse(
  rec: Record<string, unknown>,
  requestId: string,
): unknown[] | null {
  const parsed = parseControlResponse(rec);
  if (!parsed || parsed.requestId !== requestId) return null;
  if (!parsed.ok) return [];
  return Array.isArray(parsed.payload?.models) ? parsed.payload.models : [];
}

/**
 * Commands MonoCode leaves out of the picker: terminal-only chrome, debug
 * plumbing, and what Claude refuses outside the terminal (`/fast`). A raw
 * `/compact` would skip the compaction bookkeeping; MonoCode has its own.
 * A bare `/mcp` opens MonoCode's server picker, so Claude's never runs.
 */
const HIDDEN_CLAUDE_COMMANDS = new Set([
  "compact",
  "mcp",
  "fast",
  "color",
  "focus",
  "heapdump",
  "workflow-launch-exec",
]);

/**
 * Slash commands from an `initialize` reply or a `commands_changed` notice,
 * or null if this line carries no command list.
 */
export function claudeCommandsFromRecord(
  rec: Record<string, unknown>,
): NativeCommand[] | null {
  const type = stringField(rec, "type");
  const rows =
    type === "control_response"
      ? asRecord(asRecord(rec.response)?.response)?.commands
      : type === "system" && stringField(rec, "subtype") === "commands_changed"
        ? rec.commands
        : undefined;
  if (!Array.isArray(rows)) return null;
  const seen = new Set<string>();
  return rows.flatMap((value): NativeCommand[] => {
    const row = asRecord(value);
    const name = stringField(row, "name") ?? "";
    if (
      !name ||
      /[\s/\\]/.test(name) ||
      name.startsWith("__") ||
      HIDDEN_CLAUDE_COMMANDS.has(name) ||
      seen.has(name)
    )
      return [];
    seen.add(name);
    const aliases = Array.isArray(row?.aliases)
      ? row.aliases.filter(
          (alias): alias is string =>
            typeof alias === "string" && !!alias && !/[\s/\\]/.test(alias),
        )
      : [];
    const hint = (stringField(row, "argumentHint") ?? "").trim();
    return [
      {
        name,
        invocation: nativeCommandInvocation("claude", name),
        source: "claude",
        description: stringField(row, "description") ?? "",
        ...(row?.builtin === true ? { origin: "built-in" } : {}),
        ...(aliases.length ? { aliases } : {}),
        ...(hint ? { inputHint: hint } : {}),
      },
    ];
  });
}

export function isClaudeInitMessage(rec: Record<string, unknown>): boolean {
  const type = stringField(rec, "type");
  const subtype = stringField(rec, "subtype");
  return type === "system" && (subtype === "init" || subtype === "initialized");
}

/** Claude's suggestions, filtered to entries represented in `claudeSessionScope`
 *  and scoped to this session. Claude proposes Bash rules for localSettings,
 *  which would outlive the session in the project's .claude/settings.local.json
 *  (for a worktree, the main checkout's). */
export function claudeSessionPermissions(
  suggestions: Record<string, unknown>[] | undefined,
): Record<string, unknown>[] | undefined {
  const scoped: Record<string, unknown>[] = [];
  for (const update of suggestions ?? []) {
    const type = update.type;
    if (
      (type === "addRules" || type === "replaceRules") &&
      update.behavior === "allow"
    ) {
      const rules = (Array.isArray(update.rules) ? update.rules : []).filter(
        (rule) => {
          const record = asRecord(rule);
          return (
            typeof record?.toolName === "string" &&
            record.toolName.trim().length > 0
          );
        },
      );
      if (rules.length === 0) continue;
      scoped.push({ ...update, rules, destination: "session" });
    } else if (
      type === "setMode" &&
      typeof update.mode === "string" &&
      update.mode.trim().length > 0
    ) {
      scoped.push({ ...update, destination: "session" });
    } else if (
      type === "addDirectories" &&
      Array.isArray(update.directories)
    ) {
      const directories = update.directories.filter(
        (directory): directory is string =>
          typeof directory === "string" && directory.trim().length > 0,
      );
      if (directories.length === 0) continue;
      scoped.push({ ...update, directories, destination: "session" });
    }
  }
  return scoped.length ? scoped : undefined;
}

/** What "Allow for this session" allows, in Claude's notation:
 *  `Bash(npm test:*)`, `acceptEdits mode`, `directory /tmp`. */
export function claudeSessionScope(
  suggestions: Record<string, unknown>[] | undefined,
): string[] {
  const scope: string[] = [];
  for (const update of suggestions ?? []) {
    const type = update.type;
    if ((type === "addRules" || type === "replaceRules") && update.behavior === "allow") {
      for (const rule of Array.isArray(update.rules) ? update.rules : []) {
        const record = asRecord(rule);
        const tool =
          typeof record?.toolName === "string" ? record.toolName.trim() : "";
        if (!tool) continue;
        scope.push(
          typeof record?.ruleContent === "string"
            ? `${tool}(${record.ruleContent})`
            : tool,
        );
      }
    } else if (
      type === "setMode" &&
      typeof update.mode === "string" &&
      update.mode.trim().length > 0
    ) {
      scope.push(`${update.mode} mode`);
    } else if (type === "addDirectories" && Array.isArray(update.directories)) {
      for (const directory of update.directories)
        if (typeof directory === "string" && directory.trim().length > 0)
          scope.push(`directory ${directory}`);
    }
  }
  return scope;
}

export function toClaudePermissionResult(
  decision: ApprovalReply,
  input: Record<string, unknown>,
  sessionPermissions?: Record<string, unknown>[],
): Record<string, unknown> {
  if (decision === "session" && sessionPermissions?.length) {
    return {
      behavior: "allow",
      updatedInput: input,
      updatedPermissions: sessionPermissions,
    };
  }
  if (decision === "allow" || decision === "session") {
    return { behavior: "allow", updatedInput: input };
  }
  return {
    behavior: "deny",
    message: "User declined tool execution.",
  };
}

export function parseControlRequest(
  rec: Record<string, unknown>,
): ClaudeControlRequest | null {
  const type = stringField(rec, "type");
  if (type !== "control_request" && type !== "sdk_control_request") {
    return null;
  }
  const nested = asRecord(rec.request);
  const requestId =
    stringField(rec, "request_id") ?? stringField(nested, "request_id") ?? "";
  const subtype =
    stringField(nested, "subtype") ?? stringField(rec, "subtype") ?? "";
  if (!requestId || !subtype) return null;
  const input =
    asRecord(nested?.input) ??
    asRecord(nested?.tool_input) ??
    asRecord(rec.input) ??
    {};
  const suggestions = Array.isArray(nested?.permission_suggestions)
    ? nested.permission_suggestions
    : Array.isArray(rec.permission_suggestions)
      ? rec.permission_suggestions
      : [];
  const permissionSuggestions = suggestions.filter(
    (update): update is Record<string, unknown> =>
      !!update && typeof update === "object" && !Array.isArray(update),
  );
  return {
    requestId,
    subtype,
    toolName: stringField(nested, "tool_name") ?? stringField(rec, "tool_name"),
    ...(permissionSuggestions.length ? { permissionSuggestions } : {}),
    input,
    toolUseId:
      stringField(nested, "tool_use_id") ??
      stringField(nested, "toolUseID") ??
      stringField(rec, "tool_use_id"),
  };
}

export function parseControlCancelId(
  rec: Record<string, unknown>,
): string | undefined {
  if (stringField(rec, "type") !== "control_cancel_request") return undefined;
  return (
    stringField(rec, "request_id") ??
    stringField(asRecord(rec.request), "request_id")
  );
}

export function sessionIdFromMessage(
  rec: Record<string, unknown>,
): string | undefined {
  const type = stringField(rec, "type");
  const subtype = stringField(rec, "subtype");
  if (type === "system" && subtype?.startsWith("hook_")) return undefined;
  // Subagents can carry their own session id. Rebinding the parent to it
  // would drop resume for the conversation the user is actually in.
  const parent = rec.parent_tool_use_id;
  if (typeof parent === "string" && parent.length > 0) return undefined;
  return stringField(rec, "session_id");
}

/**
 * Claude Code pings `system/status` for every request lifecycle step
 * ("requesting", "responding", …). Codex and opencode only emit status text for
 * notable events — retries, warnings, compaction — so drop the lifecycle chatter
 * here and keep the transcript comparable across harnesses.
 */
const LIFECYCLE_STATUSES = new Set([
  "requesting",
  "request",
  "responding",
  "response",
  "streaming",
  "thinking",
  "working",
  "running",
  "pending",
  "queued",
  "waiting",
  "in_progress",
  "tool_use",
  "idle",
  "done",
  "completed",
  "status",
  "compact",
]);

export function statusTextFromSystem(
  rec: Record<string, unknown>,
): string | undefined {
  if (stringField(rec, "type") !== "system") return undefined;
  const subtype = stringField(rec, "subtype") ?? "";
  const compact = subtype.startsWith("compact");
  if (subtype !== "status" && !compact) return undefined;
  // Prose lives in `message`; `status` carries the bare lifecycle token.
  const text = (stringField(rec, "message") ?? "").trim();
  const notable =
    text && !LIFECYCLE_STATUSES.has(text.toLowerCase().replace(/[\s.…]+$/, ""));
  if (notable) return text;
  // Compaction is worth one row even when the CLI sends no prose with it.
  return compact ? "Compacted context" : undefined;
}

export function turnStatusFromResult(rec: Record<string, unknown>): {
  status: "completed" | "failed" | "interrupted" | "cancelled";
  error?: string;
} {
  const subtype = stringField(rec, "subtype") ?? "";
  if (subtype === "success") return { status: "completed" };
  const errors = Array.isArray(rec.errors)
    ? rec.errors.filter((item): item is string => typeof item === "string")
    : [];
  const joined = errors.join(" ").toLowerCase();
  const terminal = stringField(rec, "terminal_reason") ?? "";
  if (
    terminal === "aborted_tools" ||
    terminal === "aborted_streaming" ||
    joined.includes("interrupt")
  ) {
    return { status: "interrupted" };
  }
  if (joined.includes("cancel")) return { status: "cancelled" };
  const error = errors.find((item) => !item.startsWith("[ede_diagnostic]"));
  return { status: "failed", error: error ?? "Claude turn failed." };
}

/**
 * Extract a refused usage-limit window from a `rate_limit_info` / `quotaLimits`
 * record. Returns `null` once requests are allowed again, while extra usage is
 * paying for them and the turn goes on, or when only the extra-usage pool is
 * refused: fast mode bills to it, and Claude Code drops to standard speed and
 * goes on under the plan.
 */
export function usageLimitFromRateLimitInfo(
  info: Record<string, unknown> | null,
): { resetsAt?: number } | null {
  if (stringField(info, "status") !== "rejected") return null;
  if (info?.isUsingOverage === true) return null;
  if (stringField(info, "rateLimitType") === "overage") return null;
  const resetsAt = parseResetTimestamp(info?.resetsAt);
  return resetsAt != null ? { resetsAt } : {};
}

export function usageLimitFromRateLimitEvent(
  rec: Record<string, unknown>,
): { resetsAt?: number } | null {
  return usageLimitFromRateLimitInfo(asRecord(rec.rate_limit_info));
}

/** Extract embedded rate-limit info from an assistant or result error frame. */
export function embeddedClaudeRateLimit(
  rec: Record<string, unknown>,
): { resetsAt?: number } | null {
  const info =
    asRecord(rec.rate_limit_info) ??
    asRecord(rec.quotaLimits) ??
    asRecord(asRecord(rec.apiErrorParams)?.rate_limit_info);
  return usageLimitFromRateLimitInfo(info);
}

// "hit your limit", "hit your session limit", "hit your weekly limit", ...
const USAGE_LIMIT_TEXT = /hit your (?:[\w-]+ )?limit|usage limit reached/i;

function isClaudeUsageLimitText(text: string): boolean {
  return USAGE_LIMIT_TEXT.test(text) || usageLimitFromError(text) !== undefined;
}

/**
 * Inspect `rec.error` on an `assistant` frame (matching Rust `provider.rs` +
 * `limits.rs`). Returns the error string and, when it represents a usage/rate
 * limit, the extracted reset window (or `{}` when unknown).
 */
export function usageLimitFromAssistantError(
  rec: Record<string, unknown>,
): { error: string; usageLimit?: { resetsAt?: number } } | null {
  const errObj = asRecord(rec.error);
  const error =
    stringField(rec, "error") ??
    stringField(errObj, "message") ??
    stringField(errObj, "type") ??
    stringField(errObj, "code");
  if (!error) return null;
  const embedded = embeddedClaudeRateLimit(rec);
  if (embedded) return { error, usageLimit: embedded };
  const errors = Array.isArray(rec.errors)
    ? rec.errors.filter((item): item is string => typeof item === "string")
    : [];
  const candidates = [
    error,
    ...(stringField(errObj, "type") ? [stringField(errObj, "type")!] : []),
    ...(stringField(errObj, "code") ? [stringField(errObj, "code")!] : []),
    ...errors,
    ...assistantTextBlocks(rec),
  ];
  if (candidates.some(isClaudeUsageLimitText)) {
    return { error, usageLimit: {} };
  }
  return { error };
}

/**
 * Claude also ends a limited turn with the limit as its error text. This is
 * the only signal on a turn that hits a limit already reported: Claude sends
 * `rate_limit_event` when the window's status changes, not on every refusal.
 */
export function isUsageLimitResult(rec: Record<string, unknown>): boolean {
  if (rec.is_error !== true) return false;
  if (embeddedClaudeRateLimit(rec)) return true;
  const errors = Array.isArray(rec.errors)
    ? rec.errors.filter((item): item is string => typeof item === "string")
    : [];
  return [stringField(rec, "result") ?? "", ...errors].some(
    isClaudeUsageLimitText,
  );
}

export function streamDeltaFromEvent(
  rec: Record<string, unknown>,
): { kind: "assistant" | "reasoning"; text: string } | null {
  const event = asRecord(rec.event);
  if (!event || stringField(event, "type") !== "content_block_delta") {
    return null;
  }
  const delta = asRecord(event.delta);
  const deltaType = stringField(delta, "type") ?? "";
  if (deltaType === "text_delta") {
    const text = streamTextDelta(delta?.text);
    return text ? { kind: "assistant", text } : null;
  }
  if (deltaType === "thinking_delta") {
    const text = streamTextDelta(delta?.thinking);
    return text ? { kind: "reasoning", text } : null;
  }
  return null;
}

export function toolStartFromEvent(rec: Record<string, unknown>): {
  index: number;
  id: string;
  name: string;
  input: Record<string, unknown>;
} | null {
  const event = asRecord(rec.event);
  if (!event || stringField(event, "type") !== "content_block_start") {
    return null;
  }
  const block = asRecord(event.content_block);
  if (!block) return null;
  const blockType = stringField(block, "type") ?? "";
  if (
    blockType !== "tool_use" &&
    blockType !== "server_tool_use" &&
    blockType !== "mcp_tool_use"
  ) {
    return null;
  }
  const id = stringField(block, "id");
  const name = stringField(block, "name");
  if (!id || !name) return null;
  const index = typeof event.index === "number" ? event.index : -1;
  return {
    index,
    id,
    name,
    input: asRecord(block.input) ?? {},
  };
}

export function inputJsonDeltaFromEvent(
  rec: Record<string, unknown>,
): { index: number; partial: string } | null {
  const event = asRecord(rec.event);
  if (!event || stringField(event, "type") !== "content_block_delta") {
    return null;
  }
  const delta = asRecord(event.delta);
  if (stringField(delta, "type") !== "input_json_delta") return null;
  const partial =
    typeof delta?.partial_json === "string" ? delta.partial_json : "";
  if (!partial) return null;
  const index = typeof event.index === "number" ? event.index : -1;
  return { index, partial };
}

export function isSubagentMessage(rec: Record<string, unknown>): boolean {
  const parent = rec.parent_tool_use_id;
  return typeof parent === "string" && parent.length > 0;
}

/**
 * On resume, the CLI re-reports every background task the session started
 * that it considers unfinished — even ones already stopped and reported —
 * and answers each with an empty, zero-turn result. That result belongs to
 * no turn, so it must not end the one MonoCode is waiting on.
 */
export function isReplayedTaskNotificationResult(
  rec: Record<string, unknown>,
): boolean {
  return (
    stringField(asRecord(rec.origin), "kind") === "task-notification" &&
    rec.num_turns === 0
  );
}

export function isAgentTaskType(taskType: string | undefined): boolean {
  const key = (taskType ?? "").toLowerCase();
  return key === "local_agent" || key === "remote_agent";
}

/**
 * A Workflow run: a script Claude runs in the background. It is one task, but
 * the agents it starts are not tasks of their own.
 */
export function isWorkflowTaskType(taskType: string | undefined): boolean {
  return (taskType ?? "").toLowerCase() === "local_workflow";
}

export function isWorkflowToolName(name: string): boolean {
  return name.trim().toLowerCase() === "workflow";
}

export type ClaudeAgentTaskStarted = {
  taskId: string;
  toolUseId?: string;
  description: string;
  taskType: string;
  backgrounded: boolean;
  ambient: boolean;
  /** The brief the parent wrote for the run. */
  prompt?: string;
  subagentType?: string;
};

/** Claude's running count for a task: the window's size, calls and time. */
export type ClaudeTaskUsage = {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
};

function taskUsage(value: unknown): ClaudeTaskUsage | undefined {
  const usage = asRecord(value);
  if (!usage) return undefined;
  const pick = (key: string) => {
    const number = usage[key];
    return typeof number === "number" && Number.isFinite(number) && number >= 0
      ? number
      : undefined;
  };
  const totalTokens = pick("total_tokens");
  const toolUses = pick("tool_uses");
  const durationMs = pick("duration_ms");
  if (totalTokens === undefined && toolUses === undefined) return undefined;
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(toolUses !== undefined ? { toolUses } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

export function parseTaskStarted(
  rec: Record<string, unknown>,
): ClaudeAgentTaskStarted | null {
  if (
    stringField(rec, "type") !== "system" ||
    stringField(rec, "subtype") !== "task_started"
  ) {
    return null;
  }
  const taskId = stringField(rec, "task_id");
  if (!taskId) return null;
  return {
    taskId,
    toolUseId: stringField(rec, "tool_use_id"),
    description: stringField(rec, "description") ?? "Subagent",
    taskType: stringField(rec, "task_type") ?? "",
    backgrounded: rec.is_backgrounded === true,
    ambient: rec.ambient === true,
    ...(stringField(rec, "prompt")
      ? { prompt: stringField(rec, "prompt") }
      : {}),
    ...(stringField(rec, "subagent_type")
      ? { subagentType: stringField(rec, "subagent_type") }
      : {}),
  };
}

export type ClaudeAgentTaskProgress = {
  taskId: string;
  toolUseId?: string;
  description: string;
  subagentType?: string;
  lastToolName?: string;
  summary?: string;
  usage?: ClaudeTaskUsage;
  /**
   * A workflow's agents, when the task is a workflow. Claude sends the whole
   * list when one of them starts or ends, and now and then while they work;
   * the progress in between leaves it out.
   */
  workflowAgents?: ClaudeWorkflowAgent[];
};

/**
 * One of a workflow's agents as its progress lists it. Claude passes the list
 * on as it keeps it, so these keys are camelCase where the event's are not.
 */
export type ClaudeWorkflowAgent = {
  /** Its place among the script's agent calls, which a retry keeps. */
  index: number;
  label: string;
  phase?: string;
  /** Set once the agent has started; its transcript is named after it. */
  agentId?: string;
  agentType?: string;
  /** "start", "progress", "done" or "error". A queued agent is "start" too. */
  state: string;
  startedAt?: number;
  toolCalls?: number;
  durationMs?: number;
  error?: string;
  /** The user skipped it in Claude Code; it did not fail on its own. */
  skipped: boolean;
  resultPreview?: string;
  promptPreview?: string;
};

export function parseTaskProgress(
  rec: Record<string, unknown>,
): ClaudeAgentTaskProgress | null {
  if (
    stringField(rec, "type") !== "system" ||
    stringField(rec, "subtype") !== "task_progress"
  ) {
    return null;
  }
  const taskId = stringField(rec, "task_id");
  if (!taskId) return null;
  const agents = workflowAgents(rec.workflow_progress);
  return {
    taskId,
    toolUseId: stringField(rec, "tool_use_id"),
    description: stringField(rec, "description") ?? "Subagent",
    subagentType: stringField(rec, "subagent_type"),
    lastToolName: stringField(rec, "last_tool_name"),
    summary: stringField(rec, "summary"),
    usage: taskUsage(rec.usage),
    ...(agents ? { workflowAgents: agents } : {}),
  };
}

/** The agents in a workflow's progress list, without its phases and logs. */
function workflowAgents(value: unknown): ClaudeWorkflowAgent[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item): ClaudeWorkflowAgent[] => {
    const entry = asRecord(item);
    if (!entry || stringField(entry, "type") !== "workflow_agent") return [];
    const index = count(entry.index);
    const state = stringField(entry, "state");
    if (index === undefined || !state) return [];
    const text = (key: string) => {
      const value = stringField(entry, key);
      return value ? { [key]: value } : {};
    };
    const number = (key: string) => {
      const value = count(entry[key]);
      return value !== undefined ? { [key]: value } : {};
    };
    const phase = stringField(entry, "phaseTitle");
    return [
      {
        index,
        label: stringField(entry, "label") ?? `Agent ${index}`,
        ...(phase ? { phase } : {}),
        ...text("agentId"),
        ...text("agentType"),
        state,
        ...number("startedAt"),
        ...number("toolCalls"),
        ...number("durationMs"),
        ...text("error"),
        skipped: entry.skipped === true,
        ...text("resultPreview"),
        ...text("promptPreview"),
      },
    ];
  });
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export type ClaudeAgentTaskUpdated = {
  taskId: string;
  status?: string;
  description?: string;
  error?: string;
  backgrounded?: boolean;
};

export function parseTaskUpdated(
  rec: Record<string, unknown>,
): ClaudeAgentTaskUpdated | null {
  if (
    stringField(rec, "type") !== "system" ||
    stringField(rec, "subtype") !== "task_updated"
  ) {
    return null;
  }
  const taskId = stringField(rec, "task_id");
  const patch = asRecord(rec.patch) ?? {};
  if (!taskId) return null;
  const backgrounded =
    patch.is_backgrounded === true
      ? true
      : patch.is_backgrounded === false
        ? false
        : undefined;
  return {
    taskId,
    status: stringField(patch, "status"),
    description: stringField(patch, "description"),
    error: stringField(patch, "error"),
    ...(backgrounded !== undefined ? { backgrounded } : {}),
  };
}

export type ClaudeAgentTaskNotification = {
  taskId: string;
  toolUseId?: string;
  status: string;
  summary: string;
  ambient: boolean;
  /** Where the task wrote its output; a subagent's is its transcript. */
  outputFile?: string;
  usage?: ClaudeTaskUsage;
};

export function parseTaskNotification(
  rec: Record<string, unknown>,
): ClaudeAgentTaskNotification | null {
  if (
    stringField(rec, "type") !== "system" ||
    stringField(rec, "subtype") !== "task_notification"
  ) {
    return null;
  }
  const taskId = stringField(rec, "task_id");
  if (!taskId) return null;
  return {
    taskId,
    toolUseId: stringField(rec, "tool_use_id"),
    status: stringField(rec, "status") ?? "completed",
    summary: stringField(rec, "summary") ?? "",
    ambient: rec.ambient === true,
    ...(stringField(rec, "output_file")
      ? { outputFile: stringField(rec, "output_file") }
      : {}),
    usage: taskUsage(rec.usage),
  };
}

/**
 * What the Agent tool's own result says about the run it launched: the
 * agent's id and, for a run sent to the background, the file it writes to.
 */
export function agentLaunchFromToolResult(
  rec: Record<string, unknown>,
): { agentId?: string; outputFile?: string; prompt?: string } | undefined {
  const result = asRecord(rec.tool_use_result) ?? asRecord(rec.toolUseResult);
  if (!result) return undefined;
  const agentId = stringField(result, "agentId");
  const outputFile = stringField(result, "outputFile");
  const prompt = stringField(result, "prompt");
  if (!agentId && !outputFile) return undefined;
  return {
    ...(agentId ? { agentId } : {}),
    ...(outputFile ? { outputFile } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

/**
 * What the Workflow tool's own result says about the run it started: its task,
 * and the folder each of its agents writes its transcript to. A script that
 * failed to compile reports a task but no folder; it never runs.
 */
export function workflowLaunchFromToolResult(
  rec: Record<string, unknown>,
): { taskId?: string; transcriptDir?: string } | undefined {
  const result = asRecord(rec.tool_use_result) ?? asRecord(rec.toolUseResult);
  if (!result || !isWorkflowTaskType(stringField(result, "taskType"))) {
    return undefined;
  }
  const taskId = stringField(result, "taskId");
  const transcriptDir = stringField(result, "transcriptDir");
  return {
    ...(taskId ? { taskId } : {}),
    ...(transcriptDir ? { transcriptDir } : {}),
  };
}

/** The context window Claude reported for each model in a turn result. */
export function modelWindowsFromResult(
  rec: Record<string, unknown>,
): Array<[model: string, window: number]> {
  const modelUsage = asRecord(rec.modelUsage);
  return Object.entries(modelUsage ?? {}).flatMap(([model, entry]) => {
    const window = numberField(asRecord(entry), "contextWindow");
    return window > 0 ? [[model, window] as [string, number]] : [];
  });
}

export type ClaudeBackgroundTask = {
  taskId: string;
  taskType: string;
  description: string;
};

/** Every task Claude is running for the session: subagents, shells, monitors. */
export function parseBackgroundTasks(
  rec: Record<string, unknown>,
): ClaudeBackgroundTask[] | null {
  if (
    stringField(rec, "type") !== "system" ||
    stringField(rec, "subtype") !== "background_tasks_changed"
  ) {
    return null;
  }
  const tasks = Array.isArray(rec.tasks) ? rec.tasks : [];
  return tasks.flatMap((item) => {
    const row = asRecord(item);
    if (!row || row.ambient === true) return [];
    const taskId = stringField(row, "task_id");
    const taskType = stringField(row, "task_type") ?? "";
    if (!taskId) return [];
    return [
      {
        taskId,
        taskType,
        description: stringField(row, "description") ?? "Subagent",
      },
    ];
  });
}

export type ClaudeToolProgress = {
  toolUseId: string;
  parentToolUseId?: string;
  toolName?: string;
  subagentType?: string;
};

// Claude Code pings every 30s while a tool runs, under the id
// `<tool_use_id>-heartbeat-<n>`. A ping names no new call, so it must not
// become a step: each one would show up as a stray "Subagent" row.
const HEARTBEAT_ID = /-heartbeat-\d+$/;

export function parseToolProgress(
  rec: Record<string, unknown>,
): ClaudeToolProgress | null {
  if (stringField(rec, "type") !== "tool_progress") return null;
  const toolUseId = stringField(rec, "tool_use_id");
  if (!toolUseId) return null;
  if (rec.heartbeat === true || HEARTBEAT_ID.test(toolUseId)) return null;
  const parent = stringField(rec, "parent_tool_use_id");
  return {
    toolUseId,
    ...(parent ? { parentToolUseId: parent } : {}),
    toolName: stringField(rec, "tool_name"),
    subagentType: stringField(rec, "subagent_type"),
  };
}

export function isTerminalAgentTaskStatus(status: string | undefined): boolean {
  const key = (status ?? "").toLowerCase();
  return (
    key === "completed" ||
    key === "failed" ||
    key === "killed" ||
    key === "stopped"
  );
}

export function assistantTextBlocks(rec: Record<string, unknown>): string[] {
  const message = asRecord(rec.message);
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const row = asRecord(block);
    if (stringField(row, "type") !== "text") return [];
    const text = typeof row?.text === "string" ? row.text : "";
    return text ? [text] : [];
  });
}

/** Reasoning a message carries, used to mirror a subagent's thinking. */
export function assistantThinkingBlocks(rec: Record<string, unknown>): string[] {
  const message = asRecord(rec.message);
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const row = asRecord(block);
    if (stringField(row, "type") !== "thinking") return [];
    const text = typeof row?.thinking === "string" ? row.thinking : "";
    return text ? [text] : [];
  });
}

/** Provider id of an assistant message, for keying steps mirrored from it. */
export function assistantMessageId(
  rec: Record<string, unknown>,
): string | undefined {
  return stringField(asRecord(rec.message), "id");
}

export function assistantToolUses(rec: Record<string, unknown>): Array<{
  id: string;
  name: string;
  input: Record<string, unknown>;
}> {
  const message = asRecord(rec.message);
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const row = asRecord(block);
    if (!row || stringField(row, "type") !== "tool_use") return [];
    const id = stringField(row, "id");
    const name = stringField(row, "name");
    if (!id || !name) return [];
    return [{ id, name, input: asRecord(row.input) ?? {} }];
  });
}

export function toolResultsFromUserMessage(
  rec: Record<string, unknown>,
): Array<{
  toolUseId: string;
  isError: boolean;
  text: string;
}> {
  const message = asRecord(rec.message);
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const row = asRecord(block);
    if (!row || stringField(row, "type") !== "tool_result") return [];
    const toolUseId = stringField(row, "tool_use_id");
    if (!toolUseId) return [];
    const text = toolResultText(row.content);
    return [
      {
        toolUseId,
        isError: row.is_error === true,
        text,
      },
    ];
  });
}

function toolResultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((block) => {
      if (typeof block === "string") return [block];
      const row = asRecord(block);
      if (
        stringField(row, "type") === "text" &&
        typeof row?.text === "string"
      ) {
        return [row.text];
      }
      return [];
    })
    .join("");
}

export function extractExitPlanModePlan(value: unknown): string | undefined {
  const rec = asRecord(value);
  const plan = stringField(rec, "plan");
  return plan;
}

export function extractAskUserQuestionTitle(
  input: Record<string, unknown>,
): string {
  return questionPromptTitle(questionsFromUnknown(input)) || "Claude question";
}

export function askUserQuestionAllowInput(
  input: Record<string, unknown>,
  reply?: UserQuestionReply,
): Record<string, unknown> {
  const questions = questionsFromUnknown(input);
  const answers: Record<string, string> = {};
  if (reply?.kind === "answered") {
    for (const question of questions) {
      const labels = selectedAnswerLabels(question, reply);
      if (labels.length === 0) continue;
      answers[question.prompt] = question.multiSelect
        ? labels.join(", ")
        : (labels[0] ?? "");
    }
  }
  return { questions: input.questions, answers };
}

export function tryParseJsonRecord(
  value: string,
): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(value)) ?? undefined;
  } catch {
    return undefined;
  }
}

export function taskListFromTodos(
  input: Record<string, unknown>,
): TaskListItem[] | null {
  return taskListFromToolInput("TodoWrite", input);
}

export function isTodoTool(toolName: string): boolean {
  return isTaskListToolName(toolName);
}

/**
 * Newer Claude Code builds replace TodoWrite with incremental task tools:
 * TaskCreate adds one item and TaskUpdate changes one item by id.
 */
export function isClaudeTaskTool(toolName: string): boolean {
  return ["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"].includes(
    toolName.trim(),
  );
}

/**
 * Fold one successful TaskCreate/TaskUpdate call into the session's task map.
 * Returns true when the visible list changed. TaskCreate only learns its id
 * from the result text ("Task #3 created successfully: ...").
 */
export function applyClaudeTaskTool(
  tasks: Map<string, TaskListItem>,
  toolName: string,
  input: Record<string, unknown>,
  resultText: string,
): boolean {
  const name = toolName.trim();
  if (name === "TaskCreate") {
    const text = [input.subject, input.activeForm, input.description]
      .find(
        (value): value is string =>
          typeof value === "string" && !!value.trim(),
      )
      ?.trim();
    const id = resultText.match(/Task #([^\s:]+)/)?.[1];
    if (!text || !id) return false;
    tasks.set(id, { id, text, status: "pending" });
    return true;
  }
  if (name === "TaskUpdate") {
    const rawId = input.taskId;
    const id =
      typeof rawId === "number" && Number.isFinite(rawId)
        ? String(rawId)
        : typeof rawId === "string"
          ? rawId.trim().replace(/^#/, "")
          : "";
    const current = id ? tasks.get(id) : undefined;
    if (!current) return false;
    const status = stringField(input, "status")?.trim().toLowerCase();
    if (status === "deleted") {
      tasks.delete(id);
      return true;
    }
    const subject = stringField(input, "subject")?.trim();
    tasks.set(id, {
      ...current,
      ...(subject ? { text: subject } : {}),
      ...(status ? { status: normalizeTaskListStatus(status) } : {}),
    });
    return true;
  }
  return false;
}

export function toolKindFromName(toolName: string): string {
  const normalized = toolName.toLowerCase();
  if (isTodoTool(toolName) || isClaudeTaskTool(toolName)) return "tasks";
  if (
    normalized.includes("bash") ||
    normalized.includes("command") ||
    normalized.includes("shell") ||
    normalized.includes("terminal")
  ) {
    return "execute";
  }
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("patch") ||
    normalized.includes("replace") ||
    normalized.includes("multiedit")
  ) {
    return "edit";
  }
  if (normalized === "read" || normalized.includes("read")) return "read";
  if (
    normalized.includes("grep") ||
    normalized.includes("glob") ||
    normalized.includes("search") ||
    normalized.includes("websearch")
  ) {
    return "search";
  }
  if (normalized === "skill" || normalized === "skills") return "skill";
  if (isAgentToolName(toolName)) return "agent";
  return toolName;
}

export function toolTitle(
  name: string,
  input: Record<string, unknown>,
): string {
  return titleFromToolInput(name, toolKindFromName(name), input);
}

export function previewFromTool(
  name: string,
  input: Record<string, unknown>,
  output?: string,
): ToolPreview | undefined {
  const kind = toolKindFromName(name);
  return extractToolPreview(
    {
      title: name,
      name,
      kind,
      input,
      rawInput: input,
      content: output,
    },
    {
      title: name,
      name,
      kind,
      rawInput: input,
    },
  );
}

export function summarizeToolRequest(
  toolName: string,
  input: Record<string, unknown>,
): string {
  const command = stringField(input, "command") ?? stringField(input, "cmd");
  if (command) return `${toolName}: ${command.slice(0, 400)}`;
  const description = stringField(input, "description");
  if (description) return description;
  try {
    const serialized = JSON.stringify(input);
    if (serialized.length <= 400) return `${toolName}: ${serialized}`;
    return `${toolName}: ${serialized.slice(0, 397)}...`;
  } catch {
    return toolName;
  }
}

function claudeAppMcpKey(appMcp: AppMcpServerSpec | undefined): string {
  if (!appMcp) return "";
  const env = Object.entries(appMcp.env).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({
    name: appMcp.name.trim() || "monocode_app",
    command: appMcp.command,
    args: appMcp.args,
    autoApprove: appMcp.autoApprove !== false,
    env,
  });
}

export function claudeSettingsKey(input: {
  model: string;
  effort?: string;
  fast?: string;
  thinking?: string;
  context?: string;
  runtimeMode: RuntimeMode;
  hooks?: boolean;
  appMcp?: AppMcpServerSpec;
}): string {
  return [
    input.model,
    input.effort ?? "",
    input.fast ?? "",
    input.thinking ?? "",
    input.context ?? "",
    input.runtimeMode,
    input.hooks === false ? "nohooks" : "hooks",
    ...(input.appMcp ? [claudeAppMcpKey(input.appMcp)] : []),
  ].join("|");
}

function numberField(
  rec: Record<string, unknown> | null | undefined,
  key: string,
): number {
  const value = rec?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Tokens occupying the window for one request.
 *
 * Cached reads still take up window space, so they count the same as fresh
 * input; output counts because it carries into the next request.
 */
function contextUsedFromUsage(usage: Record<string, unknown> | null): number {
  if (!usage) return 0;
  return (
    numberField(usage, "input_tokens") +
    numberField(usage, "cache_creation_input_tokens") +
    numberField(usage, "cache_read_input_tokens") +
    numberField(usage, "output_tokens")
  );
}

/** Aggregate token accounting for the completed Claude turn. */
export function turnMetricsFromResult(
  rec: Record<string, unknown>,
): TurnMetrics | undefined {
  const usage = asRecord(rec.usage);
  if (!usage) return undefined;
  const inputTokens = numberField(usage, "input_tokens");
  const outputTokens = numberField(usage, "output_tokens");
  const cacheReadTokens = numberField(usage, "cache_read_input_tokens");
  const cacheWriteTokens = numberField(usage, "cache_creation_input_tokens");
  const cacheReported =
    "cache_read_input_tokens" in usage ||
    "cache_creation_input_tokens" in usage;
  const cacheableInput = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (!inputTokens && !outputTokens && !cacheableInput) return undefined;
  const cacheTtlSeconds = cacheTtlFromUsage(usage);
  return {
    ...(inputTokens ? { inputTokens } : {}),
    ...(outputTokens ? { outputTokens } : {}),
    ...(cacheReadTokens ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
    ...(cacheReported && cacheableInput
      ? { cacheHitPercent: (cacheReadTokens / cacheableInput) * 100 }
      : {}),
    ...(cacheTtlSeconds ? { cacheTtlSeconds } : {}),
  };
}

/**
 * Lifetime of the prompt cache the turn wrote, from the 5m/1h write split.
 *
 * Claude Code writes the conversation to the 1h cache on subscription plans
 * and its side calls to the 5m one, so the longer tier wins when both appear.
 * A turn that wrote nothing says nothing about the tier.
 */
function cacheTtlFromUsage(usage: Record<string, unknown>): number | undefined {
  const creation = asRecord(usage.cache_creation);
  if (numberField(creation, "ephemeral_1h_input_tokens") > 0) return 3600;
  if (numberField(creation, "ephemeral_5m_input_tokens") > 0) return 300;
  return undefined;
}

/**
 * Context level from an `assistant` message. Callers must skip subagent
 * messages — subagents run their own window and would make the reading jump.
 */
export function contextUsedFromAssistant(
  rec: Record<string, unknown>,
): number | undefined {
  const usage = asRecord(asRecord(rec.message)?.usage);
  if (!usage) return undefined;
  const used = contextUsedFromUsage(usage);
  return used > 0 ? used : undefined;
}

/**
 * Context level and window from a turn `result`.
 *
 * `usage` at the top level sums every iteration of the turn, so the last entry
 * of `usage.iterations` is what actually sits in the window. `modelUsage`
 * carries the window itself, which is why we let the CLI tell us rather than
 * keeping a model table in sync.
 */
export function contextFromResult(
  rec: Record<string, unknown>,
): { used?: number; window?: number } | undefined {
  const usage = asRecord(rec.usage);
  const iterations = Array.isArray(usage?.iterations) ? usage.iterations : [];
  const last = asRecord(iterations[iterations.length - 1]);
  const used = contextUsedFromUsage(last ?? usage);

  let window: number | undefined;
  const modelUsage = asRecord(rec.modelUsage);
  for (const entry of Object.values(modelUsage ?? {})) {
    const contextWindow = numberField(asRecord(entry), "contextWindow");
    if (contextWindow > 0) {
      window = Math.max(window ?? 0, contextWindow);
    }
  }

  if (!used && !window) return undefined;
  return { used: used > 0 ? used : undefined, window };
}

/**
 * Context level and window from a `get_context_usage` reply.
 *
 * Claude only puts the window on a turn `result`, so a new session would show
 * no gauge for its whole first turn. Asking up front fills that gap, and it is
 * still the CLI's own number: the same model can run a 200k or a 1M window
 * depending on the account.
 */
export function contextFromUsageReply(
  payload: Record<string, unknown> | null,
): { used?: number; window: number } | undefined {
  const window = numberField(payload, "maxTokens");
  if (window <= 0) return undefined;
  const used = numberField(payload, "totalTokens");
  return used > 0 ? { used, window } : { window };
}
