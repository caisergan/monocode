import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TurnNotReadyError,
  type SendTurnInput,
  type SteerTurnInput,
} from "../src/integrations/harness/core/types";
import type {
  HostBlock,
  HostModelCatalog,
  RemoteProvider,
} from "../src/features/connections/model/protocol";
import type { HostProvider } from "./providers";
import { CHATS_PROJECT_ID, HostStore } from "./store";
import { HostEngine } from "./engine";
import { AppRelay } from "./app-relay";
import { appClient } from "./app-client";
import {
  BECAME_LEAD,
  HostOrchestration,
  MAX_AGENTS,
  MAX_WAKEUPS,
} from "./orchestration";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);

function initGitRepo(cwd: string): void {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env: gitEnv });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("checkout", "-q", "-b", "main");
  writeFileSync(join(cwd, ".gitignore"), "host.db*\n");
  writeFileSync(join(cwd, "README.md"), "hello\n");
  git("add", ".gitignore", "README.md");
  git(
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    "initial",
  );
}

async function setup(options: {
  git?: boolean;
  steerable?: boolean;
  withRelay?: boolean;
  withPi?: boolean;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "monocode-orch-test-"));
  const repoDir = join(directory, "repo");
  execFileSync(process.execPath, [
    "-e",
    `require('node:fs').mkdirSync(${JSON.stringify(repoDir)}, { recursive: true })`,
  ]);
  if (options.git !== false) initGitRepo(repoDir);

  const dbPath = join(directory, "host.db");
  const store = new HostStore(dbPath);
  const turns: Array<{
    sessionId: string;
    input: SendTurnInput;
    finish: (error?: Error) => void;
  }> = [];
  const steers: SteerTurnInput[] = [];

  const makeProvider = (steerable: boolean): HostProvider => ({
    send: vi.fn(
      (input) =>
        new Promise<void>((resolve, reject) => {
          turns.push({
            sessionId: input.sessionId,
            input,
            finish: (error?: Error) => (error ? reject(error) : resolve()),
          });
        }),
    ),
    ...(steerable
      ? {
          steer: vi.fn(async (input: SteerTurnInput) => {
            steers.push(input);
          }),
        }
      : {}),
    cancel: vi.fn(async (id: string) => {
      const pending = [...turns].reverse().find((t) => t.sessionId === id);
      pending?.finish();
    }),
    stop: vi.fn(async (id: string) => {
      const pending = [...turns].reverse().find((t) => t.sessionId === id);
      pending?.finish();
    }),
    bind: vi.fn(),
    approve: vi.fn(),
    answer: vi.fn(),
  });

  const claudeProvider = makeProvider(options.steerable ?? true);
  const grokProvider = makeProvider(false);
  const providersMap: Partial<Record<RemoteProvider, HostProvider>> = {
    claude: claudeProvider,
    codex: claudeProvider,
    grok: grokProvider,
  };
  if (options.withPi) providersMap.pi = claudeProvider;
  const providers: RemoteProvider[] = options.withPi
    ? ["claude", "codex", "grok", "pi"]
    : ["claude", "codex", "grok"];
  const engine = new HostEngine(store, providersMap);
  const project = await engine.openProject(repoDir);

  const relay = new AppRelay((id) => engine.appAccess(id), {
    unclaimed: 2_000,
    answer: 2_000,
  });
  if (options.withRelay !== false) await relay.start();

  const catalog: HostModelCatalog = {
    models: {
      claude: [
        {
          id: "claude:sonnet-5",
          harness: "claude",
          name: "Claude Sonnet 5",
          nativeId: "claude-sonnet-5",
          settings: [
            {
              id: "effort",
              label: "Effort",
              kind: "select",
              value: "high",
              options: [
                { value: "low", label: "Low" },
                { value: "medium", label: "Medium" },
                { value: "high", label: "High" },
                { value: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      ],
      codex: [
        {
          id: "codex:gpt-5",
          harness: "codex",
          name: "GPT-5",
          nativeId: "gpt-5",
        },
      ],
      grok: [
        {
          id: "grok:grok-4.6",
          harness: "grok",
          name: "Grok 4.6",
          nativeId: "grok-4.6",
        },
      ],
      pi: [
        {
          id: "pi:deepseek/deepseek-v4",
          harness: "pi",
          name: "DeepSeek V4",
          nativeId: "deepseek/deepseek-v4",
        },
      ],
    },
    errors: {},
  };

  const orchestration = new HostOrchestration({
    engine,
    providers,
    catalogs: async () => catalog,
    appCli: () => "monocode-host",
    relay,
  });

  cleanups.push(async () => {
    orchestration.close();
    relay.close();
    await engine.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const createLead = (harness: RemoteProvider = "claude", orchestrator = false) => {
    const created = engine.command({
      type: "create",
      commandId: `create-lead-${Math.random()}`,
      projectId: project.id,
      harness,
      model:
        harness === "claude"
          ? "claude:sonnet-5"
          : harness === "codex"
            ? "codex:gpt-5"
            : "grok:grok-4.6",
      runtimeMode: "supervised",
      ...(orchestrator ? { orchestrator: true } : {}),
    });
    return created.sessionId;
  };

  const callApp = (
    sessionId: string,
    action: string,
    input: Record<string, unknown> = {},
    requestId = `req-${Math.random().toString(36).slice(2)}`,
  ) =>
    orchestration.handleAppCall({
      sessionId,
      requestId,
      action,
      input,
    });

  return {
    directory,
    repoDir,
    dbPath,
    store,
    engine,
    project,
    relay,
    orchestration,
    providers,
    providersMap,
    claudeProvider,
    grokProvider,
    turns,
    steers,
    createLead,
    callApp,
  };
}

describe("autonomous host orchestration", () => {
  it("answers help, models.list, and worktrees actions natively without sessions.* leakage", async () => {
    const s = await setup({ withRelay: false });
    const leadId = s.createLead("claude", true);

    const help = await s.callApp(leadId, "help", { topic: "agents" });
    expect(help?.ok).toBe(true);
    const helpText = (help as { ok: true; result: { help: string } }).result.help;
    expect(helpText).toContain("agents.start");
    expect(helpText).toContain("monocode-host app ACTION");
    expect(helpText).not.toContain("sessions.*");

    const models = await s.callApp(leadId, "models.list", {});
    expect(models).toMatchObject({
      ok: true,
      result: {
        harnesses: expect.arrayContaining([
          expect.objectContaining({
            id: "claude",
            available: true,
            models: [expect.objectContaining({ id: "claude:sonnet-5" })],
          }),
        ]),
        runtimeModes: expect.arrayContaining([
          expect.objectContaining({ id: "supervised" }),
        ]),
      },
    });

    const listed = await s.callApp(leadId, "worktrees.list", {});
    expect(listed?.ok).toBe(true);
    expect((listed as { ok: true; result: { worktrees: unknown[] } }).result.worktrees).toHaveLength(1);

    const created = await s.callApp(leadId, "worktrees.create", {
      branch: "integration-branch",
    });
    expect(created).toMatchObject({
      ok: true,
      result: { branch: "integration-branch" },
    });
  });

  it("injects lead_context vs delegation_hint and blocks child agents from appAccess", async () => {
    const s = await setup({ withRelay: false });

    // Non-lead with orchestrator=true gets full lead_context on first turn, reminder on second.
    const leadId = s.createLead("claude", true);
    s.engine.command({
      type: "send",
      commandId: "lead-1",
      sessionId: leadId,
      text: "Coordinate API and UI",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    expect(s.turns[0].input.text).toContain("How to run the work:");
    expect(s.turns[0].input.text).toContain("Coordinate API and UI");
    expect(s.engine.appAccess(leadId)).toBe(true);
    s.turns[0].finish();
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));

    s.engine.command({
      type: "send",
      commandId: "lead-2",
      sessionId: leadId,
      text: "Status?",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    expect(s.turns[1].input.text).toContain("<monocode_orchestration>");
    expect(s.turns[1].input.text).not.toContain("How to run the work:");
    expect(s.engine.appAccess(leadId)).toBe(true);

    // Plan turns never get appAccess or orchestration context.
    s.turns[1].finish();
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));
    s.engine.command({
      type: "send",
      commandId: "lead-plan",
      sessionId: leadId,
      text: "Plan this",
      mode: "plan",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(3));
    expect(s.turns[2].input.text).toBe("Plan this");
    expect(s.turns[2].input.intent).toBe("plan");
    expect(s.engine.appAccess(leadId)).toBe(false);
    s.turns[2].finish();
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));

    // Start a child agent; verify clean transcript bubble, title, agentOf, and ZERO appAccess.
    const started = await s.callApp(
      leadId,
      "agents.start",
      {
        name: "api",
        title: "Build endpoint",
        prompt: "Implement GET /health",
        workspace: "shared",
      },
      "start-api",
    );
    expect(started?.ok).toBe(true);
    const childId = (started as { ok: true; result: { sessionId: string } })
      .result.sessionId;
    await vi.waitFor(() =>
      expect(s.turns.some((t) => t.sessionId === childId)).toBe(true),
    );
    const childTurn = s.turns.find((t) => t.sessionId === childId)!;
    expect(childTurn.input.text).toContain("You are agent `api`");
    expect(childTurn.input.text).toContain("Implement GET /health");

    const childSession = s.store.session(childId);
    expect(childSession.session.title).toBe("api: Build endpoint");
    expect(childSession.agentOf).toEqual({ sessionId: leadId, name: "api" });
    expect(childSession.session.blocks[0].text).toBe("Implement GET /health");
    expect(s.engine.appAccess(childId)).toBe(false);

    // Direct call from child session is refused.
    const childCall = await s.callApp(childId, "agents.list", {});
    expect(childCall).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot use MonoCode app access"),
    });
    childTurn.finish();
  });

  it("enforces agent name, duplicate name, duplicate checkout, max 12 agents, idempotency, and rollback", async () => {
    const s = await setup({ withRelay: false });
    const leadId = s.createLead("claude", false);

    // Invalid name rejected.
    await expect(
      s.callApp(leadId, "agents.start", { name: "BadName", prompt: "Work" }),
    ).rejects.toThrow(/lowercase letter/);

    // First agents.start on an ordinary thread makes it a lead with BECAME_LEAD note.
    const first = await s.callApp(
      leadId,
      "agents.start",
      {
        name: "worker1",
        prompt: "Implement module 1",
        model: "claude-haiku-4-5[1m]",
        effort: "medium",
      },
      "req-w1",
    );
    expect(first).toMatchObject({
      ok: true,
      result: {
        name: "worker1",
        harness: "claude",
        model: "claude:claude-haiku-4-5",
        effort: "medium",
        state: "starting",
        lead: BECAME_LEAD,
      },
    });
    const w1 = (first as { ok: true; result: { sessionId: string; checkout: string; branch: string } }).result;
    expect(w1.branch).toMatch(/^mc\/agent-worker1-/);
    expect(existsSync(w1.checkout)).toBe(true);

    // Idempotent retry with same requestId & input returns identical result.
    expect(
      await s.callApp(
        leadId,
        "agents.start",
        {
          name: "worker1",
          prompt: "Implement module 1",
          model: "claude-haiku-4-5[1m]",
          effort: "medium",
        },
        "req-w1",
      ),
    ).toEqual(first);

    // Different input with same requestId fails.
    await expect(
      s.callApp(
        leadId,
        "agents.start",
        { name: "worker1", prompt: "Different" },
        "req-w1",
      ),
    ).rejects.toThrow(/different input/);

    // Duplicate name fails.
    await expect(
      s.callApp(
        leadId,
        "agents.start",
        { name: "worker1", prompt: "Again", workspace: "shared" },
        "req-dup",
      ),
    ).rejects.toThrow(/already named worker1/);

    // Duplicate checkout fails.
    await expect(
      s.callApp(
        leadId,
        "agents.start",
        { name: "worker2", prompt: "Share wt", checkout: w1.checkout },
        "req-dup-wt",
      ),
    ).rejects.toThrow(/must not share a worktree/);

    // Rollback cleans up newly created worktree when session creation fails.
    const origCommand = s.engine.command.bind(s.engine);
    vi.spyOn(s.engine, "command").mockImplementationOnce(() => {
      throw new Error("simulated create failure");
    });
    await expect(
      s.callApp(
        leadId,
        "agents.start",
        { name: "rollback", prompt: "Will fail" },
        "req-rollback",
      ),
    ).rejects.toThrow("simulated create failure");
    vi.spyOn(s.engine, "command").mockImplementation(origCommand);
    const treesAfterRollback = (
      (await s.callApp(leadId, "worktrees.list", {})) as {
        ok: true;
        result: { worktrees: { branch: string | null }[] };
      }
    ).result.worktrees;
    expect(
      treesAfterRollback.some((t) => t.branch?.startsWith("mc/agent-rollback-")),
    ).toBe(false);

    // Max 12 open agents enforced.
    for (let i = 2; i <= MAX_AGENTS; i++) {
      const res = await s.callApp(
        leadId,
        "agents.start",
        { name: `worker${i}`, prompt: `Task ${i}`, workspace: "shared" },
        `req-w${i}`,
      );
      expect(res?.ok).toBe(true);
    }
    await expect(
      s.callApp(
        leadId,
        "agents.start",
        { name: "worker13", prompt: "Too many", workspace: "shared" },
        "req-w13",
      ),
    ).rejects.toThrow(/12 open agents/);

    for (const t of s.turns) t.finish();
  });

  it("supports list, read (activity/last/history/closed), prompt (turn/steer/queue/blocked), wait, approve, answer, stop, close, and open", async () => {
    const s = await setup({ withRelay: false, steerable: true });
    const leadId = s.createLead("claude", true);

    // Start two agents: one steerable (claude) and one non-steerable (grok).
    const apiRes = (await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Build API", workspace: "shared" },
      "req-api",
    )) as { ok: true; result: { sessionId: string } };
    const grokRes = (await s.callApp(
      leadId,
      "agents.start",
      { name: "batch", harness: "grok", prompt: "Run batch", workspace: "shared" },
      "req-batch",
    )) as { ok: true; result: { sessionId: string } };

    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    const apiTurn = s.turns.find((t) => t.sessionId === apiRes.result.sessionId)!;
    const batchTurn = s.turns.find((t) => t.sessionId === grokRes.result.sessionId)!;

    // Emit tool activity + approval on api.
    apiTurn.input.onEvent({
      type: "tool.started",
      callId: "c1",
      title: "Edit src/api.ts",
      kind: "edit",
      preview: { kind: "write", path: "src/api.ts" },
    });
    apiTurn.input.onEvent({
      type: "tool.updated",
      callId: "c1",
      status: "completed",
      detail: "updated 3 lines",
    });
    apiTurn.input.onEvent({
      type: "approval.requested",
      requestId: 11,
      title: "Run npm test",
      callId: "c2",
    });

    await vi.waitFor(async () => {
      const list = (await s.callApp(leadId, "agents.list", {})) as {
        ok: true;
        result: { agents: Array<Record<string, unknown>> };
      };
      const api = list.result.agents.find((a) => a.name === "api")!;
      expect(api.state).toBe("blocked");
      expect(api.needsInput).toHaveLength(1);
    });

    // Prompting a blocked agent refuses.
    await expect(
      s.callApp(leadId, "agents.prompt", { name: "api", prompt: "Hurry" }),
    ).rejects.toThrow(/blocked/);

    // Approve via agents.approve: this request cannot be remembered, so
    // "session" is a plain "allow", and the result says so.
    const approved = await s.callApp(leadId, "agents.approve", {
      name: "api",
      decision: "session",
    });
    expect(approved).toMatchObject({
      ok: true,
      result: { name: "api", requestId: "11", decided: "allow" },
    });
    expect(s.claudeProvider.approve).toHaveBeenCalledWith(
      apiRes.result.sessionId,
      11,
      "allow",
    );

    // Question + agents.answer.
    apiTurn.input.onEvent({
      type: "question.asked",
      requestId: 12,
      questions: [
        {
          id: "q1",
          prompt: "DB?",
          multiSelect: false,
          allowCustom: false,
          options: [
            { id: "sqlite", label: "SQLite" },
            { id: "pg", label: "Postgres" },
          ],
        },
      ],
    });
    await vi.waitFor(() =>
      expect(s.store.session(apiRes.result.sessionId).session.pendingQuestion?.requestId).toBe(12),
    );
    const answered = await s.callApp(leadId, "agents.answer", {
      name: "api",
      answers: [["SQLite"]],
    });
    expect(answered).toMatchObject({
      ok: true,
      result: { name: "api", requestId: "12", answered: true },
    });
    expect(s.claudeProvider.answer).toHaveBeenCalledWith(
      apiRes.result.sessionId,
      12,
      { kind: "answered", answers: { q1: ["sqlite"] } },
    );

    // Working + steerable -> steer.
    const steered = await s.callApp(leadId, "agents.prompt", {
      name: "api",
      prompt: "Also add metrics",
    });
    expect(steered).toMatchObject({ ok: true, result: { delivered: "steer" } });
    await vi.waitFor(() =>
      expect(s.steers.filter((entry) => entry.sessionId === apiRes.result.sessionId)).toHaveLength(1),
    );

    // Read activity while working.
    const act = (await s.callApp(leadId, "agents.read", {
      name: "api",
      view: "auto",
    })) as { ok: true; result: { view: string; activity: { editedFiles: string[]; steps: unknown[] } } };
    expect(act.result.view).toBe("activity");
    expect(act.result.activity.editedFiles).toContain("src/api.ts");

    // Working + non-steerable -> queued, auto-drains when turn finishes.
    const queued = await s.callApp(leadId, "agents.prompt", {
      name: "batch",
      prompt: "Follow-up batch",
    });
    expect(queued).toMatchObject({
      ok: true,
      result: { delivered: "queued", queuedMessages: 1 },
    });

    // agents.open without desktop returns immediately instead of hanging 20s.
    const opened = await s.callApp(leadId, "agents.open", { name: "api" });
    expect(opened).toMatchObject({
      ok: true,
      result: {
        name: "api",
        sessionId: apiRes.result.sessionId,
        opened: false,
        note: "No desktop attached",
      },
    });

    // agents.wait blocks until api finishes, consumes event so no duplicate wake-up.
    const waitPromise = s.callApp(leadId, "agents.wait", {
      names: ["api"],
      timeoutSeconds: 5,
    });
    apiTurn.input.onEvent({ type: "message.delta", text: "STATUS: DONE\nAPI ready" });
    apiTurn.finish();
    const waited = (await waitPromise) as {
      ok: true;
      result: { matched: boolean; events: Array<{ name: string; event: string; finalMessage: string }> };
    };
    expect(waited.result.matched).toBe(true);
    expect(waited.result.events[0]).toMatchObject({
      name: "api",
      event: "finished",
      finalMessage: "STATUS: DONE\nAPI ready",
    });

    // Read last & history views.
    const lastRead = (await s.callApp(leadId, "agents.read", {
      name: "api",
      view: "last",
    })) as { ok: true; result: { finalMessage: string } };
    expect(lastRead.result.finalMessage).toBe("STATUS: DONE\nAPI ready");

    const historyRead = (await s.callApp(leadId, "agents.read", {
      name: "api",
      view: "history",
    })) as { ok: true; result: { turns: Array<{ user: { text: string }; assistant: { text: string } }> } };
    expect(historyRead.result.turns[0]).toMatchObject({
      user: { text: "Build API" },
      assistant: { text: "STATUS: DONE\nAPI ready" },
    });

    // Close api -> archives session, preserves outcome: "completed", still readable.
    const closed = await s.callApp(leadId, "agents.close", { name: "api" });
    expect(closed).toMatchObject({
      ok: true,
      result: { name: "api", closed: true, outcome: "completed" },
    });
    expect(s.store.session(apiRes.result.sessionId).archived).toBe(true);
    const closedRead = (await s.callApp(leadId, "agents.read", {
      name: "api",
    })) as { ok: true; result: { state: string; outcome: string; finalMessage: string } };
    expect(closedRead.result).toMatchObject({
      state: "closed",
      outcome: "completed",
      finalMessage: "STATUS: DONE\nAPI ready",
    });

    // Stop batch -> holds queued messages and does not wake lead.
    const stopped = await s.callApp(leadId, "agents.stop", { name: "batch" });
    expect(stopped).toMatchObject({ ok: true, result: { stopped: true } });
    await vi.waitFor(() =>
      expect(s.store.session(grokRes.result.sessionId).status).toBe("idle"),
    );
    const listAfterStop = (await s.callApp(leadId, "agents.list", {})) as {
      ok: true;
      result: {
        agents: Array<{ name: string; heldMessages?: number }>;
        closedAgents: number;
        closedAgentNames: string[];
      };
    };
    expect(listAfterStop.result.agents[0].heldMessages).toBe(1);
    expect(listAfterStop.result.closedAgents).toBe(1);
    expect(listAfterStop.result.closedAgentNames).toEqual(["api"]);

    batchTurn.finish();
  });

  it("delivers consolidated wake-ups, enforces MAX_WAKEUPS=60, and resets on user message", async () => {
    const s = await setup({ withRelay: false, steerable: false });
    const leadId = s.createLead("grok", true);

    // Start agent while lead is idle (simulating lead finished its turn).
    const started = (await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Work", workspace: "shared" },
      "req-wake",
    )) as { ok: true; result: { sessionId: string } };
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    const childTurn = s.turns[0];

    childTurn.input.onEvent({ type: "message.delta", text: "Completed step 1" });
    childTurn.finish();

    // Host automatically wakes idle lead with internal orchestration update turn.
    await vi.waitFor(() =>
      expect(s.turns.some((t) => t.sessionId === leadId)).toBe(true),
    );
    const wakeTurn = s.turns.find((t) => t.sessionId === leadId)!;
    expect(wakeTurn.input.text).toContain("[Orchestration update] api finished");
    expect(wakeTurn.input.text).toContain("Completed step 1");
    expect(wakeTurn.input.text).toContain("<monocode_orchestration>");
    expect(s.engine.appAccess(leadId)).toBe(true);

    const wakeBlock = s.store
      .session(leadId)
      .session.blocks.at(-1) as HostBlock;
    expect(wakeBlock.internal).toBe(true);
    expect(wakeBlock.origin).toBe("orchestration");
    expect(s.store.orchestrationLead(leadId)?.wakeups).toBe(1);
    wakeTurn.finish();
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));

    // Set wakeups to MAX_WAKEUPS - 1 (59) so next wake-up is the 60th (last).
    s.store.upsertOrchestrationLead(leadId, { wakeups: MAX_WAKEUPS - 1 });
    await s.callApp(leadId, "agents.prompt", { name: "api", prompt: "Step 2" });
    await vi.waitFor(() => expect(s.turns).toHaveLength(3));
    s.turns[2].input.onEvent({ type: "message.delta", text: "Step 2 done" });
    s.turns[2].finish();

    await vi.waitFor(() => expect(s.turns).toHaveLength(4));
    expect(s.turns[3].input.text).toContain(
      "This is the last automatic update until the user writes to you",
    );
    expect(s.store.orchestrationLead(leadId)?.wakeups).toBe(MAX_WAKEUPS);
    s.turns[3].finish();
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));

    // 61st event must NOT trigger an automatic wake-up.
    await s.callApp(leadId, "agents.prompt", { name: "api", prompt: "Step 3" });
    await vi.waitFor(() => expect(s.turns).toHaveLength(5));
    s.turns[4].input.onEvent({ type: "message.delta", text: "Step 3 done" });
    s.turns[4].finish();
    await vi.waitFor(() =>
      expect(s.store.session(started.result.sessionId).status).toBe("idle"),
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(s.turns).toHaveLength(5);

    // Real non-internal user message resets wakeups back to 0.
    s.engine.command({
      type: "send",
      commandId: "real-user-msg",
      sessionId: leadId,
      text: "Keep going",
    });
    expect(s.store.orchestrationLead(leadId)?.wakeups).toBe(0);
    await vi.waitFor(() => expect(s.turns).toHaveLength(6));
    s.turns[5].finish();
  });

  it("persists roster across host restart and tells the lead which agents the restart stopped", async () => {
    const s = await setup({ withRelay: false, steerable: false });
    const leadId = s.createLead("grok", true);
    const started = (await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Long task", workspace: "shared" },
      "req-restart",
    )) as { ok: true; result: { sessionId: string } };
    const childId = started.result.sessionId;
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));

    // Simulate host restart while child session is running.
    s.orchestration.close();
    const runningSnapshot = s.store.session(childId);
    expect(runningSnapshot.status).toBe("running");
    await s.engine.close();
    s.store.close();

    // Reopen fresh HostEngine + HostOrchestration on the same SQLite database.
    const store2 = new HostStore(s.dbPath);
    const turns2: SendTurnInput[] = [];
    const provider2: HostProvider = {
      send: vi.fn(async (input) => {
        turns2.push(input);
      }),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      bind: vi.fn(),
      approve: vi.fn(),
      answer: vi.fn(),
    };
    const engine2 = new HostEngine(store2, { grok: provider2, claude: provider2 });
    const orch2 = new HostOrchestration({
      engine: engine2,
      providers: ["grok", "claude"],
      catalogs: async () => ({ models: {}, errors: {} }),
      appCli: () => "monocode-host",
      restartWakeDelayMs: 10,
    });
    cleanups.push(async () => {
      orch2.close();
      await engine2.close();
      store2.close();
    });

    const recoveredChild = store2.session(childId);
    expect(recoveredChild.status).toBe("interrupted");
    const lastBlock = recoveredChild.session.blocks.at(-1) as HostBlock;
    expect(lastBlock.interrupted).toBe(true);
    expect(lastBlock.notice).toBe("interrupt");

    const roster = orch2.roster(leadId);
    expect(roster.enabled).toBe(true);
    expect(roster.live).toBe(false);
    expect(roster.agents[0]).toMatchObject({
      name: "api",
      sessionId: childId,
      status: "stopped",
    });

    // The lead hears that the restart stopped api (not that it finished),
    // and api itself is not restarted behind its lead's back.
    await vi.waitFor(() =>
      expect(turns2.some((t) => t.sessionId === leadId)).toBe(true),
    );
    const wake = turns2.find((t) => t.sessionId === leadId)!;
    expect(wake.text).toContain("[Orchestration update] api stopped");
    expect(wake.text).toContain("api was stopped (MonoCode Host restarted).");
    expect(wake.text).not.toContain("api finished");
    expect(turns2.filter((t) => t.sessionId === childId)).toHaveLength(0);

    // Clean up initial engine turn.
    s.turns[0].finish();
  });

  it("handles appClient calls end-to-end over AppRelay without a desktop", async () => {
    const s = await setup({ withRelay: true });
    const leadId = s.createLead("claude", true);
    s.engine.command({
      type: "send",
      commandId: "lead-turn",
      sessionId: leadId,
      text: "Check agents",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));

    const env = s.relay.environment(leadId);
    const listed = await appClient(["agents.list", "--request-id", "e2e-1"], env);
    expect(listed).toMatchObject({
      ok: true,
      requestId: "e2e-1",
      result: { agents: [], closedAgents: 0, closedAgentNames: [] },
    });
    s.turns[0].finish();
  });

  it("guards Chats (~) leads against git worktrees and suppresses $HOME branch leakage", async () => {
    const s = await setup({ withRelay: false });

    // Simulate a dotfiles git repository living directly in $HOME.
    const fakeHome = join(s.directory, "fake-home");
    mkdirSync(fakeHome, { recursive: true });
    initGitRepo(fakeHome);
    const canonicalHome = realpathSync(fakeHome);
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    });

    const lead = s.engine.command({
      type: "create",
      commandId: "create-chats-lead",
      projectId: CHATS_PROJECT_ID,
      harness: "claude",
      model: "claude:sonnet-5",
      runtimeMode: "supervised",
      orchestrator: true,
    });
    const leadId = lead.sessionId;

    // worktrees.list returns empty without probing $HOME git repo.
    const listed = await s.callApp(leadId, "worktrees.list", {});
    expect(listed).toEqual({ ok: true, result: { worktrees: [] } });

    // worktrees.create is refused.
    await expect(
      s.callApp(leadId, "worktrees.create", { branch: "bad-branch" }),
    ).rejects.toThrow("Chats do not support git worktrees");

    // Explicit worktree workspace, base, or foreign checkout are all refused.
    await expect(
      s.callApp(leadId, "agents.start", {
        name: "wt-agent",
        prompt: "Try worktree",
        workspace: "worktree",
      }),
    ).rejects.toThrow("Chats do not support git worktrees");
    await expect(
      s.callApp(leadId, "agents.start", {
        name: "base-agent",
        prompt: "Try base",
        base: "main",
      }),
    ).rejects.toThrow("Chats do not support git worktrees");
    await expect(
      s.callApp(leadId, "agents.start", {
        name: "other-agent",
        prompt: "Try other checkout",
        checkout: s.repoDir,
      }),
    ).rejects.toThrow("Chats do not support git worktrees");

    // Default workspace (omitted) runs shared in homedir() with no worktree and no branch leakage.
    const started = (await s.callApp(
      leadId,
      "agents.start",
      {
        name: "helper",
        prompt: "Draft a note",
      },
      "req-chats-default",
    )) as {
      ok: true;
      result: {
        name: string;
        sessionId: string;
        checkout: string;
        branch: string | null;
      };
    };
    expect(started.ok).toBe(true);
    expect(started.result.checkout).toBe(canonicalHome);
    expect(started.result.branch).toBeNull();

    const childId = started.result.sessionId;
    await vi.waitFor(() =>
      expect(s.turns.some((t) => t.sessionId === childId)).toBe(true),
    );
    const childTurn = s.turns.find((t) => t.sessionId === childId)!;
    expect(childTurn.input.cwd).toBe(canonicalHome);
    expect(childTurn.input.text).not.toContain("(branch main)");

    // Confirm no extra git worktree was created in $HOME.
    const gitWorktreeList = execFileSync(
      "git",
      ["worktree", "list", "--porcelain"],
      {
        cwd: fakeHome,
        env: gitEnv,
        encoding: "utf8",
      },
    );
    expect(gitWorktreeList.match(/^worktree /gm)).toHaveLength(1);

    // Persisted agent record, agents.list, and buildInfo/roster all omit branch.
    const agentRows = s.store.orchestrationAgents(leadId);
    expect(agentRows).toHaveLength(1);
    expect(agentRows[0].branch).toBeUndefined();

    const listedAgents = (await s.callApp(leadId, "agents.list", {})) as {
      ok: true;
      result: { agents: Array<Record<string, unknown>> };
    };
    expect(listedAgents.result.agents[0].branch).toBeUndefined();

    const rosterOpen = s.orchestration.roster(leadId);
    expect(rosterOpen.agents).toHaveLength(1);
    expect(rosterOpen.agents[0].branch).toBeUndefined();

    // Even if a provider or legacy record carries a branch on a Chats child session,
    // buildInfo() and agents.list still suppress branch on open and closed entries.
    const childSnapshot = s.store.session(childId);
    s.store.save(
      {
        ...childSnapshot,
        revision: childSnapshot.revision + 1,
        session: { ...childSnapshot.session, branch: "main" },
      },
      { type: "test.branch" },
    );
    expect(s.orchestration.roster(leadId).agents[0].branch).toBeUndefined();
    expect(
      (
        (await s.callApp(leadId, "agents.list", {})) as {
          ok: true;
          result: { agents: Array<Record<string, unknown>> };
        }
      ).result.agents[0].branch,
    ).toBeUndefined();

    s.orchestration.closeAgent(leadId, "helper");
    const rosterClosed = s.orchestration.roster(leadId);
    expect(rosterClosed.agents).toHaveLength(1);
    expect(rosterClosed.agents[0].status).toBe("closed");
    expect(rosterClosed.agents[0].branch).toBeUndefined();

    childTurn.finish();
  });
});

