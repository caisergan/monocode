/**
 * Shared browser-safe policy for MonoCode's `monocode_app` MCP tool.
 *
 * Matches Rust `crates/monocode-core/src/mono/bridge.rs::is_read_only_app_action`,
 * `crates/monocode-core/src/tool/presentation.rs::app_tool`, and
 * `crates/monocode-core/src/provider/acp.rs` so host orchestration, Claude,
 * and every ACP provider share one source of truth.
 */

/** App actions that only inspect state (allowed in `/plan` and `read-only` turns). */
export const READ_ONLY_APP_ACTIONS: ReadonlySet<string> = new Set([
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

/** Whether an app action only inspects state. */
export function isReadOnlyAppAction(action: unknown): boolean {
  return typeof action === "string" && READ_ONLY_APP_ACTIONS.has(action.trim());
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether a tool name or title identifies the active `appMcpName` MCP `app` tool
 * across naming conventions (`mcp__<name>__*`, `mcp_<name>_app`, `Run mcp_<name>_app`,
 * `<name>/app`, `<name>:app`, `<name>__app`, `<name>.app`, or title with `<name>` + `app`).
 */
export function isAppMcpToolName(
  name: unknown,
  appMcpName: string | undefined,
): boolean {
  const mcp = appMcpName?.trim().toLowerCase();
  if (!mcp || typeof name !== "string") return false;
  let normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith("run ")) {
    normalized = normalized.slice(4).trim();
  }
  if (normalized.startsWith(`mcp__${mcp}__`)) return true;
  if (normalized === `mcp_${mcp}_app`) return true;

  for (const sep of ["__", ":", ".", "/"]) {
    const idx = normalized.lastIndexOf(sep);
    if (idx === -1) continue;
    const server = normalized.slice(0, idx).trim();
    const tool = normalized.slice(idx + sep.length).trim();
    if (
      server.includes(mcp) &&
      (tool === "app" || tool.startsWith("app ") || tool.startsWith("app("))
    ) {
      return true;
    }
  }

  const mcpAndApp = new RegExp(
    `(?:^|[\\s(:./_-])${escapeRegExp(mcp)}[\\s():./_-]+(?:tool\\s+)?app\\)?$`,
  );
  return mcpAndApp.test(normalized);
}

function actionFromInput(raw: unknown): string | undefined {
  const rec = asRecord(raw);
  if (rec) {
    return typeof rec.action === "string" ? rec.action : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = asRecord(JSON.parse(trimmed));
        if (parsed && typeof parsed.action === "string") {
          return parsed.action;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Whether an ACP `session/request_permission` payload targets the session's
 * active `monocode_app` MCP server (regardless of whether the action is read-only).
 */
export function isAcpAppPermission(
  params: unknown,
  appMcpName: string | undefined,
  fallback?: { toolName?: string; title?: string },
): boolean {
  const mcp = appMcpName?.trim();
  if (!mcp) return false;

  const rec = asRecord(params);
  const subject = asRecord(rec?.subject);
  const tool =
    asRecord(rec?.toolCall) ??
    asRecord(rec?.tool_call) ??
    asRecord(subject?.toolCall) ??
    asRecord(subject?.tool_call) ??
    subject ??
    rec;
  const toolMeta = asRecord(tool?._meta) ?? asRecord(tool?.meta);

  const candidates = [
    tool?.name,
    tool?.title,
    tool?.toolName,
    tool?.tool_name,
    toolMeta?.toolName,
    toolMeta?.tool_name,
    subject?.name,
    subject?.title,
    rec?.name,
    rec?.title,
    fallback?.toolName,
    fallback?.title,
  ];
  return candidates.some((candidate) => isAppMcpToolName(candidate, mcp));
}

/**
 * Whether an ACP `session/request_permission` payload is a read-only call to
 * the session's active `monocode_app` MCP server.
 */
export function isReadOnlyAcpAppPermission(
  params: unknown,
  appMcpName: string | undefined,
  fallback?: { toolName?: string; title?: string; rawInput?: unknown },
): boolean {
  if (!isAcpAppPermission(params, appMcpName, fallback)) return false;

  const rec = asRecord(params);
  const subject = asRecord(rec?.subject);
  const tool =
    asRecord(rec?.toolCall) ??
    asRecord(rec?.tool_call) ??
    asRecord(subject?.toolCall) ??
    asRecord(subject?.tool_call) ??
    subject ??
    rec;

  const inputCandidates = [
    tool?.rawInput,
    tool?.raw_input,
    tool?.input,
    tool?.args,
    tool?.arguments,
    subject?.rawInput,
    subject?.raw_input,
    subject?.input,
    subject?.args,
    rec?.rawInput,
    rec?.raw_input,
    rec?.input,
    rec?.args,
    fallback?.rawInput,
  ];
  for (const candidate of inputCandidates) {
    const action = actionFromInput(candidate);
    if (action !== undefined) {
      return isReadOnlyAppAction(action);
    }
  }
  return false;
}

/**
 * Pick a one-time allow option from an ACP `session/request_permission` offer.
 * Never selects `allow_always` / `allow-always` so approving a read-only
 * `monocode_app` call cannot grant standing permission for mutating actions.
 */
export function oneTimeAcpAllowOptionId(
  optionIds: string[],
  optionKinds: Record<string, string> = {},
): string | null {
  const byKind = optionIds.find((id) => optionKinds[id] === "allow_once");
  if (byKind) return byKind;
  for (const preferred of ["allow-once", "allow_once", "allow"]) {
    const match = optionIds.find((id) => {
      const kind = optionKinds[id];
      if (kind && kind !== "allow_once") return false;
      const lower = id.toLowerCase();
      if (lower.includes("always")) return false;
      return (
        lower === preferred ||
        (preferred !== "allow" && lower.includes(preferred))
      );
    });
    if (match) return match;
  }
  return null;
}
