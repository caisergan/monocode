import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { hostname, homedir } from "node:os";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  HOST_APP_ACCESS_CAPABILITY,
  HOST_HANDOFF_CAPABILITY,
  HOST_ORCHESTRATION_CAPABILITY,
  HOST_PROTOCOL_VERSION,
  type HostModelCatalog,
  type RemoteProvider,
  type SessionSync,
} from "../src/features/connections/model/protocol";
import { HostEngine } from "./engine";
import type { AppRelay, AppResponse } from "./app-relay";
import { HostOrchestration } from "./orchestration";
import { writeAttachmentChunk, readAttachmentChunk } from "./attachments";
import {
  hasPendingApproval,
  type LinkedWorkItem,
} from "../src/features/sessions/model/session";
import { parseGithubWorkItemUrl } from "../src/features/sessions/model/sessionWorkItem";
import { SyncTransfers } from "./sync-transfer";
import { browseHostDirectories } from "./browse";
import {
  claudeProjectsRoot,
  listClaudeSessions,
  readClaudeSession,
  validSessionId,
} from "./agent-sessions";
import { claudeTranscriptToSession } from "../src/integrations/harness/providers/claude/claudeImport";
import {
  createHostBranch,
  hostBranches,
  switchHostBranch,
} from "./git-branches";
import {
  createHostWorktree,
  hostWorktrees,
  resolveHostWorktreeAsync,
} from "./git-worktrees";
import {
  createHostPath,
  hostFileDiff,
  hostGitAction,
  hostGitIndex,
  indexHostFiles,
  listHostFiles,
  readHostFile,
  searchHostContent,
  searchHostFiles,
  writeHostFile,
} from "./workspace";
import { WorkspaceCommands } from "./workspace-commands";
import { PHONE_CAPABILITY, PhoneLink } from "./mobile";
import type { UsageFetcher } from "./usage";
import { enablePhoneServe, phoneReach } from "./tailscale";
import { discoverCodexModels } from "../src/integrations/harness/providers/codex/codexCatalog";
import { discoverClaudeModels } from "../src/integrations/harness/providers/claude/claudeCatalog";
import { discoverCursorModels } from "../src/integrations/harness/providers/cursor/cursorCatalog";
import { discoverGrokModels } from "../src/integrations/harness/providers/grok/grokCatalog";
import { discoverOpenCodeModels } from "../src/integrations/harness/providers/opencode/opencodeCatalog";
import { discoverPiModels, discoverOmpModels } from "../src/integrations/harness/providers/pi/piCatalog";
import { discoverFxModels } from "../src/integrations/harness/providers/fx/fxCatalog";
import { discoverHermesModels } from "../src/integrations/harness/providers/hermes/hermesCatalog";
import { discoverAntigravityModels } from "../src/integrations/harness/providers/antigravity/antigravityCatalog";
import { discoverDevinModels } from "../src/integrations/harness/providers/devin/devinCatalog";
import { setHarnessModels, type AgentModel } from "../src/features/sessions/model/models";
import {
  resolveAntigravityBinary,
  resolveClaudeBinary,
  resolveCodexBinary,
  resolveCursorBinary,
  resolveDevinBinary,
  resolveFxBinary,
  resolveGrokBinary,
  resolveHermesBinary,
  resolveOmpBinary,
  resolveOpenCodeBinary,
  resolvePiBinary,
} from "../src/integrations/harness/core/child";

const exec = promisify(execFile);

/** How an agent on this host runs `monocode-host app`: this runtime's Node and
 * bundle, safely quoted for the platform's shell (portable double-quoted
 * forward-slash paths on Windows for Git Bash, cmd.exe, and PowerShell; POSIX
 * single quotes on Unix). */
export function hostAppCli(
  node = process.execPath,
  script = fileURLToPath(import.meta.url),
  platform = process.platform,
): string {
  if (platform === "win32") {
    const quote = (path: string) =>
      `"${path.replaceAll("\\", "/").replaceAll('"', '\\"')}"`;
    return `${quote(node)} ${quote(script)}`;
  }
  const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;
  return `${quote(node)} ${quote(script)}`;
}

const MAX_SSE_SUBSCRIBERS = 64;
const SSE_PING_MS = 25_000;

const serverClosers = new WeakMap<Server, () => void>();

/** Synchronously closes orchestration, phone-link, and SSE resources attached
 * to a host HTTP server (idempotent with the server's own `"close"` event).
 * Invoke this BEFORE `engine.close()` during graceful shutdown so interrupted
 * turns are never downgraded to plain `"stopped"` before restart recovery. */
export function closeHostServerResources(server: Server): void {
  serverClosers.get(server)?.();
}