describe("updates the lead never read", () => {
  const startAgentAndLeadTurn = async (s: Awaited<ReturnType<typeof setup>>) => {
    const leadId = s.createLead("claude", true);
    await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Work", workspace: "shared" },
      "req-api",
    );
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    s.engine.command({
      type: "send",
      commandId: "lead-own-turn",
      sessionId: leadId,
      text: "Integrate as they land",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    return leadId;
  };

  it("holds an update a stopped lead turn never read until the user writes", async () => {
    const s = await setup({ withRelay: false });
    const steer = s.claudeProvider.steer as ReturnType<typeof vi.fn>;
    steer.mockImplementation(async () => {
      throw new TurnNotReadyError("not ready");
    });
    const leadId = await startAgentAndLeadTurn(s);

    s.turns[0].input.onEvent({ type: "message.delta", text: "API done" });
    s.turns[0].finish();
    // The update is steered into the lead's running turn, which never takes it.
    await vi.waitFor(() => expect(steer).toHaveBeenCalled());
    const runId = s.store.session(leadId).runId!;
    s.engine.command({
      type: "cancel",
      commandId: "user-stop",
      sessionId: leadId,
      runId,
    });
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));
    await new Promise((r) => setTimeout(r, 60));
    const blocks = s.store.session(leadId).session.blocks;
    expect(
      blocks.some((b) => b.text?.includes("Your last message arrived")),
    ).toBe(false);
    // Stopped by the user: no wake-up turn restarts the lead on its own.
    expect(s.turns).toHaveLength(2);

    steer.mockImplementation(async (input: SteerTurnInput) => {
      s.steers.push(input);
    });
    s.engine.command({
      type: "send",
      commandId: "user-again",
      sessionId: leadId,
      text: "What happened?",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(3));
    s.turns[2].input.onAccepted?.();
    await vi.waitFor(() =>
      expect(
        s.steers.some((input) =>
          input.text.includes("[Orchestration update] api finished"),
        ),
      ).toBe(true),
    );
    s.turns[2].finish();
  });

  it("sends an update the lead's agent refused as the next turn", async () => {
    const s = await setup({ withRelay: false });
    const steer = s.claudeProvider.steer as ReturnType<typeof vi.fn>;
    steer.mockImplementation(async () => {
      throw new Error("could not take it");
    });
    const leadId = await startAgentAndLeadTurn(s);
    s.turns[1].input.onAccepted?.();

    s.turns[0].input.onEvent({ type: "message.delta", text: "API done" });
    s.turns[0].finish();
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 60));
    // The refused run is not steered again.
    expect(steer).toHaveBeenCalledTimes(1);
    expect(s.turns).toHaveLength(2);

    s.turns[1].finish();
    await vi.waitFor(() => expect(s.turns).toHaveLength(3));
    expect(s.turns[2].sessionId).toBe(leadId);
    expect(s.turns[2].input.text).toContain("[Orchestration update] api finished");
    expect(s.turns[2].input.text).toContain("API done");
    s.turns[2].finish();
  });
});

