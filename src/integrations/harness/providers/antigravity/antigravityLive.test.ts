import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TurnNotReadyError, type HarnessEvent, type SendTurnInput } from "../../core/types";
import { modelsFor, resetHarnessModelOverlays } from "../../../../features/sessions/model/models";
import { CUSTOM_OPTION_ID } from "../../../../features/sessions/model/userQuestion";

const mock = vi.hoisted(() => {
  const listeners = new Map<string, (line: string) => void>();
  const exits = new Map<string, (code: number | null) => void>();
  return {
    listeners,
    exits,
    sent: [] as { thread: string; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }[],
    spawn: vi.fn(async () => undefined),
    // killChild unwatches in the real bridge; mirror that so a killed
    // generation can never deliver output again.
    kill: vi.fn(async (id: string) => {
      listeners.delete(id);
      exits.delete(id);
    }),
    fail: new Set<string>(),
    silent: new Set<string>(),
    autoPrompt: false,
    promptStop: "end_turn",
    blockWrites: false,
    resolveGates: null as Array<() => void> | null,
    setupConfigOptions: null as unknown[] | null,
    setupModes: null as unknown,
    failModeIds: new Map<string, string>(),
    setConfigResult: null as unknown,
    fetchSwarm: vi.fn(async () => null as unknown),
  };
});
vi.mock("../../../../features/sessions/model/antigravitySwarm", () => ({
  fetchAntigravitySwarm: (...args: unknown[]) => mock.fetchSwarm(...args),
}));
vi.mock("../../../../platform/tauri/fs", () => ({ homeDir: async () => "/home/test" }));
vi.mock("../../core/child", () => ({
  resolveAntigravityBinary: async () => {
    if (mock.resolveGates) {
      await new Promise<void>((resolve) => mock.resolveGates.push(resolve));
    }
    return { path: "/fake/agy", args: ["acp"] };
  },
  spawnChild: mock.spawn,
  killChild: mock.kill,
  unwatchChild: (id: string) => {
    mock.listeners.delete(id);
    mock.exits.delete(id);
  },
  watchChild: (id: string, line: (line: string) => void, exit?: (code: number | null) => void) => {
    mock.listeners.set(id, line);
    if (exit) mock.exits.set(id, exit);
  },
  writeChild: async (thread: string, line: string) => {
    const message = JSON.parse(line);
    mock.sent.push({ thread, ...message });
    if (mock.blockWrites) return new Promise<void>(() => undefined);
    if (!message.method || message.id == null) return;
    if (mock.silent.has(message.method)) return;
    if (message.method === "session/prompt" && !mock.autoPrompt) return;
    queueMicrotask(() => {
      const method = message.method;
      if (mock.fail.has(method)) {
        mock.listeners.get(thread)?.(JSON.stringify({ jsonrpc: "2.0", id: message.id,
          error: { code: -32601, message: method === "session/new" ? "Authentication required" : "unsupported" },
        }));
        return;
      }
      if (method === "session/set_mode" && typeof message.params?.modeId === "string" && mock.failModeIds.has(message.params.modeId)) {
        mock.listeners.get(thread)?.(JSON.stringify({ jsonrpc: "2.0", id: message.id,
          error: { code: -32602, message: mock.failModeIds.get(message.params.modeId)! },
        }));
        return;
      }
      if (method === "session/load") {
        mock.listeners.get(thread)?.(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "OLD HISTORY" } } },
        }));
      }
      const setup = {
        sessionId: "provider-session",
        ...(mock.setupModes != null ? { modes: mock.setupModes } : {}),
        configOptions: mock.setupConfigOptions ?? [
          { id: "model", category: "model", currentValue: "gemini-m1", options: [
            { value: "gemini-m1", name: "Model One" }, { value: "gemini-m2", name: "Model Two" },
          ] },
          { id: "thinking", category: "thought_level", currentValue: "low", options: [
            { value: "low", name: "Low" }, { value: "high", name: "High" },
          ] },
        ],
      };
      const result = ["session/new", "session/load", "session/resume"].includes(method)
        ? setup
        : method === "session/prompt"
          ? { stopReason: mock.promptStop }
          : method === "session/set_config_option" && mock.setConfigResult != null
            ? mock.setConfigResult
          : {};
      mock.listeners.get(thread)?.(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  },
}));

const agy = await import("./antigravity");
const { antigravityAdapter } = await import("./antigravityAdapter");
const { refreshAntigravityCatalog } = await import("./antigravityCatalog");

const providers = [
  { id: "antigravity", send: agy.sendAntigravityTurn, steer: agy.steerAntigravityTurn, cancel: agy.cancelAntigravityTurn,
    stop: agy.stopAntigravitySession, forget: agy.forgetAntigravitySession,
    bind: agy.bindAntigravitySession, respond: agy.respondAntigravityApproval,
    refresh: refreshAntigravityCatalog, path: "/fake/agy", args: ["acp"] as string[], plan: "plan", auth: "agy` once" },
] as const;

// Each spawned generation registers under a scoped child key `thread#n`.
const childKeys = () =>
  [...mock.listeners.keys()].filter((key) => key.startsWith("thread#"));