function appResponse(params: Record<string, unknown>): AppResponse {
  if (params.ok === true) return { ok: true, result: params.result ?? null };
  const error = typeof params.error === "string" ? params.error : "";
  return { ok: false, error: error.slice(0, 8_000) || "App request failed" };
}
// Providers also add models server-side, without a CLI update.
const CATALOG_MAX_AGE_MS = 5 * 60_000;
const CATALOG_ERROR_MAX_AGE_MS = 30_000;
const BRANCH_MAX_AGE_MS = 10_000;
/** Responses at least this large are gzipped for clients that accept it. A
 *  transcript sync shrinks to about a third over the SSH tunnel. */
const GZIP_MIN_BYTES = 32 * 1024;
/** Desktops poll every few seconds; an idle connection stays open longer than
 *  that so each request does not open a new SSH channel. */
const KEEP_ALIVE_MS = 30_000;
const resolveBinary: Record<RemoteProvider, () => Promise<{ path: string }>> = {
  codex: () => resolveCodexBinary(),
  claude: () => resolveClaudeBinary(),
  cursor: () => resolveCursorBinary(),
  grok: () => resolveGrokBinary(),
  opencode: () => resolveOpenCodeBinary(),
  pi: () => resolvePiBinary(),
  omp: () => resolveOmpBinary(),
  fx: () => resolveFxBinary(),
  hermes: () => resolveHermesBinary(),
  antigravity: () => resolveAntigravityBinary(),
  devin: () => resolveDevinBinary(),
};
// A 1 MiB text file can expand to 6 MiB when JSON escapes control characters.
// Existing files.write sends both the original and replacement contents.
const MAX_BODY = 16 * 1024 * 1024;
const MAX_LINKED_WORK_ITEMS = 50;

/** A GitHub link from a client, accepted only in the canonical form the app writes. */
function linkedWorkItemParam(item: unknown): LinkedWorkItem {
  const parsed = item && typeof item === "object" && !Array.isArray(item)
    ? parseGithubWorkItemUrl(String((item as LinkedWorkItem).url ?? ""))
    : null;
  if (
    !parsed ||
    parsed.kind !== (item as LinkedWorkItem).kind ||
    parsed.repo !== (item as LinkedWorkItem).repo ||
    parsed.number !== (item as LinkedWorkItem).number ||
    parsed.url !== (item as LinkedWorkItem).url
  ) throw new Error("Invalid linked work item");
  return parsed;
}
const discoverModels: Record<RemoteProvider, (cwd: string) => Promise<AgentModel[]>> = {
  codex: discoverCodexModels,
  claude: discoverClaudeModels,
  cursor: discoverCursorModels,
  grok: discoverGrokModels,
  opencode: discoverOpenCodeModels,
  pi: discoverPiModels,
  omp: discoverOmpModels,
  fx: discoverFxModels,
  hermes: discoverHermesModels,
  antigravity: discoverAntigravityModels,
  devin: discoverDevinModels,
};

const gzipAsync = promisify(gzip);

/** Writes a JSON response, gzipped when it is large and the client accepts
 *  gzip. Compression runs off the event loop. */
export async function respond(
  request: IncomingMessage,
  response: ServerResponse,
  text: string,
): Promise<void> {
  const accepts = /\bgzip\b/i.test(
    String(request.headers["accept-encoding"] ?? ""),
  );
  if (!accepts || text.length < GZIP_MIN_BYTES) {
    response.end(text);
    return;
  }
  const compressed = await gzipAsync(Buffer.from(text, "utf8"), { level: 1 });
  response.setHeader("Content-Encoding", "gzip");
  response.setHeader("Vary", "Accept-Encoding");
  response.setHeader("Content-Length", compressed.length);
  response.end(compressed);
}

async function body(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("Request is too large");
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid request");
  return value as Record<string, unknown>;
}

/** Identifies an installed provider CLI. An update changes its real path or
 * modification time, which invalidates the catalog the old version reported. */
async function providerBinary(provider: RemoteProvider): Promise<string> {
  try {
    const file = await realpath((await resolveBinary[provider]()).path);
    return `${file}:${(await stat(file)).mtimeMs}`;
  } catch {
    return "";
  }
}

type ProviderCatalogResult =
  | { ok: true; models: AgentModel[] }
  | { ok: false; error: string };

type ProviderCatalogEntry = {
  binary: string;
  probed: number;
  maxAge: number;
  result: ProviderCatalogResult | null;
  inflight: Promise<ProviderCatalogResult> | null;
};