describe("wake-up budget", () => {
  it("starts over while the lead answers its updates, and caps one that does not", async () => {
    const s = await setup({ withRelay: false, steerable: false });
    const leadId = s.createLead("grok", true);
    await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Work", workspace: "shared" },
      "req-budget",
    );
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    s.turns[0].finish();
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    s.turns[1].input.onEvent({ type: "message.delta", text: "Merged api." });
    s.turns[1].finish();
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));

    // A budget spent by earlier runs: the lead answered since, so it goes on.
    s.store.upsertOrchestrationLead(leadId, { wakeups: MAX_WAKEUPS });
    await s.callApp(leadId, "agents.prompt", { name: "api", prompt: "Next" });
    await vi.waitFor(() => expect(s.turns).toHaveLength(3));
    s.turns[2].finish();
    await vi.waitFor(() => expect(s.turns).toHaveLength(4));
    expect(s.turns[3].sessionId).toBe(leadId);
    expect(s.turns[3].input.text).not.toContain("This is the last automatic update");
    expect(s.store.orchestrationLead(leadId)?.wakeups).toBe(1);
    // This time the lead ends its turn without answering.
    s.turns[3].finish();
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));

    s.store.upsertOrchestrationLead(leadId, { wakeups: MAX_WAKEUPS });
    await s.callApp(leadId, "agents.prompt", { name: "api", prompt: "Again" });
    await vi.waitFor(() => expect(s.turns).toHaveLength(5));
    s.turns[4].finish();
    await new Promise((r) => setTimeout(r, 80));
    expect(s.turns).toHaveLength(5);
    expect(s.store.orchestrationLead(leadId)?.wakeups).toBe(MAX_WAKEUPS);
  });
});