const liveKey = () => childKeys().at(-1)!;
const childListener = () => mock.listeners.get(liveKey())!;
const genKey = expect.stringMatching(/^thread#\d+$/);

function permission(kind = "execute", id: number | string = 100) {
  childListener()(JSON.stringify({ jsonrpc: "2.0", id,
    method: "session/request_permission", params: {
      toolCall: { toolCallId: "tool-1", title: "Do work", kind },
      options: [ { optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" } ],
    },
  }));
}
function elicitation(
  id: number | string = "1",
  params: Record<string, unknown> = {
    sessionId: "provider-session",
    toolCallId: "call_ask_1",
    mode: "form",
    message: "The agent has 2 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Favorite color?",
          oneOf: [
            { const: "1", title: "(Recommended) Blue" },
            { const: "2", title: "Green" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Favorite color?",
        },
        q2: {
          type: "array",
          title: "Pick fruits",
          items: {
            anyOf: [
              { const: "1", title: "Apple" },
              { const: "2", title: "Banana" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Pick fruits",
        },
      },
    },
  },
) {
  childListener()(JSON.stringify({ jsonrpc: "2.0", id, method: "elicitation/create", params }));
}
function finishPrompt() {
  const prompt = mock.sent.findLast((message) => message.method === "session/prompt")!;
  childListener()(JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: mock.promptStop } }));
}
function promptCalls() {
  return mock.sent.filter((message) => message.method === "session/prompt");
}
function respondPrompt(id: number | string, result: Record<string, unknown> = { stopReason: "end_turn" }) {
  childListener()(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
function failPrompt(id: number | string, message = "steer failed", code = -32602) {
  childListener()(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}
function emitUpdate(update: Record<string, unknown>) {
  childListener()(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update } }));
}
const responseMessage = (id: number | string = 100) =>
  mock.sent.findLast((message) => message.id === id && message.result !== undefined);
const response = (id: number | string = 100) => responseMessage(id)?.result;
const waitPrompt = () => vi.waitFor(() => expect(mock.sent.some((m) => m.method === "session/prompt")).toBe(true));
const flush = async () => {
  for (let i = 0; i < 100; i++) await Promise.resolve();
};

describe.each(providers)("$id offline ACP transport", (provider) => {
  let events: HarnessEvent[];
  let input: SendTurnInput;
  beforeEach(() => {
    mock.sent.length = 0;
    mock.fail.clear();
    mock.silent.clear();
    mock.autoPrompt = false;
    mock.promptStop = "end_turn";
    mock.blockWrites = false;
    mock.resolveGates = null;
    mock.setupConfigOptions = null;
    mock.setupModes = null;
    mock.failModeIds.clear();
    mock.setConfigResult = null;
    mock.spawn.mockClear();
    mock.kill.mockClear();
    mock.fetchSwarm.mockReset().mockResolvedValue(null);
    events = [];
    input = { sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "hi",
      runtimeMode: "supervised", onEvent: (event) => events.push(event) };
  });
  afterEach(async () => {
    await provider.forget("thread");
    resetHarnessModelOverlays();
  });

  it("spawns the exact endpoint, sends settings/images and routes real approvals", async () => {
    const turn = provider.send({ ...input, modelSettings: { effort: "high" }, attachments: [
      { id: "img", name: "img.png", kind: "image", mimeType: "image/png", size: 4, data: "aGV5" },
    ] });
    await waitPrompt();
    expect(mock.spawn).toHaveBeenCalledWith(
      genKey,
      provider.path,
      provider.args,
      "/repo",
      undefined,
      provider.id,
    );
    expect(mock.sent.find((m) => m.method === "initialize")?.params).toMatchObject({ protocolVersion: 1 });
    expect(mock.sent.find((m) => m.method === "session/set_config_option")?.params)
      .toMatchObject({ configId: "thinking", value: "high" });
    expect(mock.sent.find((m) => m.method === "session/prompt")?.params?.prompt)
      .toMatchObject([{ type: "text", text: "hi" }, { type: "image", data: "aGV5" }]);
    expect(mock.sent.find((m) => m.method === "session/new")?.params?.cwd).toBe("/repo");
    permission();
    await vi.waitFor(() => expect(events.some((e) => e.type === "approval.requested")).toBe(true));
    expect(response()).toBeUndefined();
    provider.respond("thread", 100, "allow");
    await vi.waitFor(() => expect(response()).toEqual({ outcome: { outcome: "selected", optionId: "yes" } }));
    finishPrompt();
    await turn;
    expect(events).toContainEqual({ type: "session.providerBound", providerSessionId: "provider-session" });
    expect(events).toContainEqual({ type: "message.completed" });
  });

  it("denies edits in plan intent even with full access selected", async () => {
    const turn = provider.send({ ...input, runtimeMode: "full-access", intent: "plan" });
    await waitPrompt();
    expect(mock.sent.find((m) => m.method === "session/set_mode")?.params?.modeId).toBe(provider.plan);
    permission("edit");
    await vi.waitFor(() => expect(response()).toEqual({ outcome: { outcome: "selected", optionId: "no" } }));
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    finishPrompt();
    await turn;
  });

  it("rejects permission requests outside an active prompt", async () => {
    mock.autoPrompt = true;
    await provider.send({ ...input, runtimeMode: "full-access" });
    permission("execute", 101);
    await vi.waitFor(() =>
      expect(response(101)).toEqual({ outcome: { outcome: "cancelled" } }),
    );
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
    expect(events.some((event) => event.type === "tool.updated")).toBe(false);
  });

  it("cancels a pending approval and suppresses late text", async () => {
    const turn = provider.send(input);
    await waitPrompt();
    permission();
    await vi.waitFor(() => expect(events.some((e) => e.type === "approval.requested")).toBe(true));
    await provider.cancel("thread");
    await turn;
    await vi.waitFor(() => expect(response()).toEqual({ outcome: { outcome: "cancelled" } }));
    childListener()(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "late" } } },
    }));
    expect(events.some((e) => e.type === "message.delta")).toBe(false);
    expect(mock.sent.some((m) => m.method === "session/cancel")).toBe(true);
  });

  it("fails closed when the provider rejects mode selection", async () => {
    mock.fail.add("session/set_mode");
    await expect(provider.send(input)).rejects.toThrow("unsupported");
    expect(mock.sent.some((m) => m.method === "session/prompt")).toBe(false);
    expect(mock.kill).toHaveBeenCalledWith(genKey);
  });

  it("falls back full access to accept-edits when auto mode is unavailable and remembers it", async () => {
    mock.failModeIds.set(
      "auto",
      "Auto mode is not available: it needs the OS terminal sandbox and may not be rolled out to you yet",
    );
    const turn = provider.send({ ...input, runtimeMode: "full-access" });
    await waitPrompt();
    const firstSetModes = mock.sent
      .filter((m) => m.method === "session/set_mode")
      .map((m) => m.params?.modeId);
    expect(firstSetModes).toEqual(["auto", "accept-edits"]);
    // Full access still auto-approves permission prompts after falling back.
    permission("execute");
    await vi.waitFor(() => expect(response()).toEqual({ outcome: { outcome: "selected", optionId: "yes" } }));
    finishPrompt();
    await turn;

    // A subsequent full-access turn on the same live session skips the failing auto probe.
    mock.sent.length = 0;
    mock.autoPrompt = true;
    await provider.send({ ...input, runtimeMode: "full-access", text: "second" });
    expect(
      mock.sent.filter((m) => m.method === "session/set_mode").map((m) => m.params?.modeId),
    ).toEqual(["accept-edits"]);
  });

  it("proactively skips auto in full access when availableModes omits it", async () => {
    mock.setupModes = {
      availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "plan" }],
    };
    mock.autoPrompt = true;
    await provider.send({ ...input, runtimeMode: "full-access" });
    expect(
      mock.sent.filter((m) => m.method === "session/set_mode").map((m) => m.params?.modeId),
    ).toEqual(["accept-edits"]);
  });

  it("keeps auto mode strict when auto mode is unavailable and fails closed if fallback also fails", async () => {
    mock.failModeIds.set(
      "auto",
      "Auto mode is not available: it needs the OS terminal sandbox and may not be rolled out to you yet",
    );
    await expect(provider.send({ ...input, runtimeMode: "auto" })).rejects.toThrow("Auto mode is not available");
    expect(mock.sent.filter((m) => m.method === "session/set_mode").map((m) => m.params?.modeId)).toEqual(["auto"]);
    expect(mock.sent.some((m) => m.method === "session/prompt")).toBe(false);

    mock.sent.length = 0;
    mock.fail.add("session/set_mode");
    await expect(provider.send({ ...input, runtimeMode: "full-access" })).rejects.toThrow("unsupported");
    expect(mock.sent.some((m) => m.method === "session/prompt")).toBe(false);
  });

  it.each(["resume", "load", "new"])("uses the %s branch of session recovery without replay", async (branch) => {
    provider.bind("thread", "saved-session", "/repo");
    if (branch !== "resume") mock.fail.add("session/resume");
    if (branch === "new") mock.fail.add("session/load");
    mock.autoPrompt = true;
    await provider.send(input);
    const methods = mock.sent.map((m) => m.method);
    expect(methods).toContain("session/resume");
    expect(methods.includes("session/load")).toBe(branch !== "resume");
    expect(methods.includes("session/new")).toBe(branch === "new");
    expect(events.some((e) => e.type === "message.delta")).toBe(false);
  });

  it("parks and resumes, then forgets the provider binding", async () => {
    mock.autoPrompt = true;
    await provider.send(input);
    await provider.stop("thread");
    mock.sent.length = 0;
    await provider.send(input);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(true);
    await provider.forget("thread");
    mock.sent.length = 0;
    await provider.send(input);
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(true);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(false);
  });

  it("adds actionable authentication help and cleans up failed setup", async () => {
    mock.fail.add("session/new");
    await expect(provider.send(input)).rejects.toThrow(provider.auth);
    expect(mock.kill).toHaveBeenCalledWith(genKey);
  });

  it("probes catalogs over ACP once, kills the probe, and preserves models on failure", async () => {
    const first = provider.refresh();
    expect(provider.refresh()).toBe(first);
    await first;
    expect(modelsFor(provider.id).map((model) => model.nativeId)).toEqual(["gemini-m1", "gemini-m2"]);
    const probeId = mock.spawn.mock.calls
      .map(([id]) => id as string)
      .find((id) => id.startsWith(`monocode-${provider.id}-probe-`));
    expect(probeId).toBeTruthy();
    expect(mock.spawn).toHaveBeenCalledWith(
      probeId,
      provider.path,
      provider.args,
      "/home/test",
      undefined,
      provider.id,
    );
    expect(mock.kill).toHaveBeenCalledWith(probeId);
    expect(mock.listeners.has(probeId!)).toBe(false);
    mock.fail.add("session/new");
    await provider.refresh();
    expect(modelsFor(provider.id).map((model) => model.nativeId)).toEqual(["gemini-m1", "gemini-m2"]);
    expect(mock.sent.some((m) => m.method === "authenticate")).toBe(false);
  });

  it("serializes two concurrent first sends through one startup", async () => {
    mock.autoPrompt = true;
    const secondEvents: HarnessEvent[] = [];
    await Promise.all([
      provider.send(input),
      provider.send({ ...input, text: "second", onEvent: (e) => secondEvents.push(e) }),
    ]);
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    expect(mock.sent.filter((m) => m.method === "session/prompt")).toHaveLength(2);
    expect(secondEvents).toContainEqual({ type: "message.completed" });
  });

  it("keeps the running turn's listener and policy while a send is queued", async () => {
    const first = provider.send(input);
    await waitPrompt();
    const secondEvents: HarnessEvent[] = [];
    const second = provider.send({
      ...input, text: "next", runtimeMode: "full-access",
      onEvent: (e) => secondEvents.push(e),
    });
    permission();
    // The queued send's full-access mode must not auto-approve turn 1's prompt,
    // and turn 2's listener must not see turn 1's approval card.
    await vi.waitFor(() => expect(events.some((e) => e.type === "approval.requested")).toBe(true));
    expect(secondEvents.some((e) => e.type === "approval.requested")).toBe(false);
    expect(response()).toBeUndefined();
    provider.respond("thread", 100, "allow");
    await vi.waitFor(() => expect(response()).toBeTruthy());
    finishPrompt();
    await first;
    await vi.waitFor(() => expect(mock.sent.filter((m) => m.method === "session/prompt")).toHaveLength(2));
    finishPrompt();
    await second;
    expect(secondEvents).toContainEqual({ type: "message.completed" });
  });

  it("recycles the transport after a mid-prompt cancel instead of reusing it", async () => {
    const first = provider.send(input);
    await waitPrompt();
    await provider.cancel("thread");
    await first;
    mock.autoPrompt = true;
    mock.sent.length = 0;
    await provider.send({ ...input, text: "again" });
    expect(mock.kill).toHaveBeenCalledWith(genKey);
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    const methods = mock.sent.map((m) => m.method);
    expect(methods).toContain("session/resume");
    expect(methods).toContain("session/prompt");
    expect(events).toContainEqual({ type: "message.completed" });
  });

  it("reuses the live transport when a cancel landed between turns", async () => {
    mock.autoPrompt = true;
    await provider.send(input);
    await provider.cancel("thread");
    mock.sent.length = 0;
    await provider.send({ ...input, text: "again" });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(false);
    expect(mock.sent.filter((m) => m.method === "session/prompt")).toHaveLength(1);
  });

  it("flags a wedged prompt after two quiet minutes and recovers on resend", async () => {
    vi.useFakeTimers();
    try {
      const turn = provider.send(input);
      await flush();
      expect(mock.sent.some((m) => m.method === "session/prompt")).toBe(true);
      // Traffic resets the silence clock.
      await vi.advanceTimersByTimeAsync(119_000);
      childListener()(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "still here" } } },
      }));
      await vi.advanceTimersByTimeAsync(119_000);
      expect(events.some((e) => e.type === "status")).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(events.some((e) => e.type === "status" && /quiet/i.test(e.text))).toBe(true);
      // A pending approval is waiting on the user, not a stalled server: the
      // next turn after cancel must recycle onto a fresh transport.
      await provider.cancel("thread");
      await turn;
      vi.useRealTimers();
      mock.autoPrompt = true;
      await provider.send({ ...input, text: "recover" });
      expect(mock.spawn).toHaveBeenCalledTimes(2);
      expect(mock.sent.some((m) => m.method === "session/resume")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a pending approval and the turn when the process exits", async () => {
    const turn = provider.send(input);
    await waitPrompt();
    permission();
    await vi.waitFor(() => expect(events.some((e) => e.type === "approval.requested")).toBe(true));
    mock.exits.get(liveKey())!(1);
    await turn;
    await vi.waitFor(() =>
      expect(response()).toEqual({ outcome: { outcome: "cancelled" } }));
    expect(events).toContainEqual({ type: "session.ended", code: 1 });
    expect(events).toContainEqual({ type: "approval.resolved", requestId: 100, decision: "deny" });
  });

  it("fails a resume timeout instead of stacking a fresh session on top", async () => {
    provider.bind("thread", "saved-session", "/repo");
    mock.silent.add("session/resume");
    vi.useFakeTimers();
    try {
      const send = provider.send(input);
      const outcome = send.then(() => "resolved").catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(50_000);
      await expect(outcome).resolves.toMatch(/timed out/);
      expect(mock.sent.some((m) => m.method === "session/load")).toBe(false);
      expect(mock.sent.some((m) => m.method === "session/new")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats cancelled and refused stop reasons as ended turns, not completions", async () => {
    mock.autoPrompt = true;
    mock.promptStop = "cancelled";
    await provider.send(input);
    expect(events.some((e) => e.type === "message.completed")).toBe(false);
    mock.promptStop = "refusal";
    await provider.send(input);
    expect(events.some((e) => e.type === "session.error" && /refusal/.test(e.message))).toBe(true);
    mock.promptStop = "max_tokens";
    await provider.send(input);
    expect(events.some((e) => e.type === "session.error" && /max_tokens/.test(e.message))).toBe(true);
    expect(events.filter((e) => e.type === "message.completed")).toHaveLength(0);
  });

  it("stays quiet past the watchdog while an approval awaits the user", async () => {
    vi.useFakeTimers();
    try {
      const turn = provider.send(input);
      await flush();
      permission();
      await flush();
      expect(events.some((e) => e.type === "approval.requested")).toBe(true);
      // The approval wait is user time, not provider silence: no stall note.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(events.some((e) => e.type === "status")).toBe(false);
      provider.respond("thread", 100, "allow");
      await flush();
      finishPrompt();
      await vi.runAllTimersAsync();
      await turn;
      expect(events).toContainEqual({ type: "message.completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("recycles on a control timeout and resumes once", async () => {
    mock.silent.add("session/set_mode");
    vi.useFakeTimers();
    try {
      const turn = provider.send(input);
      await flush();
      const outcome = turn.then(() => "resolved").catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(16_000);
      await expect(outcome).resolves.toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
    mock.silent.delete("session/set_mode");
    mock.autoPrompt = true;
    mock.sent.length = 0;
    await provider.send({ ...input, text: "retry" });
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    const methods = mock.sent.map((m) => m.method);
    expect(methods.filter((m) => m === "session/resume")).toHaveLength(1);
    expect(methods).not.toContain("session/new");
  });

  it("keeps long-running prompts and mid-turn steered prompts alive past 31 minutes", async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const turn = provider.send(input).finally(() => {
        settled = true;
      });
      await flush();
      expect(promptCalls()).toHaveLength(1);
      const firstId = promptCalls()[0].id!;

      // Past 31 minutes, the non-fatal stall notice fires on silence, but the
      // active session/prompt is never killed by a wall-clock timeout.
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(settled).toBe(false);
      expect(events.some((e) => e.type === "status" && /quiet/i.test(e.text))).toBe(true);
      expect(events.some((e) => e.type === "session.error")).toBe(false);

      // A mid-turn steered session/prompt also stays alive past 31 minutes.
      const steer = provider.steer({
        sessionId: "thread",
        cwd: "/repo",
        model: `${provider.id}:gemini-m1`,
        text: "continue with tests",
      });
      await flush();
      expect(promptCalls()).toHaveLength(2);
      const secondId = promptCalls()[1].id!;
      respondPrompt(firstId, { stopReason: "end_turn" });
      await steer;
      await flush();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(settled).toBe(false);
      expect(events.some((e) => e.type === "session.error")).toBe(false);

      respondPrompt(secondId, { stopReason: "end_turn" });
      await turn;
      expect(settled).toBe(true);
      expect(events).toContainEqual({ type: "message.completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a retired process emitting after the transport was recycled", async () => {
    const first = provider.send(input);
    await waitPrompt();
    const oldKey = liveKey();
    const oldListener = mock.listeners.get(oldKey)!;
    await provider.cancel("thread");
    await first;
    mock.autoPrompt = true;
    const secondEvents: HarnessEvent[] = [];
    const second = provider.send({
      ...input, text: "next", onEvent: (e) => secondEvents.push(e),
    });
    await vi.waitFor(() => expect(mock.spawn).toHaveBeenCalledTimes(2));
    // The replacement runs under a new generation key: the retired child's
    // buffered stdout has no registered route to the new ACP client, and an
    // in-process emission through the stale listener stays muted.
    expect(liveKey()).not.toBe(oldKey);
    expect(mock.listeners.has(oldKey)).toBe(false);
    oldListener(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "stale" } } },
    }));
    await second;
    expect(secondEvents.some((e) => e.type === "message.delta" && e.text === "stale")).toBe(false);
    expect(secondEvents).toContainEqual({ type: "message.completed" });
  });

  it("suppresses a send that was queued when the running turn was cancelled", async () => {
    const first = provider.send(input);
    await waitPrompt();
    const secondEvents: HarnessEvent[] = [];
    const second = provider.send({
      ...input, text: "queued", onEvent: (e) => secondEvents.push(e),
    });
    await provider.cancel("thread");
    await first;
    await second;
    // The queued send was pending at cancel time: it must not prompt later.
    expect(mock.sent.filter((m) => m.method === "session/prompt")).toHaveLength(1);
    // A send issued after the cancel proceeds on a recycled transport.
    mock.autoPrompt = true;
    await provider.send({ ...input, text: "after" });
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(true);
    expect(mock.sent.filter((m) => m.method === "session/prompt")).toHaveLength(2);
  });

  it("retires an in-flight startup when the session is cancelled or forgotten", async () => {
    for (const end of ["cancel", "forget"] as const) {
      let releaseSpawn: () => void = () => undefined;
      mock.spawn.mockImplementationOnce(
        () => new Promise<void>((resolve) => { releaseSpawn = resolve; }),
      );
      const send = provider.send(input);
      await vi.waitFor(() => expect(mock.spawn).toHaveBeenCalledTimes(1));
      if (end === "cancel") {
        await provider.cancel("thread");
      } else {
        await provider.forget("thread");
      }
      releaseSpawn();
      await send;
      // The retired startup kills only its own generation's child and never
      // publishes: no initialize or session setup reached the wire.
      expect(mock.kill).toHaveBeenCalledWith(genKey);
      expect(mock.sent.some((m) => m.method === "initialize")).toBe(false);
      mock.sent.length = 0;
      mock.spawn.mockClear();
      mock.kill.mockClear();
    }
    // A send after the forgotten session starts cleanly with a fresh session.
    mock.autoPrompt = true;
    await provider.send({ ...input, text: "again" });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(true);
  });

  it("unwinds a cancel or stop that lands while session setup is in flight", async () => {
    for (const end of ["cancel", "stop"] as const) {
      mock.silent.add("session/new");
      const send = provider.send(input);
      await vi.waitFor(() =>
        expect(mock.sent.some((m) => m.method === "session/new")).toBe(true),
      );
      // Capture the generation's exit callback before the abort's kill removes
      // it — a real bridge can still deliver the late exit event.
      const exit = mock.exits.get(liveKey())!;
      if (end === "cancel") {
        await provider.cancel("thread");
      } else {
        await provider.stop("thread");
      }
      exit(0);
      // The send settles immediately — without the pending-setup abort this
      // would wait out the 45s session-request timeout.
      await send;
      expect(mock.kill).toHaveBeenCalledWith(genKey);
      // A setup retired by user intent emits no session.ended.
      expect(events.some((e) => e.type === "session.ended")).toBe(false);
      mock.silent.delete("session/new");
      mock.sent.length = 0;
      mock.spawn.mockClear();
      mock.kill.mockClear();
      events.length = 0;
    }
    mock.autoPrompt = true;
    await provider.send({ ...input, text: "again" });
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(true);
  });

  it("never calls set_config_option for options the session did not advertise", async () => {
    // The session advertised no config options: both the model pick and every
    // model setting must be skipped instead of sent as a protocol violation.
    mock.setupConfigOptions = [];
    mock.autoPrompt = true;
    await provider.send({ ...input, modelSettings: { effort: "high" } });
    expect(mock.sent.some((m) => m.method === "session/set_config_option")).toBe(false);
    expect(events.some((e) => e.type === "message.completed")).toBe(true);
  });

  it("skips only the unadvertised option, still applying advertised settings", async () => {
    mock.setupConfigOptions = [
      { id: "thinking", category: "thought_level", currentValue: "low", options: [
        { value: "low", name: "Low" }, { value: "high", name: "High" },
      ] },
    ];
    mock.autoPrompt = true;
    await provider.send({
      ...input,
      model: `${provider.id}:gemini-m2`,
      modelSettings: { effort: "high" },
    });
    const sets = mock.sent.filter((m) => m.method === "session/set_config_option");
    expect(sets).toHaveLength(1);
    expect(sets[0].params).toMatchObject({ configId: "thinking", value: "high" });
  });

  it("does not fall through to session/load when cancelled mid-resume", async () => {
    provider.bind("thread", "provider-session", "/repo");
    mock.silent.add("session/resume");
    const send = provider.send(input);
    await vi.waitFor(() =>
      expect(mock.sent.some((m) => m.method === "session/resume")).toBe(true),
    );
    await provider.cancel("thread");
    // The retired setup unwinds immediately instead of falling through to
    // session/load and waiting out another session timeout.
    await send;
    expect(mock.sent.some((m) => m.method === "session/load")).toBe(false);
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(false);
  });

  it("advertises config-options support and encodes boolean options typed", async () => {
    mock.setupConfigOptions = [
      { id: "model", category: "model", currentValue: "gemini-m1", options: [
        { value: "gemini-m1", name: "Model One" }, { value: "gemini-m2", name: "Model Two" },
      ] },
      { id: "fast", type: "boolean", currentValue: false },
    ];
    mock.autoPrompt = true;
    await provider.send({ ...input, modelSettings: { fast: "true" } });
    expect(mock.sent.find((m) => m.method === "initialize")?.params?.clientCapabilities)
      .toMatchObject({ session: { configOptions: { boolean: {} } } });
    const set = mock.sent.find(
      (m) => m.method === "session/set_config_option" && m.params?.configId === "fast",
    );
    // Boolean options go out as the typed boolean variant, not a string.
    expect(set?.params).toMatchObject({ configId: "fast", type: "boolean", value: true });
  });

  it("preserves config options after a malformed set-config response", async () => {
    mock.setConfigResult = { configOptions: { invalid: true } };
    mock.autoPrompt = true;
    await provider.send({ ...input, modelSettings: { effort: "high" } });
    mock.sent.length = 0;
    await provider.send({ ...input, model: `${provider.id}:gemini-m2` });
    expect(mock.sent.find((m) => m.method === "session/set_config_option")?.params)
      .toMatchObject({ configId: "model", value: "gemini-m2" });
  });

  it("preserves config options after a malformed config update", async () => {
    mock.autoPrompt = true;
    await provider.send(input);
    childListener()(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "config_option_update",
          configOptions: { invalid: true },
        },
      },
    }));
    mock.sent.length = 0;
    await provider.send({ ...input, modelSettings: { effort: "high" } });
    expect(mock.sent.find((m) => m.method === "session/set_config_option")?.params)
      .toMatchObject({ configId: "thinking", value: "high" });
  });

  it("routes a cancel reentered from session.started through the live path", async () => {
    // If the pending-setup entry outlives publish, a cancel inside the
    // session.started listener would close the live transport via
    // abortPendingSetup — leaving a published live whose client is dead.
    let fired = false;
    const onEvent = (event: HarnessEvent) => {
      events.push(event);
      if (event.type === "session.started" && !fired) {
        fired = true;
        void provider.cancel("thread");
      }
    };
    await provider.send({ ...input, onEvent });
    expect(mock.sent.some((m) => m.method === "session/prompt")).toBe(false);
    // The transport survived: the next send reuses this live instead of
    // hitting a closed client or respawning.
    const turn = provider.send(input);
    await waitPrompt();
    finishPrompt();
    await turn;
    expect(mock.spawn).toHaveBeenCalledTimes(1);
  });

  it("drops a live whose publish listener throws so the next send respawns", async () => {
    const onEvent = (event: HarnessEvent) => {
      if (event.type === "session.providerBound") {
        throw new Error("listener boom");
      }
      events.push(event);
    };
    await expect(provider.send({ ...input, onEvent })).rejects.toThrow(
      "listener boom",
    );
    // The dead transport must not linger in liveByThread for reuse.
    const turn = provider.send(input);
    await waitPrompt();
    finishPrompt();
    await turn;
    expect(mock.spawn).toHaveBeenCalledTimes(2);
  });

  it("lets the next waiter retry once a shared startup fails", async () => {
    mock.autoPrompt = true;
    mock.spawn.mockRejectedValueOnce(new Error("spawn boom"));
    const first = provider.send(input);
    const second = provider.send({ ...input, text: "second" });
    await expect(first).rejects.toThrow("spawn boom");
    await second;
    // The first send's failure does not poison the chain; the second send's
    // lifecycle step rechecks ownership and retries the spawn exactly once.
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    expect(mock.sent.filter((m) => m.method === "session/prompt")).toHaveLength(1);
  });

  it("does not resurrect a session forgotten while sends were queued behind startup", async () => {
    let releaseSpawn: () => void = () => undefined;
    mock.spawn.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseSpawn = resolve; }),
    );
    const first = provider.send(input);
    const second = provider.send({ ...input, text: "queued" });
    await vi.waitFor(() => expect(mock.spawn).toHaveBeenCalledTimes(1));
    await provider.forget("thread");
    releaseSpawn();
    await first;
    await second;
    // The queued lifecycle step was submitted against the pre-forget epoch:
    // it never reaches its own spawn, let alone session setup.
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(false);
    mock.autoPrompt = true;
    await provider.send({ ...input, text: "after" });
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(true);
  });

  it("queues a different-cwd send without interrupting the running turn", async () => {
    const first = provider.send(input);
    await waitPrompt();
    const second = provider.send({ ...input, cwd: "/other", text: "queued" });
    await flush();
    // The eager path must not tear down the live turn for another cwd.
    expect(mock.kill).not.toHaveBeenCalled();
    finishPrompt();
    await first;
    expect(events).toContainEqual({ type: "message.completed" });
    // Once it owns the turn, the queued send recycles onto its own cwd: a
    // moved cwd drops the resume binding and starts a fresh session.
    mock.autoPrompt = true;
    mock.sent.length = 0;
    await second;
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(true);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(false);
  });

  it("recycles the transport when a cancel lands during configuration", async () => {
    mock.silent.add("session/set_config_option");
    const first = provider.send({ ...input, model: `${provider.id}:gemini-m2` });
    await vi.waitFor(() =>
      expect(mock.sent.some((m) => m.method === "session/set_config_option")).toBe(true),
    );
    await provider.cancel("thread");
    await first;
    // The config request was in flight when cancelled: the transport is stale
    // and the next turn resumes on a fresh process rather than trusting the
    // old one's unknown server-side state.
    mock.autoPrompt = true;
    mock.sent.length = 0;
    await provider.send({ ...input, text: "again" });
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(true);
  });

  it("fails a turn whose stdin write blocks instead of hanging forever", async () => {
    vi.useFakeTimers();
    try {
      mock.blockWrites = true;
      const send = provider.send(input);
      const outcome = send.then(() => "resolved", (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(16_000);
      await expect(outcome).resolves.toMatch(/timed out/);
      // The wedged generation tears itself down so nothing reuses it.
      expect(mock.kill).toHaveBeenCalledWith(genKey);
    } finally {
      vi.useRealTimers();
      mock.blockWrites = false;
    }
  });

  it("settles the turn even when the cancel notification write blocks", async () => {
    const first = provider.send(input);
    await waitPrompt();
    mock.blockWrites = true;
    const started = Date.now();
    await provider.cancel("thread");
    await first;
    // rejectPending ran before the blocked session/cancel notify could hang us.
    expect(Date.now() - started).toBeLessThan(1_000);
    mock.blockWrites = false;
    mock.autoPrompt = true;
    await provider.send({ ...input, text: "again" });
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(true);
  });

  it("suppresses a queued send when the session is stopped", async () => {
    const first = provider.send(input);
    await waitPrompt();
    const second = provider.send({ ...input, text: "queued" });
    await provider.stop("thread");
    await first;
    await second;
    expect(mock.sent.filter((m) => m.method === "session/prompt")).toHaveLength(1);
    // Stop keeps the resume binding: the next turn rebinds on a fresh process.
    mock.autoPrompt = true;
    mock.sent.length = 0;
    await provider.send({ ...input, text: "after" });
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    expect(mock.sent.some((m) => m.method === "session/resume")).toBe(true);
  });

  it("never spawns when forget lands while binary resolution is pending", async () => {
    mock.resolveGates = []; // truthy: resolution waits for release
    const send = provider.send(input);
    await vi.waitFor(() => expect(mock.resolveGates?.length).toBe(1));
    const release = () => {
      const gates = mock.resolveGates;
      mock.resolveGates = null;
      gates.forEach((open) => open());
    };
    // Forget while resolve is suspended: the abandoned startup must not reach
    // spawnChild at all.
    await provider.forget("thread");
    release();
    await send;
    expect(mock.spawn).not.toHaveBeenCalled();
    mock.autoPrompt = true;
    await provider.send({ ...input, text: "after" });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    expect(mock.sent.some((m) => m.method === "session/new")).toBe(true);
  });

  it("fails the turn when a permission reply cannot be written", async () => {
    const turn = provider.send(input);
    await waitPrompt();
    permission();
    await vi.waitFor(() => expect(events.some((e) => e.type === "approval.requested")).toBe(true));
    mock.blockWrites = true;
    vi.useFakeTimers();
    try {
      provider.respond("thread", 100, "allow");
      const outcome = turn.then(() => "resolved", (e: Error) => e.message);
      // The reply write wedges; the 15s bound fires and must retire the whole
      // generation — the provider is waiting for an answer that never left.
      await vi.advanceTimersByTimeAsync(16_000);
      await expect(outcome).resolves.toMatch(/timed out|not running/i);
      expect(mock.kill).toHaveBeenCalledWith(genKey);
    } finally {
      vi.useRealTimers();
      mock.blockWrites = false;
    }
  });

  it("clamps an unsupported effort level to the model's nearest offered level", async () => {
    mock.setupConfigOptions = [
      { id: "model", category: "model", currentValue: "gemini-4-carbon", options: [
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      ] },
      { id: "thought_level", category: "thought_level", currentValue: "low", options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ] },
    ];
    mock.autoPrompt = true;
    await provider.send({
      ...input,
      model: `${provider.id}:gemini-4-carbon`,
      modelSettings: { effort: "xhigh" },
    });
    const set = mock.sent.find(
      (m) => m.method === "session/set_config_option" && m.params?.configId === "thought_level",
    );
    expect(set?.params).toMatchObject({ configId: "thought_level", value: "high" });
  });

  it("sends a non-effort value the model does not list so agy can report it", async () => {
    mock.setupConfigOptions = [
      { id: "model", category: "model", currentValue: "gemini-4-carbon", options: [
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      ] },
      { id: "context", currentValue: "200k", options: [
        { value: "200k", name: "200K" },
      ] },
    ];
    mock.autoPrompt = true;
    await provider.send({
      ...input,
      model: `${provider.id}:gemini-4-carbon`,
      modelSettings: { context: "1m" },
    });
    const set = mock.sent.find(
      (m) => m.method === "session/set_config_option" && m.params?.configId === "context",
    );
    expect(set?.params).toMatchObject({ configId: "context", value: "1m" });
  });

  it("prioritizes canonical effort over stale aliases and skips model/mode overrides", async () => {
    mock.setupConfigOptions = [
      { id: "model", category: "model", currentValue: "gemini-4-carbon", options: [
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      ] },
      { id: "thought_level", category: "thought_level", currentValue: "medium", options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ] },
    ];
    mock.autoPrompt = true;
    await provider.send({
      ...input,
      model: `${provider.id}:gemini-4-carbon`,
      modelSettings: {
        thought_level: "low",
        effort: "xhigh",
        model: "gemini-4-neon",
        mode: "plan",
      },
    });
    const configCalls = mock.sent.filter((m) => m.method === "session/set_config_option");
    expect(configCalls).toHaveLength(1);
    expect(configCalls[0].params).toMatchObject({ configId: "thought_level", value: "high" });
  });

  it("keeps desktop antigravityAdapter.canSteer false for Phase 2 remote-host-only scope", () => {
    expect(antigravityAdapter.canSteer).toBe(false);
  });

  it("steers mid-turn via trailing session/prompt, keeping send open across early end_turn and calling onAccepted", async () => {
    const onAccepted = vi.fn();
    let turnDone = false;
    const turn = provider.send({ ...input, onAccepted }).finally(() => {
      turnDone = true;
    });
    await waitPrompt();
    expect(onAccepted).toHaveBeenCalledTimes(1);
    const firstId = promptCalls()[0].id!;

    emitUpdate({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run build", kind: "execute", status: "in_progress" });
    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "before " } });

    const steer = provider.steer({
      sessionId: "thread",
      cwd: "/repo",
      model: `${provider.id}:gemini-m1`,
      text: "focus on tests",
      attachments: [
        { id: "img", name: "img.png", kind: "image", mimeType: "image/png", size: 4, data: "aGV5" },
      ],
    });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
    const secondPrompt = promptCalls()[1];
    expect(secondPrompt.params).toMatchObject({
      sessionId: "provider-session",
      prompt: [
        { type: "text", text: "focus on tests" },
        { type: "image", mimeType: "image/png", data: "aGV5" },
      ],
    });

    // agy answers the original session/prompt immediately with end_turn while
    // keeping running tools and steered updates streaming under prompt 2.
    respondPrompt(firstId, { stopReason: "end_turn" });
    await steer;
    await flush();
    expect(turnDone).toBe(false);
    expect(events.some((e) => e.type === "message.completed")).toBe(false);

    emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "after" } });
    respondPrompt(secondPrompt.id!, { stopReason: "end_turn" });

    await turn;
    expect(turnDone).toBe(true);
    expect(events.filter((e) => e.type === "message.delta").map((e) => e.text)).toEqual(["before ", "after"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "tool.updated", callId: "t1", status: "completed" }));
    expect(events.filter((e) => e.type === "message.completed")).toHaveLength(1);
    expect(events.filter((e) => e.type === "reasoning.completed")).toHaveLength(1);
  });

  it("supports chained double steers across three session/prompt requests", async () => {
    let turnDone = false;
    const turn = provider.send(input).finally(() => {
      turnDone = true;
    });
    await waitPrompt();
    const firstId = promptCalls()[0].id!;

    const steer1 = provider.steer({
      sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "first pivot",
    });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
    const secondId = promptCalls()[1].id!;
    respondPrompt(firstId, { stopReason: "end_turn" });
    await steer1;
    await flush();
    expect(turnDone).toBe(false);

    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "mid " } });

    const steer2 = provider.steer({
      sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "second pivot",
    });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(3));
    const thirdId = promptCalls()[2].id!;
    respondPrompt(secondId, { stopReason: "end_turn" });
    await steer2;
    await flush();
    expect(turnDone).toBe(false);
    expect(events.some((e) => e.type === "message.completed")).toBe(false);

    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "final" } });
    respondPrompt(thirdId, { stopReason: "end_turn" });

    await turn;
    expect(turnDone).toBe(true);
    expect(events.filter((e) => e.type === "message.delta").map((e) => e.text)).toEqual(["mid ", "final"]);
    expect(events.filter((e) => e.type === "message.completed")).toHaveLength(1);
  });

  it("accumulates turn.metrics across prompt segments including cachedReadTokens and omitted initial usage", async () => {
    // Case 1: both segments report disjoint usage.
    const firstTurn = provider.send(input);
    await waitPrompt();
    const id1 = promptCalls()[0].id!;
    const steer1 = provider.steer({
      sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "keep going",
    });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
    const id2 = promptCalls()[1].id!;

    respondPrompt(id1, {
      stopReason: "end_turn",
      usage: {
        inputTokens: 100,
        cachedReadTokens: 0,
        cachedWriteTokens: 100,
        outputTokens: 20,
        thoughtTokens: 5,
        totalTokens: 220,
      },
    });
    await steer1;
    respondPrompt(id2, {
      stopReason: "end_turn",
      usage: {
        inputTokens: 50,
        cachedReadTokens: 250,
        cachedWriteTokens: 0,
        outputTokens: 30,
        thoughtTokens: 10,
        totalTokens: 330,
      },
    });
    await firstTurn;

    const metrics1 = events.filter((e) => e.type === "turn.metrics");
    expect(metrics1).toEqual([
      {
        type: "turn.metrics",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 100,
        cacheHitPercent: 0,
      },
      {
        type: "turn.metrics",
        inputTokens: 150,
        outputTokens: 50,
        cacheReadTokens: 250,
        cacheWriteTokens: 100,
        cacheHitPercent: 50,
      },
    ]);

    // Case 2: initial early end_turn omits usage, trailing steer provides usage.
    events.length = 0;
    mock.sent.length = 0;
    const secondTurn = provider.send(input);
    await waitPrompt();
    const id3 = promptCalls()[0].id!;
    const steer2 = provider.steer({
      sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "second steer",
    });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
    const id4 = promptCalls()[1].id!;

    respondPrompt(id3, { stopReason: "end_turn" });
    await steer2;
    expect(events.filter((e) => e.type === "turn.metrics")).toHaveLength(0);

    respondPrompt(id4, {
      stopReason: "end_turn",
      usage: { inputTokens: 80, cachedReadTokens: 320, outputTokens: 40 },
    });
    await secondTurn;
    expect(events.filter((e) => e.type === "turn.metrics")).toEqual([
      {
        type: "turn.metrics",
        inputTokens: 80,
        outputTokens: 40,
        cacheReadTokens: 320,
        cacheHitPercent: 80,
      },
    ]);
  });

  it("emits session.error on bad stopReason for a trailing steer and handles early steer RPC rejection cleanly", async () => {
    // Early JSON-RPC error on steer removes it without killing the running turn.
    const turn1 = provider.send(input);
    await waitPrompt();
    const id1 = promptCalls()[0].id!;
    const rejectedSteer = provider.steer({
      sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "bad steer",
    });
    const steerOutcome = rejectedSteer.then(() => "ok", (err: Error) => err.message);
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
    failPrompt(promptCalls()[1].id!, "invalid steer payload");
    await expect(steerOutcome).resolves.toMatch(/invalid steer payload/);

    respondPrompt(id1, { stopReason: "end_turn" });
    await turn1;
    expect(events).toContainEqual({ type: "message.completed" });

    // Bad stopReason on promoted trailing steer emits session.error and skips message.completed.
    events.length = 0;
    mock.sent.length = 0;
    const turn2 = provider.send(input);
    await waitPrompt();
    const id2 = promptCalls()[0].id!;
    const steer2 = provider.steer({
      sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "refused follow-up",
    });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
    const id3 = promptCalls()[1].id!;
    respondPrompt(id2, { stopReason: "end_turn" });
    await steer2;
    respondPrompt(id3, { stopReason: "refusal" });
    await turn2;
    expect(events.some((e) => e.type === "session.error" && /refusal/.test(e.message))).toBe(true);
    expect(events.some((e) => e.type === "message.completed")).toBe(false);
  });

  it("unwinds pending and active steers cleanly on cancel with zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // (a) Cancel while steer is queued waiting for handoff.
      const turn1 = provider.send(input);
      await waitPrompt();
      const pendingSteer = provider.steer({
        sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "queued steer",
      });
      const pendingOutcome = pendingSteer.then(() => "ok", (err: Error) => err.message);
      await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
      await provider.cancel("thread");
      await turn1;
      await expect(pendingOutcome).resolves.toMatch(/cancel/i);
      expect(events.some((e) => e.type === "message.completed")).toBe(false);

      // (b) Cancel after steer was promoted to active prompt.
      events.length = 0;
      mock.sent.length = 0;
      const turn2 = provider.send(input);
      await waitPrompt();
      const id1 = promptCalls()[0].id!;
      const activeSteer = provider.steer({
        sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "active steer",
      });
      await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
      respondPrompt(id1, { stopReason: "end_turn" });
      await activeSteer;
      await provider.cancel("thread");
      await turn2;
      expect(events.some((e) => e.type === "message.completed")).toBe(false);

      // (c) Server returns stopReason: "cancelled" on initial prompt while steer is queued.
      events.length = 0;
      mock.sent.length = 0;
      const turn3 = provider.send(input);
      await waitPrompt();
      const id3 = promptCalls()[0].id!;
      const serverCancelledSteer = provider.steer({
        sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "never promoted",
      });
      const serverCancelledOutcome = serverCancelledSteer.then(() => "ok", (err: Error) => err.message);
      await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
      respondPrompt(id3, { stopReason: "cancelled" });
      await turn3;
      await expect(serverCancelledOutcome).resolves.toMatch(/cancel/i);
      expect(events.some((e) => e.type === "message.completed")).toBe(false);

      await flush();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("throws TurnNotReadyError when steering while idle or before a prompt is active", async () => {
    const steerInput = {
      sessionId: "thread",
      cwd: "/repo",
      model: `${provider.id}:gemini-m1`,
      text: "too early",
    };
    await expect(provider.steer(steerInput)).rejects.toThrow(TurnNotReadyError);

    mock.autoPrompt = true;
    await provider.send(input);
    await expect(provider.steer(steerInput)).rejects.toThrow(TurnNotReadyError);
  });

  it("accepts a direct steer response defensively if the prior prompt has not ended early", async () => {
    let turnDone = false;
    const turn = provider.send(input).finally(() => {
      turnDone = true;
    });
    await waitPrompt();
    const id1 = promptCalls()[0].id!;
    const steer = provider.steer({
      sessionId: "thread", cwd: "/repo", model: `${provider.id}:gemini-m1`, text: "direct ack",
    });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(2));
    const id2 = promptCalls()[1].id!;

    // Server answers prompt 2 directly while prompt 1 stays open.
    respondPrompt(id2, { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 10 } });
    await steer;
    await flush();
    expect(turnDone).toBe(false);

    respondPrompt(id1, { stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 40 } });
    await turn;
    expect(turnDone).toBe(true);
    expect(events.filter((e) => e.type === "turn.metrics").at(-1)).toEqual({
      type: "turn.metrics",
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(events).toContainEqual({ type: "message.completed" });
  });

  it("switches to Claude and GPT-OSS models and respects their updated configOptions", async () => {
    mock.setupConfigOptions = [
      { id: "model", category: "model", currentValue: "gemini-4-neon", options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
      ] },
      { id: "thought_level", category: "thought_level", currentValue: "low", options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ] },
    ];
    mock.setConfigResult = {
      configOptions: [
        { id: "model", category: "model", currentValue: "claude-opus-5-5", options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
        ] },
        { id: "thought_level", category: "thought_level", currentValue: "low", options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ] },
      ],
    };
    mock.autoPrompt = true;
    await provider.send({
      ...input,
      model: `${provider.id}:claude-opus-5-5`,
      modelSettings: { effort: "xhigh" },
    });
    const opusCalls = mock.sent.filter((m) => m.method === "session/set_config_option");
    expect(opusCalls.map((c) => c.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "claude-opus-5-5" }),
      expect.objectContaining({ configId: "thought_level", value: "high" }),
    ]);

    mock.sent.length = 0;
    mock.setConfigResult = {
      configOptions: [
        { id: "model", category: "model", currentValue: "gpt-oss-120b-medium", options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
        ] },
      ],
    };
    await provider.send({
      ...input,
      model: `${provider.id}:gpt-oss-120b-medium`,
      modelSettings: { effort: "high" },
    });
    const ossCalls = mock.sent.filter((m) => m.method === "session/set_config_option");
    expect(ossCalls.map((c) => c.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "gpt-oss-120b-medium" }),
    ]);
  });

  it("advertises form elicitation capability in live initialize without changing catalog probe", async () => {
    mock.autoPrompt = true;
    await provider.send(input);
    const liveInit = mock.sent.find(
      (m) => m.method === "initialize" && m.thread.startsWith("thread#"),
    );
    expect(liveInit?.params?.clientCapabilities).toMatchObject({
      elicitation: { form: {} },
    });

    mock.sent.length = 0;
    await provider.refresh();
    const probeInit = mock.sent.find(
      (m) => m.method === "initialize" && m.thread.startsWith("monocode-antigravity-probe-"),
    );
    expect(probeInit?.params?.clientCapabilities).not.toHaveProperty("elicitation");
  });

  it("routes elicitation/create with string wire id through antigravityAdapter.respondQuestion for answer, write-in, and skip", async () => {
    const turn = provider.send(input);
    await waitPrompt();

    // 1. Multi-question option + write-in answer with string wire id "1".
    elicitation("1");
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "question.asked")).toHaveLength(1),
    );
    const asked1 = events.find(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )!;
    expect(typeof asked1.requestId).toBe("number");
    expect(asked1.title).toBe("The agent has 2 questions.");
    expect(asked1.callId).toBe("call_ask_1");
    expect(asked1.questions).toHaveLength(2);
    expect(responseMessage("1")).toBeUndefined();

    antigravityAdapter.respondQuestion!("thread", asked1.requestId, {
      kind: "answered",
      answers: { q1: ["1"], q2: ["1", "2"] },
      custom: { q2: "Mango" },
    });
    await vi.waitFor(() => expect(responseMessage("1")).toBeDefined());
    const reply1 = responseMessage("1")!;
    expect(typeof reply1.id).toBe("string");
    expect(reply1.id).toBe("1");
    expect(reply1.result).toEqual({
      action: "accept",
      content: { q1: "1", q2: ["1", "2"], q2_other: "Mango" },
    });
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked1.requestId,
      decision: "answered",
    });

    // 2. Write-in-only answer with string wire id "2".
    elicitation("2", {
      sessionId: "provider-session",
      mode: "form",
      message: "The agent has a question.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Favorite color?",
            oneOf: [{ const: "1", title: "Blue" }],
          },
          q1_other: { type: "string", title: "Other" },
        },
      },
    });
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "question.asked")).toHaveLength(2),
    );
    const asked2 = events.filter(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )[1];
    expect(asked2.requestId).not.toBe(asked1.requestId);
    antigravityAdapter.respondQuestion!("thread", asked2.requestId, {
      kind: "answered",
      answers: { q1: [CUSTOM_OPTION_ID] },
      custom: { q1: "Purple" },
    });
    await vi.waitFor(() => expect(responseMessage("2")).toBeDefined());
    const reply2 = responseMessage("2")!;
    expect(typeof reply2.id).toBe("string");
    expect(reply2.id).toBe("2");
    expect(reply2.result).toEqual({
      action: "accept",
      content: { q1_other: "Purple" },
    });

    // 3. Skipped answer resolves with decline.
    elicitation("3");
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "question.asked")).toHaveLength(3),
    );
    const asked3 = events.filter(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )[2];
    antigravityAdapter.respondQuestion!("thread", asked3.requestId, {
      kind: "skipped",
    });
    await vi.waitFor(() => expect(responseMessage("3")).toBeDefined());
    const reply3 = responseMessage("3")!;
    expect(typeof reply3.id).toBe("string");
    expect(reply3.id).toBe("3");
    expect(reply3.result).toEqual({ action: "decline" });
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked3.requestId,
      decision: "skipped",
    });

    finishPrompt();
    await turn;
    expect(events).toContainEqual({ type: "message.completed" });
  });

  it("auto-cancels out-of-prompt elicitation and declines unsupported elicitation modes with exact wire id", async () => {
    mock.autoPrompt = true;
    await provider.send(input);

    // Out-of-prompt elicitation must auto-cancel without surfacing a modal.
    elicitation("idle-1");
    await vi.waitFor(() => expect(responseMessage("idle-1")).toBeDefined());
    expect(typeof responseMessage("idle-1")!.id).toBe("string");
    expect(response("idle-1")).toEqual({ action: "cancel" });
    expect(events.some((e) => e.type === "question.asked")).toBe(false);

    // Unsupported mode during an active turn declines cleanly.
    mock.sent.length = 0;
    mock.autoPrompt = false;
    const turn = provider.send(input);
    await waitPrompt();
    elicitation("url-1", { mode: "url", url: "https://example.com" });
    await vi.waitFor(() => expect(responseMessage("url-1")).toBeDefined());
    expect(typeof responseMessage("url-1")!.id).toBe("string");
    expect(response("url-1")).toEqual({ action: "decline" });
    expect(events.some((e) => e.type === "question.asked")).toBe(false);
    finishPrompt();
    await turn;
  });

  it("resolves pending questions cleanly on cancel, stop, and process exit", async () => {
    // Cancel mid-question emits question.resolved (skipped) and replies cancel.
    const turn1 = provider.send(input);
    await waitPrompt();
    elicitation("c-1");
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "question.asked")).toBe(true),
    );
    const asked1 = events.find(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )!;
    await provider.cancel("thread");
    await turn1;
    await vi.waitFor(() => expect(responseMessage("c-1")).toBeDefined());
    expect(typeof responseMessage("c-1")!.id).toBe("string");
    expect(response("c-1")).toEqual({ action: "cancel" });
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked1.requestId,
      decision: "skipped",
    });

    // Stop mid-question resolves pending question cleanly.
    events.length = 0;
    mock.sent.length = 0;
    const turn2 = provider.send(input);
    await waitPrompt();
    elicitation("s-1");
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "question.asked")).toBe(true),
    );
    const asked2 = events.find(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )!;
    await provider.stop("thread");
    await turn2;
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked2.requestId,
      decision: "skipped",
    });
    expect(responseMessage("s-1")).toBeUndefined();

    // Process exit mid-question resolves pending question cleanly.
    events.length = 0;
    mock.sent.length = 0;
    const turn3 = provider.send(input);
    await waitPrompt();
    elicitation("e-1");
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "question.asked")).toBe(true),
    );
    const asked3 = events.find(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )!;
    mock.exits.get(liveKey())!(1);
    await turn3;
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked3.requestId,
      decision: "skipped",
    });
    expect(responseMessage("e-1")).toBeUndefined();
    expect(events).toContainEqual({ type: "session.ended", code: 1 });
  });

  it("pauses the stall watchdog while a question awaits the user and re-arms it after the answer", async () => {
    vi.useFakeTimers();
    try {
      const turn = provider.send(input);
      await flush();
      elicitation("w-1");
      await flush();
      const asked = events.find(
        (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
          e.type === "question.asked",
      )!;
      expect(asked).toBeDefined();

      // Waiting on the user past 2 minutes must not trigger the stall banner.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(events.some((e) => e.type === "status")).toBe(false);

      // Answering re-arms the 2-minute watchdog.
      antigravityAdapter.respondQuestion!("thread", asked.requestId, {
        kind: "answered",
        answers: { q1: ["1"] },
      });
      await flush();
      await vi.advanceTimersByTimeAsync(119_000);
      expect(events.some((e) => e.type === "status")).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(events.some((e) => e.type === "status" && /quiet/i.test(e.text))).toBe(true);

      finishPrompt();
      await vi.runAllTimersAsync();
      await turn;
      expect(events).toContainEqual({ type: "message.completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves string wire id on session/request_permission while allocating a numeric UI requestId", async () => {
    const turn = provider.send(input);
    await waitPrompt();
    permission("execute", "perm-1");
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "approval.requested")).toBe(true),
    );
    const asked = events.find(
      (e): e is Extract<HarnessEvent, { type: "approval.requested" }> =>
        e.type === "approval.requested",
    )!;
    expect(typeof asked.requestId).toBe("number");
    provider.respond("thread", asked.requestId, "allow");
    await vi.waitFor(() => expect(responseMessage("perm-1")).toBeDefined());
    const reply = responseMessage("perm-1")!;
    expect(typeof reply.id).toBe("string");
    expect(reply.id).toBe("perm-1");
    expect(reply.result).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(events).toContainEqual({
      type: "approval.resolved",
      requestId: asked.requestId,
      decision: "allow",
    });
    finishPrompt();
    await turn;
  });

  it("fails the turn when an elicitation reply cannot be written during an active turn", async () => {
    const turn = provider.send(input);
    await waitPrompt();
    elicitation("write-fail-1");
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "question.asked")).toBe(true),
    );
    const asked = events.find(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )!;
    mock.blockWrites = true;
    vi.useFakeTimers();
    try {
      antigravityAdapter.respondQuestion!("thread", asked.requestId, {
        kind: "answered",
        answers: { q1: ["1"] },
      });
      const outcome = turn.then(() => "resolved", (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(16_000);
      await expect(outcome).resolves.toMatch(/timed out|not running/i);
      expect(mock.kill).toHaveBeenCalledWith(genKey);
    } finally {
      vi.useRealTimers();
      mock.blockWrites = false;
    }
  });

  it("queues concurrent elicitation/create requests and reveals the second only after the first resolves", async () => {
    const turn = provider.send(input);
    await waitPrompt();

    elicitation("1", {
      sessionId: "provider-session",
      mode: "form",
      message: "First question",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "First?",
            oneOf: [{ const: "1", title: "Yes" }],
          },
        },
      },
    });
    elicitation("2", {
      sessionId: "provider-session",
      mode: "form",
      message: "Second question",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Second?",
            oneOf: [{ const: "1", title: "Sure" }],
          },
        },
      },
    });
    await flush();

    // Only the first question should be surfaced while it awaits an answer.
    const askedEvents = () =>
      events.filter(
        (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
          e.type === "question.asked",
      );
    expect(askedEvents()).toHaveLength(1);
    const asked1 = askedEvents()[0];
    expect(asked1.title).toBe("First question");

    // Answering #1 resolves #1 and immediately surfaces #2.
    antigravityAdapter.respondQuestion!("thread", asked1.requestId, {
      kind: "answered",
      answers: { q1: ["1"] },
    });
    await vi.waitFor(() => expect(responseMessage("1")).toBeDefined());
    await vi.waitFor(() => expect(askedEvents()).toHaveLength(2));

    expect(response("1")).toEqual({ action: "accept", content: { q1: "1" } });
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked1.requestId,
      decision: "answered",
    });

    const asked2 = askedEvents()[1];
    expect(asked2.title).toBe("Second question");
    expect(asked2.requestId).not.toBe(asked1.requestId);
    expect(responseMessage("2")).toBeUndefined();

    // Answering #2 resolves #2 cleanly.
    antigravityAdapter.respondQuestion!("thread", asked2.requestId, {
      kind: "answered",
      answers: { q1: ["1"] },
    });
    await vi.waitFor(() => expect(responseMessage("2")).toBeDefined());
    expect(response("2")).toEqual({ action: "accept", content: { q1: "1" } });
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked2.requestId,
      decision: "answered",
    });

    finishPrompt();
    await turn;
    expect(events).toContainEqual({ type: "message.completed" });
  });

  it("cleans up orphaned pending questions on normal end_turn without stale wire replies", async () => {
    vi.useFakeTimers();
    try {
      // 1. Prompt ends with end_turn while a question is pending.
      const turn1 = provider.send(input);
      await flush();
      elicitation("orphan-1");
      await flush();
      const asked1 = events.find(
        (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
          e.type === "question.asked",
      )!;
      expect(asked1).toBeDefined();

      finishPrompt();
      await flush();
      await turn1;

      expect(events).toContainEqual({
        type: "question.resolved",
        requestId: asked1.requestId,
        decision: "skipped",
      });
      expect(responseMessage("orphan-1")).toBeUndefined();

      // 2. Next turn's stall watchdog still fires normally (live.questions was cleared).
      events.length = 0;
      const turn2 = provider.send(input);
      await flush();
      await vi.advanceTimersByTimeAsync(121_000);
      expect(events.some((e) => e.type === "status" && /quiet/i.test(e.text))).toBe(true);

      finishPrompt();
      await vi.runAllTimersAsync();
      await turn2;
      expect(events).toContainEqual({ type: "message.completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a pending question open across a mid-turn steer and sends the answer under its wire id", async () => {
    vi.useFakeTimers();
    try {
      const turn = provider.send(input);
      await flush();
      elicitation("steer-open");
      await flush();
      const asked = events.find(
        (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
          e.type === "question.asked",
      )!;
      expect(asked).toBeDefined();

      // agy settles the first prompt early and continues the same run under
      // the steer's request id, still waiting on the elicitation.
      const firstId = promptCalls().at(-1)!.id!;
      const steer = provider.steer({
        sessionId: "thread",
        cwd: "/repo",
        model: `${provider.id}:gemini-m1`,
        text: "continue",
      });
      await flush();
      const secondId = promptCalls().at(-1)!.id!;
      expect(secondId).not.toBe(firstId);
      respondPrompt(firstId, { stopReason: "end_turn" });
      await steer;
      await flush();

      // The card stays actionable, nothing goes out on the wire, and the
      // stall watchdog stays paused while the user has a question to answer.
      expect(events.some((e) => e.type === "question.resolved")).toBe(false);
      expect(responseMessage("steer-open")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(121_000);
      expect(events.some((e) => e.type === "status" && /quiet/i.test(e.text))).toBe(false);

      antigravityAdapter.respondQuestion!("thread", asked.requestId, {
        kind: "answered",
        answers: { q1: ["2"] },
      });
      await flush();
      expect(response("steer-open")).toEqual({ action: "accept", content: { q1: "2" } });
      expect(typeof responseMessage("steer-open")!.id).toBe("string");
      expect(events).toContainEqual({
        type: "question.resolved",
        requestId: asked.requestId,
        decision: "answered",
      });

      respondPrompt(secondId, { stopReason: "end_turn" });
      await vi.runAllTimersAsync();
      await turn;
      expect(events).toContainEqual({ type: "message.completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a question still open when the steered continuation ends, without a stale wire reply", async () => {
    const turn = provider.send(input);
    await waitPrompt();
    elicitation("steer-end");
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "question.asked")).toBe(true),
    );
    const asked = events.find(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )!;

    const firstId = promptCalls().at(-1)!.id!;
    const steer = provider.steer({
      sessionId: "thread",
      cwd: "/repo",
      model: `${provider.id}:gemini-m1`,
      text: "continue",
    });
    await vi.waitFor(() => expect(promptCalls().length).toBe(2));
    const secondId = promptCalls().at(-1)!.id!;
    respondPrompt(firstId, { stopReason: "end_turn" });
    await steer;
    respondPrompt(secondId, { stopReason: "end_turn" });
    await turn;

    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: asked.requestId,
      decision: "skipped",
    });
    expect(responseMessage("steer-end")).toBeUndefined();
    expect(events).toContainEqual({ type: "message.completed" });
  });

  it("allocates session-lifetime unique requestIds across numeric and string wire IDs", async () => {
    const turn = provider.send(input);
    await waitPrompt();

    // Numeric wire id 1 takes requestId 1.
    elicitation(1);
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "question.asked")).toHaveLength(1),
    );
    const asked1 = events.find(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )!;
    expect(asked1.requestId).toBe(1);
    antigravityAdapter.respondQuestion!("thread", asked1.requestId, {
      kind: "answered",
      answers: { q1: ["1"] },
    });
    await vi.waitFor(() => expect(responseMessage(1)).toBeDefined());
    expect(typeof responseMessage(1)!.id).toBe("number");

    // Following string wire id "2" must not reuse 1 — allocates 2 instead.
    elicitation("2");
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "question.asked")).toHaveLength(2),
    );
    const asked2 = events.filter(
      (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
        e.type === "question.asked",
    )[1];
    expect(asked2.requestId).toBe(2);
    antigravityAdapter.respondQuestion!("thread", asked2.requestId, {
      kind: "answered",
      answers: { q1: ["2"] },
    });
    await vi.waitFor(() => expect(responseMessage("2")).toBeDefined());
    expect(typeof responseMessage("2")!.id).toBe("string");

    finishPrompt();
    await turn;
  });

  it("enforces read-only mode natively with plan mode and synchronous read/deny permission decisions", async () => {
    const turn = provider.send({ ...input, runtimeMode: "read-only" });
    await waitPrompt();
    expect(mock.sent.find((m) => m.method === "session/set_mode")?.params?.modeId).toBe("plan");

    permission("read", 201);
    await vi.waitFor(() =>
      expect(response(201)).toEqual({ outcome: { outcome: "selected", optionId: "yes" } }),
    );
    permission("search", 202);
    await vi.waitFor(() =>
      expect(response(202)).toEqual({ outcome: { outcome: "selected", optionId: "yes" } }),
    );
    permission("fetch", 203);
    await vi.waitFor(() =>
      expect(response(203)).toEqual({ outcome: { outcome: "selected", optionId: "yes" } }),
    );
    permission("edit", 204);
    await vi.waitFor(() =>
      expect(response(204)).toEqual({ outcome: { outcome: "selected", optionId: "no" } }),
    );
    permission("execute", 205);
    await vi.waitFor(() =>
      expect(response(205)).toEqual({ outcome: { outcome: "selected", optionId: "no" } }),
    );
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);

    finishPrompt();
    await turn;
  });

  it("wires appMcp into ACP mcpServers on session/new, session/resume, and session/load", async () => {
    const appMcp = {
      name: "monocode_app",
      command: "/usr/local/bin/monocode-host",
      args: ["app-mcp", "thread"],
      env: { MONOCODE_APP_ENDPOINT: "127.0.0.1:4321", MONOCODE_APP_TOKEN: "tok" },
    };
    const expectedMcp = [
      {
        name: "monocode_app",
        command: "/usr/local/bin/monocode-host",
        args: ["app-mcp", "thread"],
        env: [
          { name: "MONOCODE_APP_ENDPOINT", value: "127.0.0.1:4321" },
          { name: "MONOCODE_APP_TOKEN", value: "tok" },
        ],
      },
    ];

    // 1) session/new
    const turn1 = provider.send({ ...input, appMcp });
    await waitPrompt();
    expect(mock.sent.find((m) => m.method === "session/new")?.params?.mcpServers).toEqual(expectedMcp);
    finishPrompt();
    await turn1;

    // 2) session/resume after stop
    await provider.stop("thread");
    mock.sent.length = 0;
    const turn2 = provider.send({ ...input, appMcp });
    await waitPrompt();
    expect(mock.sent.find((m) => m.method === "session/resume")?.params?.mcpServers).toEqual(expectedMcp);
    finishPrompt();
    await turn2;

    // 3) session/load fallback when session/resume is unsupported
    await provider.stop("thread");
    mock.sent.length = 0;
    mock.fail.add("session/resume");
    const turn3 = provider.send({ ...input, appMcp });
    await waitPrompt();
    expect(mock.sent.find((m) => m.method === "session/load")?.params?.mcpServers).toEqual(expectedMcp);
    finishPrompt();
    await turn3;
  });

  it("skips Tauri fetchAntigravitySwarm polling in headless Node and polls only in Tauri webviews", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const hadWindow = "window" in globalThis;
    const originalWindow = (globalThis as { window?: unknown }).window;
    try {
      // Headless Node: no window / no __TAURI_INTERNALS__
      delete (globalThis as { window?: unknown }).window;
      const headlessTurn = provider.send(input);
      await waitPrompt();
      await vi.advanceTimersByTimeAsync(2_500);
      finishPrompt();
      await headlessTurn;
      expect(mock.fetchSwarm).not.toHaveBeenCalled();

      // Tauri webview: window.__TAURI_INTERNALS__ present
      (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };
      mock.sent.length = 0;
      const tauriTurn = provider.send(input);
      await waitPrompt();
      await vi.advanceTimersByTimeAsync(1_000);
      finishPrompt();
      await tauriTurn;
      expect(mock.fetchSwarm).toHaveBeenCalledWith("provider-session", true);
      expect(mock.fetchSwarm).toHaveBeenCalledWith("provider-session", false);
    } finally {
      if (hadWindow) {
        (globalThis as { window?: unknown }).window = originalWindow;
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      vi.useRealTimers();
    }
  });

  it("auto-allows read-only monocode_app calls with allow_once in read-only and supervised while denying/prompting mutating calls", async () => {
    const appMcp = {
      name: "monocode_app",
      command: process.execPath,
      args: ["cli.js", "app-mcp", "thread"],
      env: { MONOCODE_APP_ENDPOINT: "127.0.0.1:4321", MONOCODE_APP_TOKEN: "tok" },
    };

    // 1) read-only mode: read-only app action -> allow_once (never allow_always); mutating -> reject_once
    const roEvents: HarnessEvent[] = [];
    const roTurn = provider.send({
      ...input,
      runtimeMode: "read-only",
      appMcp,
      onEvent: (event) => roEvents.push(event),
    });
    await waitPrompt();
    childListener()(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 701,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "app-ro",
            kind: "other",
            title: "monocode_app/app",
            rawInput: { action: "folders.list", input: {} },
          },
          options: [
            { optionId: "always", kind: "allow_always" },
            { optionId: "once", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        },
      }),
    );
    childListener()(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 702,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "app-mut",
            kind: "other",
            title: "monocode_app/app",
            rawInput: { action: "agents.start", input: { name: "w1" } },
          },
          options: [
            { optionId: "always", kind: "allow_always" },
            { optionId: "once", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        },
      }),
    );
    await vi.waitFor(() => {
      expect(mock.sent.some((m) => m.id === 701 && m.result)).toBe(true);
      expect(mock.sent.some((m) => m.id === 702 && m.result)).toBe(true);
    });
    expect(mock.sent.find((m) => m.id === 701)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
    expect(mock.sent.find((m) => m.id === 702)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
    expect(roEvents.some((e) => e.type === "approval.requested")).toBe(false);
    finishPrompt();
    await roTurn;

    // 2) supervised mode: read-only app action -> auto-allowed with allow_once without prompting
    const supEvents: HarnessEvent[] = [];
    mock.sent.length = 0;
    const supTurn = provider.send({
      ...input,
      runtimeMode: "supervised",
      appMcp,
      onEvent: (event) => supEvents.push(event),
    });
    await waitPrompt();
    childListener()(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 703,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "app-sup-ro",
            kind: "other",
            name: "mcp__monocode_app__app",
            rawInput: { action: "projects.list", input: {} },
          },
          options: [
            { optionId: "always", kind: "allow_always" },
            { optionId: "once", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        },
      }),
    );
    await vi.waitFor(() => {
      expect(mock.sent.some((m) => m.id === 703 && m.result)).toBe(true);
    });
    expect(mock.sent.find((m) => m.id === 703)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
    expect(supEvents.some((e) => e.type === "approval.requested")).toBe(false);
    finishPrompt();
    await supTurn;
  });
});