export function createHostServer(
  engine: HostEngine,
  providers: RemoteProvider[],
  lifecycle?: (request: IncomingMessage, response: ServerResponse) => void,
  /** The port the host listens on, which Tailscale Serve forwards phones to. */
  options: {
    port?: number;
    pushEndpoint?: string;
    relay?: AppRelay;
    appCli?: string;
    hostScriptPath?: string;
    orchestration?: HostOrchestration;
    usageFetcher?: UsageFetcher;
    ssePingMs?: number;
  } = {},
) {
  const catalogs = new Map<string, Map<RemoteProvider, ProviderCatalogEntry>>();
  // `sessions.list` is polled every few seconds; reading each worktree's branch
  // spawns git, so a branch is reused for a short while.
  const branches = new Map<string, { branch: string; read: number }>();
  const branchOf = async (cwd: string) => {
    const cached = branches.get(cwd);
    if (cached && Date.now() - cached.read < BRANCH_MAX_AGE_MS)
      return cached.branch;
    const branch = await exec(
      "git",
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      { cwd, timeout: 2_000 },
    )
      .then(({ stdout }) => stdout.trim())
      .catch(() => "");
    branches.set(cwd, { branch, read: Date.now() });
    return branch;
  };
  const transfers = new SyncTransfers();
  const workspace = new WorkspaceCommands(
    engine.store,
    (projectId, action) => engine.withIdleProject(projectId, action),
  );
  const discoverProvider = (
    cwd: string,
    provider: RemoteProvider,
    binary: string,
    refresh: boolean,
  ): Promise<ProviderCatalogResult> => {
    let cwdCatalog = catalogs.get(cwd);
    if (!cwdCatalog) {
      cwdCatalog = new Map();
      catalogs.set(cwd, cwdCatalog);
    }
    const cached = cwdCatalog.get(provider);
    if (cached?.binary === binary) {
      if (cached.inflight) return cached.inflight;
      if (
        !refresh &&
        cached.result &&
        Date.now() - cached.probed < cached.maxAge
      ) {
        return Promise.resolve(cached.result);
      }
    }
    const entry: ProviderCatalogEntry = {
      binary,
      probed: 0,
      maxAge: CATALOG_MAX_AGE_MS,
      result: null,
      inflight: null,
    };
    const inflight = (async (): Promise<ProviderCatalogResult> => {
      try {
        const discovered = await discoverModels[provider](cwd);
        if (discovered.length) setHarnessModels(provider, discovered);
        return { ok: true, models: discovered };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })().then((settled) => {
      // A provider that is signed out or whose probe fails is asked again
      // after a short wait, scoped only to that provider so healthy providers
      // keep their full 5-minute TTL.
      entry.result = settled;
      entry.probed = Date.now();
      entry.maxAge = settled.ok ? CATALOG_MAX_AGE_MS : CATALOG_ERROR_MAX_AGE_MS;
      entry.inflight = null;
      return settled;
    });
    entry.inflight = inflight;
    cwdCatalog.set(provider, entry);
    return inflight;
  };
  /** `refresh` re-probes now, as the model picker's refresh asks. */
  const models = async (
    projectId?: unknown,
    refresh = false,
  ): Promise<HostModelCatalog> => {
    const cwd =
      typeof projectId === "string"
        ? engine.store.project(projectId).cwd
        : homedir();
    const entries = await Promise.all(
      providers.map(async (provider) => {
        const binary = await providerBinary(provider);
        const settled = await discoverProvider(cwd, provider, binary, refresh);
        return [provider, settled] as const;
      }),
    );
    const result: HostModelCatalog = { models: {}, errors: {} };
    for (const [provider, settled] of entries) {
      if (settled.ok) {
        result.models[provider] = settled.models;
      } else {
        result.errors[provider] = settled.error;
      }
    }
    return result;
  };
  const port = options.port ?? 3774;
  const hostScriptPath =
    options.hostScriptPath ?? fileURLToPath(import.meta.url);
  const resolvedAppCli = () =>
    options.appCli ?? hostAppCli(process.execPath, hostScriptPath);
  const resolvedAppMcpCommand = () => ({
    command: process.execPath,
    args: [hostScriptPath, "app-mcp", "thread"],
  });
  const ownsOrchestration = !options.orchestration;
  const orchestration =
    options.orchestration ??
    new HostOrchestration({
      engine,
      providers,
      catalogs: models,
      appCli: resolvedAppCli,
      appMcpCommand: resolvedAppMcpCommand,
      relay: options.relay,
      onWorktreeChanged: () => workspace.invalidateRoots(),
    });
  const phones = new PhoneLink(
    engine,
    providers,
    models,
    port,
    options.pushEndpoint,
    orchestration,
    options.usageFetcher,
    (sessionId) => orchestration.isReadOnlySession(sessionId),
  );

  // Authenticated desktop SSE stream (`GET /events`), microtask-coalesced per
  // session / lead so rapid token deltas never flood subscribers.
  type SseClient = {
    response: ServerResponse;
    token: string;
    deviceId: string;
  };
  const ssePingMs = options.ssePingMs ?? SSE_PING_MS;
  const sseClients = new Set<SseClient>();
  let ssePingTimer: ReturnType<typeof setInterval> | undefined;
  let sseFlushScheduled = false;
  let resourcesClosed = false;
  const pendingSessionEvents = new Set<string>();
  const pendingAppEvents = new Set<string>();
  const pendingOrchEvents = new Set<string>();
  const sessionProjects = new Map<string, string>();
  for (const existing of engine.store.sessions()) {
    sessionProjects.set(existing.session.id, existing.projectId);
  }

  const dropSseClient = (client: SseClient) => {
    if (!sseClients.delete(client)) return;
    if (!client.response.destroyed && !client.response.writableEnded) {
      client.response.end();
    }
    if (sseClients.size === 0 && ssePingTimer) {
      clearInterval(ssePingTimer);
      ssePingTimer = undefined;
    }
  };

  const broadcastSse = (
    event: string,
    payload: Record<string, unknown>,
    onlyDeviceId?: string,
  ) => {
    if (sseClients.size === 0 || resourcesClosed) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      if (onlyDeviceId && client.deviceId !== onlyDeviceId) continue;
      if (client.response.destroyed || client.response.writableEnded) {
        dropSseClient(client);
        continue;
      }
      try {
        client.response.write(frame);
      } catch {
        dropSseClient(client);
      }
    }
  };

  const scheduleSseFlush = () => {
    if (sseFlushScheduled || sseClients.size === 0 || resourcesClosed) return;
    sseFlushScheduled = true;
    queueMicrotask(() => {
      sseFlushScheduled = false;
      if (sseClients.size === 0 || resourcesClosed) {
        pendingSessionEvents.clear();
        pendingAppEvents.clear();
        pendingOrchEvents.clear();
        return;
      }
      const sessionIds = [...pendingSessionEvents];
      const appIds = [...pendingAppEvents];
      const orchIds = [...pendingOrchEvents];
      pendingSessionEvents.clear();
      pendingAppEvents.clear();
      pendingOrchEvents.clear();

      for (const sessionId of sessionIds) {
        let payload: Record<string, unknown>;
        try {
          const value = engine.store.session(sessionId);
          sessionProjects.set(sessionId, value.projectId);
          payload = {
            sessionId,
            projectId: value.projectId,
            status: value.status,
            version: value.revision,
            hasPendingApproval: hasPendingApproval(value.session.blocks),
            hasPendingQuestion: value.session.pendingQuestion != null,
          };
        } catch {
          const projectId = sessionProjects.get(sessionId) ?? "";
          sessionProjects.delete(sessionId);
          payload = {
            sessionId,
            projectId,
            status: "deleted",
            version: 0,
            hasPendingApproval: false,
            hasPendingQuestion: false,
          };
        }
        broadcastSse("session", payload);
      }
      for (const sessionId of appIds) {
        const ownerDeviceId = engine.appAccessDeviceId(sessionId);
        broadcastSse("app_pending", { sessionId }, ownerDeviceId);
      }
      for (const leadSessionId of orchIds) {
        let projectId = sessionProjects.get(leadSessionId) ?? "";
        try {
          projectId = engine.store.session(leadSessionId).projectId;
          sessionProjects.set(leadSessionId, projectId);
        } catch {
          /* deleted */
        }
        broadcastSse("orchestration", { leadSessionId, projectId });
      }
    });
  };

  const ensureSsePing = () => {
    if (ssePingTimer || resourcesClosed) return;
    ssePingTimer = setInterval(() => {
      for (const client of [...sseClients]) {
        if (
          client.response.destroyed ||
          client.response.writableEnded ||
          !engine.store.authenticated(client.token)
        ) {
          dropSseClient(client);
          continue;
        }
        try {
          client.response.write(": ping\n\n");
        } catch {
          dropSseClient(client);
        }
      }
    }, ssePingMs);
    ssePingTimer.unref?.();
  };

  const stopSseSession = engine.store.onSessionChange((sessionId) => {
    if (resourcesClosed) return;
    try {
      const value = engine.store.session(sessionId);
      sessionProjects.set(sessionId, value.projectId);
    } catch {
      /* deleted — keep last known projectId until flush */
    }
    if (sseClients.size === 0) return;
    pendingSessionEvents.add(sessionId);
    scheduleSseFlush();
  });
  const stopSsePending = options.relay?.onPending((sessionId) => {
    if (resourcesClosed || sseClients.size === 0) return;
    pendingAppEvents.add(sessionId);
    scheduleSseFlush();
  });
  const stopSseOrch = orchestration.onChange((leadSessionId) => {
    if (resourcesClosed || sseClients.size === 0) return;
    pendingOrchEvents.add(leadSessionId);
    scheduleSseFlush();
  });

  const closeSse = () => {
    stopSseSession();
    stopSsePending?.();
    stopSseOrch();
    if (ssePingTimer) {
      clearInterval(ssePingTimer);
      ssePingTimer = undefined;
    }
    pendingSessionEvents.clear();
    pendingAppEvents.clear();
    pendingOrchEvents.clear();
    for (const client of [...sseClients]) {
      dropSseClient(client);
    }
  };

  const closeResources = () => {
    if (resourcesClosed) return;
    resourcesClosed = true;
    closeSse();
    phones.close();
    if (ownsOrchestration) orchestration.close();
  };
  const server = createServer(
    // A phone's message can carry megabytes of attachments over a slow network.
    { requestTimeout: 120_000, headersTimeout: 10_000, maxHeaderSize: 8192 },
    async (request, response) => {
      if (request.url === "/lifecycle" && lifecycle) {
        lifecycle(request, response);
        return;
      }
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      // Paired phones, through Tailscale Serve to this loopback port.
      if (request.url === "/mobile") {
        await phones.handle(request, response);
        return;
      }
      // Authenticated desktop SSE stream for live session/app/orchestration updates.
      if (request.url === "/events") {
        if (request.headers.origin || request.method !== "GET") {
          response
            .writeHead(403)
            .end(
              JSON.stringify({ error: "Unsupported request origin or route" }),
            );
          return;
        }
        const token = request.headers.authorization?.match(
          /^Bearer ([A-Za-z0-9_-]{43})$/,
        )?.[1];
        if (!token || !engine.store.authenticated(token)) {
          response.writeHead(401).end(
            JSON.stringify({
              error: "Device credential is invalid or revoked",
            }),
          );
          return;
        }
        const device = engine.store.device(token);
        if (!device) {
          response.writeHead(401).end(
            JSON.stringify({
              error: "Device credential is invalid or revoked",
            }),
          );
          return;
        }
        if (device.kind === "mobile") {
          response.writeHead(403).end(
            JSON.stringify({
              error: "Mobile device credentials cannot access desktop events",
            }),
          );
          return;
        }
        if (resourcesClosed || sseClients.size >= MAX_SSE_SUBSCRIBERS) {
          response.writeHead(503).end(
            JSON.stringify({
              error: "Event stream unavailable",
            }),
          );
          return;
        }
        request.setTimeout(0);
        response.setTimeout(0);
        request.socket?.setTimeout(0);
        request.socket?.setNoDelay(true);
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        });
        response.flushHeaders?.();
        response.write(": connected\n\n");
        const client: SseClient = {
          response,
          token,
          deviceId: device.id,
        };
        sseClients.add(client);
        ensureSsePing();
        const cleanup = () => dropSseClient(client);
        request.on("close", cleanup);
        response.on("close", cleanup);
        response.on("error", cleanup);
        return;
      }
      try {
        // Desktop native HTTP supplies credentials. This endpoint intentionally
        // accepts no browser origin and provides no permissive CORS escape hatch.
        if (
          request.headers.origin ||
          request.method !== "POST" ||
          request.url !== "/rpc"
        ) {
          response
            .writeHead(403)
            .end(
              JSON.stringify({ error: "Unsupported request origin or route" }),
            );
          return;
        }
        const token = request.headers.authorization?.match(
          /^Bearer ([A-Za-z0-9_-]{43})$/,
        )?.[1];
        if (!token || !engine.store.authenticated(token)) {
          response.writeHead(401).end(
            JSON.stringify({
              error: "Device credential is invalid or revoked",
            }),
          );
          return;
        }
        const initialDevice = engine.store.device(token);
        if (!initialDevice) {
          response.writeHead(401).end(
            JSON.stringify({
              error: "Device credential is invalid or revoked",
            }),
          );
          return;
        }
        if (initialDevice.kind === "mobile") {
          response.writeHead(403).end(
            JSON.stringify({
              error: "Mobile device credentials cannot access desktop RPC",
            }),
          );
          return;
        }
        const input = await body(request);
        // Reading a request body yields: a device may have been revoked since
        // the headers arrived. Reject it before dispatching any operation.
        if (!engine.store.authenticated(token)) {
          response.writeHead(401).end(JSON.stringify({
            error: "Device credential is invalid or revoked",
          }));
          return;
        }
        const device = engine.store.device(token);
        if (!device) {
          response.writeHead(401).end(JSON.stringify({
            error: "Device credential is invalid or revoked",
          }));
          return;
        }
        if (device.kind === "mobile") {
          response.writeHead(403).end(JSON.stringify({
            error: "Mobile device credentials cannot access desktop RPC",
          }));
          return;
        }
        if (input.version !== HOST_PROTOCOL_VERSION)
          throw new Error("Incompatible protocol version");
        if (
          input.method !== "environment.describe" &&
          input.environmentId !== engine.store.environmentId
        )
          throw new Error(
            "Host identity changed; reconnect this machine explicitly",
          );
        const params =
          input.params &&
          typeof input.params === "object" &&
          !Array.isArray(input.params)
            ? (input.params as Record<string, unknown>)
            : {};
        let result: unknown;
        switch (input.method) {
          case "environment.describe":
            result = {
              protocolVersion: HOST_PROTOCOL_VERSION,
              environmentId: engine.store.environmentId,
              name: hostname(),
              platform: process.platform,
              // Older clients validate this list against Codex and Claude only.
              providers: providers.filter((provider) =>
                Array.isArray(params.supportedProviders)
                  ? params.supportedProviders.includes(provider)
                  : provider === "codex" || provider === "claude"
              ),
              capabilities: [
                "sessions",
                "projects.browse",
                "models.list",
                "approvals",
                "questions",
                "diff",
                "git.branches",
                "git.switch",
                "git.createBranch",
                "git.worktrees",
                "git.worktreeCreate",
                "files.read",
                "files.list",
                "files.index",
                "workspace.run",
                "files.search",
                "files.searchContent",
                "files.create",
                "files.write",
                "git.index",
                "git.fileDiff",
                "git.action",
                "attachments.upload",
                "attachments.read",
                "sessions.draft",
                "sessions.plan",
                HOST_HANDOFF_CAPABILITY,
                HOST_ORCHESTRATION_CAPABILITY,
                ...(options.relay?.available ? [HOST_APP_ACCESS_CAPABILITY] : []),
                "sessions.steer",
                "agentSessions.import",
                PHONE_CAPABILITY,
                "sessions.events",
                "sessions.readOnly",
                "sessions.mcp",
                "sessions.orchestration.v2",
              ],
              steerProviders: providers.filter((provider) =>
                engine.canSteer(provider),
              ),
              ...(options.relay?.available ? { appCli: resolvedAppCli() } : {}),
              // Set by host/build.mjs; absent in hosts built elsewhere.
              ...(process.env.MONOCODE_HOST_COMMIT
                ? { build: { commit: process.env.MONOCODE_HOST_COMMIT } }
                : {}),
            };
            break;
          case "projects.list":
            result = engine.store.projects();
            break;
          case "projects.browse":
            result = await browseHostDirectories(params.path);
            break;
          case "projects.open":
            result = await engine.openProject(String(params.cwd ?? ""));
            break;
          case "models.list":
            result = await models(params.projectId, params.refresh === true);
            break;
          case "sessions.list": {
            const projectId = String(params.projectId ?? "");
            const project = engine.store.project(projectId);
            const summaries = engine.store.summaries(projectId);
            const paths = [...new Set(summaries.map((session) => session.cwd ?? project.cwd))];
            const branches = new Map(await Promise.all(paths.map(async (cwd) =>
              [cwd, await branchOf(cwd)] as const)));
            result = summaries.map((session) => {
              const orch = orchestration.info(session.id);
              const agentOf =
                orchestration.agentParentRef(session.id) ?? session.agentOf;
              return {
                ...session,
                repo: project.name,
                branch: branches.get(session.cwd ?? project.cwd) || undefined,
                worktreeCwd: session.cwd && session.cwd !== project.cwd
                  ? session.cwd : undefined,
                ...(orch ? { orchestration: orch } : {}),
                ...(agentOf ? { agentOf } : {}),
              };
            });
            break;
          }
          case "sessions.update": {
            const sessionId = String(params.sessionId ?? "");
            const current = engine.store.session(sessionId);
            if (current.projectId !== params.projectId)
              throw new Error("Session does not belong to this project");
            const patch: Parameters<HostEngine["updateSession"]>[1] = {};
            if (params.title !== undefined) {
              if (typeof params.title !== "string") throw new Error("Invalid session title");
              patch.title = params.title;
            }
            if (params.archived !== undefined) {
              if (typeof params.archived !== "boolean") throw new Error("Invalid archive value");
              patch.archived = params.archived;
            }
            if (params.pinned !== undefined) {
              if (typeof params.pinned !== "boolean") throw new Error("Invalid pin value");
              patch.pinned = params.pinned;
            }
            if (params.linkedWorkItem !== undefined) {
              patch.linkedWorkItem = params.linkedWorkItem === null
                ? null
                : linkedWorkItemParam(params.linkedWorkItem);
            }
            // Every link, newest first. Clients that predate it send only `linkedWorkItem`.
            if (params.linkedWorkItems !== undefined) {
              const items = params.linkedWorkItems;
              if (!Array.isArray(items) || items.length > MAX_LINKED_WORK_ITEMS)
                throw new Error("Invalid linked work items");
              patch.linkedWorkItems = items.map(linkedWorkItemParam);
            }
            if (Object.keys(patch).length === 0) throw new Error("No session changes supplied");
            result = engine.updateSession(sessionId, patch);
            break;
          }
          case "sessions.delete": {
            const sessionId = String(params.sessionId ?? "");
            const current = engine.store.session(sessionId);
            if (current.projectId !== params.projectId)
              throw new Error("Session does not belong to this project");
            if (current.status === "running")
              throw new Error("Stop this session before deleting it");
            const childAgentIds = engine.store
              .orchestrationAgents(sessionId)
              .filter((agent) => agent.status !== "closed")
              .map((agent) => agent.agentSessionId);
            if (orchestration.info(sessionId)) {
              orchestration.stopAll(sessionId);
            }
            await Promise.all([
              engine.evictProvider(sessionId, { forget: true }),
              ...childAgentIds.map((childId) =>
                engine.evictProvider(childId, { forget: true }),
              ),
            ]);
            engine.store.deleteSession(sessionId);
            orchestration.onSessionDeleted(sessionId);
            result = { deleted: true };
            break;
          }
          case "sessions.sync": {
            const sessionId = String(params.sessionId ?? "");
            const sessionState = engine.store.session(sessionId);
            const baseSync = engine.store.sync(
              sessionId,
              Number.isSafeInteger(params.revision)
                ? Number(params.revision)
                : undefined,
            );
            // Only the owning desktop syncing a running turn counts as
            // following it for desktop-relayed calls (`agents.open`, `reveal`).
            const ownerDeviceId = engine.appAccessDeviceId(sessionId);
            if (
              sessionState.status === "running" &&
              (!ownerDeviceId || ownerDeviceId === device.id)
            ) {
              options.relay?.noteFollower(sessionId, device.id);
            }
            const pendingAppRequests = options.relay
              ? options.relay.pendingCount(sessionId)
              : undefined;
            const orch = orchestration.info(sessionId);
            const agentOf = orchestration.agentParentRef(sessionId);
            let enriched: SessionSync;
            if (baseSync.kind === "unchanged") {
              enriched = {
                ...baseSync,
                ...(pendingAppRequests !== undefined
                  ? { pendingAppRequests }
                  : {}),
                ...(orch ? { orchestration: orch } : {}),
              };
            } else {
              enriched = {
                ...baseSync,
                value: {
                  ...baseSync.value,
                  ...(orch ? { orchestration: orch } : {}),
                  ...(agentOf ? { agentOf } : {}),
                },
                ...(pendingAppRequests !== undefined
                  ? { pendingAppRequests }
                  : {}),
              } as SessionSync;
            }
            result = transfers.respond(sessionId, enriched);
            break;
          }
          case "sessions.syncChunk":
            result = transfers.chunk(
              String(params.sessionId ?? ""),
              String(params.transfer ?? ""),
              Number(params.offset),
            );
            break;
          case "app.pending": {
            const sessionId = String(params.sessionId ?? "");
            engine.store.session(sessionId);
            const ownerDeviceId = engine.appAccessDeviceId(sessionId);
            if (ownerDeviceId && ownerDeviceId !== device.id) {
              response.writeHead(403).end(
                JSON.stringify({
                  error: "Another desktop owns this turn's app access",
                }),
              );
              return;
            }
            result = {
              requests: options.relay?.take(sessionId, device.id) ?? [],
            };
            break;
          }
          case "app.reply": {
            if (!options.relay) throw new Error("App access is unavailable");
            const sessionId = String(params.sessionId ?? "");
            const ownerDeviceId = engine.appAccessDeviceId(sessionId);
            if (ownerDeviceId && ownerDeviceId !== device.id) {
              response.writeHead(403).end(
                JSON.stringify({
                  error: "Another desktop owns this turn's app access",
                }),
              );
              return;
            }
            result = {
              accepted: options.relay.reply(
                sessionId,
                String(params.id ?? ""),
                appResponse(params),
                device.id,
              ),
            };
            break;
          }
          case "orchestration.roster":
            result = orchestration.roster(String(params.sessionId ?? ""));
            break;
          case "orchestration.enable": {
            if (typeof params.enabled !== "boolean")
              throw new Error("Provide enabled boolean");
            result = orchestration.setEnabled(
              String(params.sessionId ?? ""),
              params.enabled,
            );
            break;
          }
          case "orchestration.stopAgent":
            result = orchestration.stopAgent(
              String(params.sessionId ?? ""),
              String(params.name ?? ""),
            );
            break;
          case "orchestration.closeAgent": {
            const closed = orchestration.closeAgent(
              String(params.sessionId ?? ""),
              String(params.name ?? ""),
            );
            await engine.evictProvider(closed.sessionId, { forget: true });
            result = closed.info;
            break;
          }
          case "orchestration.stopAll":
            result = orchestration.stopAll(String(params.sessionId ?? ""));
            break;
          case "sessions.get": {
            const value = engine.store.session(String(params.sessionId ?? ""));
            result = value.revision === params.revision ? null : value;
            break;
          }
          case "events.read": {
            if (!Number.isSafeInteger(params.after) || Number(params.after) < 0)
              throw new Error("Invalid event cursor");
            result = engine.store.events(
              String(params.sessionId ?? ""),
              Number(params.after),
            );
            break;
          }
          case "agentSessions.list": {
            const project = engine.store.project(String(params.projectId ?? ""));
            const harnesses = Array.isArray(params.harnesses)
              ? params.harnesses
              : ["claude"];
            if (!providers.includes("claude") || !harnesses.includes("claude")) {
              result = { sessions: [], importedCount: 0, hasMore: false };
              break;
            }
            // A project's sessions also ran in its worktrees.
            const worktrees = await hostWorktrees(project.cwd)
              .then(({ worktrees }) =>
                worktrees.filter((tree) => !tree.missing).map((tree) => tree.path),
              )
              .catch(() => []);
            result = await listClaudeSessions(claudeProjectsRoot(), {
              scope: [
                project.cwd,
                ...worktrees.filter((path) => path !== project.cwd),
              ],
              known: engine.providerSessions("claude"),
              projectId: project.id,
              query: typeof params.query === "string" ? params.query : undefined,
              limit: Number.isSafeInteger(params.limit)
                ? Number(params.limit)
                : undefined,
              since: Number.isSafeInteger(params.since)
                ? Number(params.since)
                : undefined,
              includeImported: params.includeImported === true,
            });
            break;
          }
          case "agentSessions.import": {
            const project = engine.store.project(String(params.projectId ?? ""));
            if (params.harness !== "claude" || !providers.includes("claude"))
              throw new Error("Only Claude Code sessions can be imported here");
            if (!validSessionId(params.sessionId))
              throw new Error("Invalid session id");
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            const existing = engine
              .providerSessions("claude")
              .get(params.sessionId);
            if (existing) {
              result = { sessionId: existing.sessionId, existing: true };
              break;
            }
            const session = claudeTranscriptToSession({
              records: await readClaudeSession(
                claudeProjectsRoot(),
                cwd,
                params.sessionId,
              ),
              cwd,
              providerSessionId: params.sessionId,
            });
            if (!session.blocks.some((block) => block.role === "user"))
              throw new Error(
                "That Claude Code session has no messages to import.",
              );
            result = engine.adoptSession(project.id, session);
            break;
          }
          case "commands.dispatch":
            result = engine.command(params, { deviceId: device.id });
            break;
          case "attachments.upload":
            result = writeAttachmentChunk(engine.store, params);
            break;
          case "attachments.read":
            result = readAttachmentChunk(engine.store, params);
            break;
          // A desktop pairs a phone with this host: a one-use code and the
          // link its QR code holds, and how the phone will reach it.
          case "phones.invite":
            result = await phones.invite(params);
            break;
          case "phones.inviteStatus":
            result = phones.inviteStatus(params);
            break;
          case "phones.reach":
            result = await phoneReach(port);
            break;
          case "phones.serve":
            result = await enablePhoneServe(port);
            break;
          case "devices.revokeSelf":
            // Only the caller's own credential. Sessions and other devices
            // are unaffected; the host keeps running.
            result = { revoked: engine.store.revokeToken(token) };
            break;
          case "git.diff": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const diff = await exec(
              "git",
              [
                "-c",
                "core.pager=cat",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "HEAD",
                "--",
              ],
              {
                cwd: await resolveHostWorktreeAsync(project.cwd, params.cwd),
                timeout: 10_000,
                maxBuffer: 2 * 1024 * 1024,
              },
            );
            result = diff.stdout;
            break;
          }
          case "git.branches": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostBranches(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
            );
            break;
          }
          case "git.switch": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            result = await engine.withIdleProject(project.id, () =>
              switchHostBranch(cwd, params.branch, params.remote),
            );
            break;
          }
          case "git.createBranch": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            result = await engine.withIdleProject(project.id, () =>
              createHostBranch(cwd, params.branch),
            );
            break;
          }
          case "git.worktrees": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostWorktrees(project.cwd);
            break;
          }
          case "git.worktreeCreate": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            const create = () =>
              createHostWorktree(
                project.cwd,
                params.branch,
                params.base,
                params.existing,
                cwd,
              );
            // An orchestrator makes its agents' worktrees mid-turn; adding a
            // worktree leaves every checkout as it is.
            result = await (params.concurrent === true
              ? engine.withUnswitchedProject(project.id, create)
              : engine.withIdleProject(project.id, create));
            workspace.invalidateRoots();
            break;
          }
          case "files.read": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await readHostFile(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.path,
            );
            break;
          }
          case "files.list": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await listHostFiles(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.path,
            );
            break;
          }
          case "files.index": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await indexHostFiles(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
            );
            break;
          }
          case "workspace.run":
            result = (await workspace.run(params.command, params.args)) ?? null;
            break;
          case "files.search": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await searchHostFiles(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.query,
            );
            break;
          }
          case "files.searchContent": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await searchHostContent(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params,
            );
            break;
          }
          case "files.create": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await createHostPath(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.parent,
              params.name,
              params.isDir,
            );
            break;
          }
          case "files.write": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result =
              (await writeHostFile(
                await resolveHostWorktreeAsync(project.cwd, params.cwd),
                params.path,
                params.expected,
                params.content,
              )) ?? null;
            break;
          }
          case "git.index": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostGitIndex(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
            );
            break;
          }
          case "git.fileDiff": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostFileDiff(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.path,
              params.staged === true,
            );
            break;
          }
          case "git.action": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            result =
              (await engine.withIdleProject(project.id, () =>
                hostGitAction(
                  cwd,
                  params.action,
                  params.path,
                  params.message,
                  params.content,
                ),
              )) ?? null;
            break;
          }
          default:
            throw new Error("Unsupported host method");
        }
        await respond(request, response, JSON.stringify({ result }));
      } catch (error) {
        if (!response.destroyed)
          response.writeHead(400).end(
            JSON.stringify({
              error:
                error instanceof Error ? error.message : "Host request failed",
            }),
          );
      }
    },
  );
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  serverClosers.set(server, closeResources);
  // Long polls, SSE streams, and orchestration waiters end with the server, rather than holding its close open.
  server.once("close", closeResources);
  return server;
}