describe("lead sandboxes", () => {
  it("lets only a lead's turns reach the app relay through a network-denying sandbox", async () => {
    const s = await setup({ withRelay: true });
    const leadId = s.createLead("codex", true);
    const threadId = s.createLead("codex", false);
    s.engine.command({
      type: "send",
      commandId: "thread-turn",
      sessionId: threadId,
      text: "Just a question",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    expect(s.turns[0].input.controlsAgents).toBe(false);
    s.turns[0].finish();

    s.engine.command({
      type: "send",
      commandId: "lead-turn",
      sessionId: leadId,
      text: "Plan the work",
      mode: "orchestrator",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    expect(s.turns[1].input.controlsAgents).toBe(true);

    await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Work", workspace: "shared" },
      "req-sandbox",
    );
    await vi.waitFor(() => expect(s.turns).toHaveLength(3));
    expect(s.turns[2].input.controlsAgents).toBe(false);
    s.turns[2].finish();
    s.turns[1].finish();
  });
});

describe("allow for this session", () => {
  it("offers session where the agent can remember it and passes it to the agent", async () => {
    const s = await setup({ withRelay: false });
    const leadId = s.createLead("claude", true);
    await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Work", workspace: "shared" },
      "req-session",
    );
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    const agent = s.turns[0];
    agent.input.onEvent({
      type: "approval.requested",
      requestId: 1,
      title: "npm test",
      kind: "execute",
      callId: "call-1",
      canRemember: true,
      remembers: ["Bash(npm test:*)"],
    });
    agent.input.onEvent({
      type: "approval.requested",
      requestId: 2,
      title: "rm build",
      kind: "execute",
      callId: "call-2",
    });
    await vi.waitFor(() => {
      const listed = s.orchestration.agentRequests(leadId);
      expect(listed).toHaveLength(2);
    });
    const list = (await s.callApp(leadId, "agents.list", {})) as {
      ok: true;
      result: { agents: Array<{ needsInput: Array<Record<string, unknown>> }> };
    };
    const [remembered, once] = list.result.agents[0].needsInput;
    expect(remembered).toMatchObject({
      requestId: "1",
      decisions: ["allow", "session", "deny"],
      sessionAllows: ["Bash(npm test:*)"],
    });
    expect(once).toMatchObject({ requestId: "2", decisions: ["allow", "deny"] });
    expect(once.sessionAllows).toBeUndefined();

    const approve = s.claudeProvider.approve as ReturnType<typeof vi.fn>;
    const first = (await s.callApp(leadId, "agents.approve", {
      name: "api",
      requestId: "1",
      decision: "session",
    })) as { ok: true; result: { decided: string } };
    expect(first.result.decided).toBe("session");
    expect(approve).toHaveBeenLastCalledWith(expect.any(String), 1, "session");
    const second = (await s.callApp(leadId, "agents.approve", {
      name: "api",
      requestId: "2",
      decision: "session",
    })) as { ok: true; result: { decided: string } };
    expect(second.result.decided).toBe("allow");
    expect(approve).toHaveBeenLastCalledWith(expect.any(String), 2, "allow");
    const blocks = s.store.session(
      s.orchestration.roster(leadId).agents[0].sessionId,
    ).session.blocks;
    expect(
      blocks.filter((b) => b.approval).map((b) => b.approval?.decided),
    ).toEqual(["allow", "allow"]);
    agent.finish();
  });
});

describe("read-only agents", () => {
  it("runs a read-only Pi agent with read-only tools on every turn", async () => {
    const s = await setup({ withRelay: false, withPi: true });
    const leadId = s.createLead("claude", true);
    await s.callApp(
      leadId,
      "agents.start",
      {
        name: "reader",
        prompt: "Read the code",
        harness: "pi",
        workspace: "shared",
        runtimeMode: "read-only",
      },
      "req-pi-read-only",
    );
    await s.callApp(
      leadId,
      "agents.start",
      { name: "writer", prompt: "Write the code", harness: "pi", workspace: "shared" },
      "req-pi-writer",
    );
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    const reader = s.turns.find((t) => t.input.text.includes("Read the code"))!;
    const writer = s.turns.find((t) => t.input.text.includes("Write the code"))!;
    expect(reader.input.intent).toBe("plan");
    expect(writer.input.intent).toBeUndefined();
    reader.finish();
    writer.finish();
    await vi.waitFor(() =>
      expect(s.store.session(reader.sessionId).status).toBe("idle"),
    );
    await s.callApp(leadId, "agents.prompt", { name: "reader", prompt: "And the tests" });
    await vi.waitFor(() =>
      expect(s.turns.some((t) => t.input.text === "And the tests")).toBe(true),
    );
    expect(s.turns.find((t) => t.input.text === "And the tests")!.input.intent).toBe(
      "plan",
    );
    s.turns.forEach((turn) => turn.finish());
  });

  it("denies every approval a read-only agent asks for without waking its lead", async () => {
    const s = await setup({ withRelay: false });
    const leadId = s.createLead("claude", true);
    const started = (await s.callApp(
      leadId,
      "agents.start",
      {
        name: "scout",
        prompt: "Look around",
        workspace: "shared",
        runtimeMode: "read-only",
      },
      "req-read-only",
    )) as { ok: true; result: { sessionId: string; runtimeMode: string } };
    expect(started.result.runtimeMode).toBe("read-only");
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    expect(s.turns[0].input.text).toContain("MonoCode denies every approval");
    s.turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 4,
      title: "Edit README.md",
      kind: "edit",
      callId: "edit-1",
    });
    const approve = s.claudeProvider.approve as ReturnType<typeof vi.fn>;
    await vi.waitFor(() =>
      expect(approve).toHaveBeenCalledWith(started.result.sessionId, 4, "deny"),
    );
    const list = (await s.callApp(leadId, "agents.list", {})) as {
      ok: true;
      result: { agents: Array<Record<string, unknown>> };
    };
    expect(list.result.agents[0]).toMatchObject({
      name: "scout",
      runtimeMode: "read-only",
      state: "working",
    });
    expect(list.result.agents[0].needsInput).toBeUndefined();
    await new Promise((r) => setTimeout(r, 60));
    // The lead heard nothing about it.
    expect(s.turns.filter((t) => t.sessionId === leadId)).toHaveLength(0);
    expect(s.store.orchestrationAgentBySession(started.result.sessionId)?.readOnly).toBe(true);
    s.turns[0].finish();
  });
});

describe("revealing agents on the desktop", () => {
  it("hands agents.open and reveal to the desktop that follows the lead", async () => {
    const s = await setup({ withRelay: true });
    const leadId = s.createLead("claude", true);
    s.engine.command({
      type: "send",
      commandId: "lead-turn-open",
      sessionId: leadId,
      text: "Start an agent",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(1));
    // The desktop follows the lead: it syncs the session, nothing is pending yet.
    s.relay.noteFollower(leadId);
    expect(s.relay.pendingCount(leadId)).toBe(0);

    const started = (await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Work", workspace: "shared", reveal: true },
      "req-reveal",
    )) as { ok: true; result: { sessionId: string } };
    const revealed = s.relay.take(leadId);
    expect(revealed).toEqual([
      expect.objectContaining({
        requestId: "req-reveal-reveal",
        action: "agents.open",
        input: { name: "api", sessionId: started.result.sessionId },
      }),
    ]);
    s.relay.reply(leadId, revealed[0].id, { ok: true, result: { opened: true } });

    const env = s.relay.environment(leadId);
    const opening = appClient(
      ["agents.open", "--json", JSON.stringify({ name: "api" }), "--request-id", "open-1"],
      env,
    );
    await vi.waitFor(() => expect(s.relay.pendingCount(leadId)).toBe(1));
    const [call] = s.relay.take(leadId);
    expect(call).toMatchObject({
      action: "agents.open",
      input: { name: "api", sessionId: started.result.sessionId },
    });
    s.relay.reply(leadId, call.id, {
      ok: true,
      result: { name: "api", opened: true },
    });
    await expect(opening).resolves.toMatchObject({
      ok: true,
      requestId: "open-1",
      result: { opened: true },
    });
    s.turns.forEach((turn) => turn.finish());
  });
});

describe("host restarts", () => {
  it("keeps undelivered updates and queued follow-ups across a restart", async () => {
    const s = await setup({ withRelay: false, steerable: false });
    const leadId = s.createLead("grok", true);
    const api = (await s.callApp(
      leadId,
      "agents.start",
      { name: "api", prompt: "Work", workspace: "shared" },
      "req-api-restart",
    )) as { ok: true; result: { sessionId: string } };
    await s.callApp(
      leadId,
      "agents.start",
      { name: "web", prompt: "Work too", workspace: "shared" },
      "req-web-restart",
    );
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    // The lead is busy and cannot take a steer, so api's update waits.
    s.engine.command({
      type: "send",
      commandId: "lead-busy",
      sessionId: leadId,
      text: "Keep integrating",
    });
    await vi.waitFor(() => expect(s.turns).toHaveLength(3));
    const queued = (await s.callApp(leadId, "agents.prompt", {
      name: "web",
      prompt: "Then add tests",
      mode: "queue",
    })) as { ok: true; result: { delivered: string } };
    expect(queued.result.delivered).toBe("queued");
    const apiTurn = s.turns.find((t) => t.sessionId === api.result.sessionId)!;
    apiTurn.input.onEvent({ type: "message.delta", text: "API shipped" });
    apiTurn.finish();
    await vi.waitFor(() =>
      expect(s.store.session(api.result.sessionId).status).toBe("idle"),
    );

    s.orchestration.close();
    await s.engine.close();
    s.store.close();

    const store2 = new HostStore(s.dbPath);
    const turns2: SendTurnInput[] = [];
    const provider2: HostProvider = {
      send: vi.fn(async (input) => {
        turns2.push(input);
      }),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      bind: vi.fn(),
      approve: vi.fn(),
      answer: vi.fn(),
    };
    const engine2 = new HostEngine(store2, { grok: provider2 });
    const orch2 = new HostOrchestration({
      engine: engine2,
      providers: ["grok"],
      catalogs: async () => ({ models: {}, errors: {} }),
      appCli: () => "monocode-host",
      restartWakeDelayMs: 10,
    });
    cleanups.push(async () => {
      orch2.close();
      await engine2.close();
      store2.close();
    });

    await vi.waitFor(() =>
      expect(turns2.some((t) => t.sessionId === leadId)).toBe(true),
    );
    const wake = turns2.find((t) => t.sessionId === leadId)!.text;
    expect(wake).toContain("api finished");
    expect(wake).toContain("API shipped");
    expect(wake).toContain("web was stopped (MonoCode Host restarted).");
    const listed = (await orch2.handleAppCall({
      sessionId: leadId,
      requestId: "list-after-restart",
      action: "agents.list",
      input: {},
    })) as { ok: true; result: { agents: Array<Record<string, unknown>> } };
    const web = listed.result.agents.find((a) => a.name === "web")!;
    expect(web).toMatchObject({ state: "stopped", heldMessages: 1 });
  });
});
