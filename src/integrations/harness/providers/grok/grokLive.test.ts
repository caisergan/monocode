import { describe, expect, it, vi, beforeEach } from "vitest";

const sent: string[] = [];
const spawnedArgs: string[][] = [];
let onLine: ((line: string) => void) | undefined;
let onExit: ((code: number | null) => void) | undefined;

vi.mock("../../core/child", () => ({
  resolveGrokBinary: async () => ({ path: "/fake/grok" }),
  spawnChild: async (_id: string, _path: string, args: string[]) => {
    spawnedArgs.push(args);
  },
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (
    _id: string,
    line: (l: string) => void,
    exit: (c: number | null) => void,
  ) => {
    onLine = line;
    onExit = exit;
  },
  writeChild: async (_id: string, line: string) => {
    sent.push(line);
  },
}));

const {
  bindGrokSession,
  compactGrokContext,
  sendGrokTurn,
  respondGrokApproval,
  stopGrokSession,
} = await import("./grok");
import type { HarnessEvent } from "../../core/types";

function reply(id: number, result: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
const parse = () => sent.map((s) => JSON.parse(s));
const waitFor = async (pred: () => boolean, label: string) => {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(
    `timed out waiting for ${label}; sent=${JSON.stringify(parse().map((m) => m.method ?? `reply:${m.id}`))}`,
  );
};

const initResult = {
  protocolVersion: 1,
  authMethods: [{ id: "cached_token" }],
  _meta: {
    defaultAuthMethodId: "cached_token",
    modelState: {
      currentModelId: "grok-4.6",
      availableModels: [
        {
          modelId: "grok-4.6",
          name: "Grok 4.6",
          _meta: { totalContextTokens: 500000 },
        },
      ],
    },
  },
};

async function handshake() {
  await waitFor(
    () => parse().some((m) => m.method === "initialize"),
    "initialize",
  );
  reply(parse().find((m) => m.method === "initialize")!.id, initResult);
  await waitFor(
    () => parse().some((m) => m.method === "authenticate"),
    "authenticate",
  );
  reply(parse().find((m) => m.method === "authenticate")!.id, {});
  await waitFor(
    () => parse().some((m) => m.method === "session/new"),
    "session/new",
  );
  reply(parse().find((m) => m.method === "session/new")!.id, {
    sessionId: "S1",
    models: { currentModelId: "grok-4.6" },
  });
}

describe("grok live turn sequence", () => {
  beforeEach(() => {
    sent.length = 0;
    spawnedArgs.length = 0;
  });

  it("authenticates, selects the model, and prompts", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGrokTurn({
      sessionId: "t1",
      cwd: "/repo",
      model: "grok:grok-4.6",
      modelSettings: { effort: "high" },
      runtimeMode: "supervised",
      text: "hey",
      attachments: [
        {
          id: "image-1",
          name: "screenshot.png",
          mimeType: "image/png",
          kind: "image",
          size: 3,
          data: "YWJj",
        },
      ],
      onEvent: (e) => events.push(e),
    });
    await handshake();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    const promptRequest = parse().find((m) => m.method === "session/prompt")!;
    expect(promptRequest.params.prompt).toEqual([
      { type: "text", text: "hey" },
      { type: "image", mimeType: "image/png", data: "YWJj" },
    ]);
    reply(promptRequest.id, {
      stopReason: "end_turn",
    });
    await turn;
    expect(events.some((e) => e.type === "session.providerBound")).toBe(true);
    expect(parse().some((m) => m.method === "authenticate")).toBe(true);
    await stopGrokSession("t1");
  });

  it("surfaces a supervised permission request instead of auto-approving", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGrokTurn({
      sessionId: "t2",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      text: "run git",
      attachments: [],
      onEvent: (e) => events.push(e),
    });
    await handshake();
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    const promptId = parse().find((m) => m.method === "session/prompt")!.id;
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/request_permission",
        params: {
          sessionId: "S1",
          toolCall: {
            toolCallId: "call_a",
            title: "Execute `git status`",
            kind: "execute",
            rawInput: { variant: "Bash", command: "git status" },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((e) => e.type === "approval.requested"),
      "approval.requested",
    );
    respondGrokApproval("t2", 1, "allow");
    await waitFor(
      () => parse().some((m) => m.id === 1 && m.result),
      "permission response",
    );
    const response = parse().find((m) => m.id === 1 && m.result);
    expect(response.result.outcome.optionId).toBe("allow-once");
    reply(promptId, { stopReason: "end_turn" });
    await turn;
    await stopGrokSession("t2");
  });

  it("routes a late exit to the current turn's listener", async () => {
    const turn1Events: HarnessEvent[] = [];
    const turn2Events: HarnessEvent[] = [];
    const base = {
      sessionId: "t3",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised" as const,
      attachments: [],
    };

    const turn1 = sendGrokTurn({
      ...base,
      text: "hey",
      onEvent: (e) => turn1Events.push(e),
    });
    await handshake();
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t1",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn1;

    sent.length = 0;
    const turn2 = sendGrokTurn({
      ...base,
      text: "again",
      onEvent: (e) => turn2Events.push(e),
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t2",
    );
    onExit!(1);
    await turn2.catch(() => undefined);

    expect(turn2Events.some((e) => e.type === "session.ended")).toBe(true);
    expect(turn1Events.some((e) => e.type === "session.ended")).toBe(false);
    await stopGrokSession("t3");
  });

  it("compacts with Grok's ACP extension instead of a slash-command prompt", async () => {
    const turn = sendGrokTurn({
      sessionId: "t4",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      text: "hey",
      attachments: [],
      onEvent: () => undefined,
    });
    await handshake();
    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "session/prompt",
    );
    const prompt = parse().find(
      (message) => message.method === "session/prompt",
    )!;
    reply(prompt.id, { stopReason: "end_turn" });
    await turn;
    sent.length = 0;

    const compact = compactGrokContext({
      sessionId: "t4",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });
    await waitFor(
      () =>
        parse().some(
          (message) => message.method === "_x.ai/compact_conversation",
        ),
      "compact_conversation",
    );
    const request = parse().find(
      (message) => message.method === "_x.ai/compact_conversation",
    )!;
    expect(request.params).toEqual({ sessionId: "S1" });
    expect(parse().some((message) => message.method === "session/prompt")).toBe(
      false,
    );
    reply(request.id, {});
    await compact;
    await stopGrokSession("t4");
  });

  it("keeps a long-running session/prompt alive past 31 minutes while compaction stays bounded", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const events: HarnessEvent[] = [];
      let settled = false;
      const turn = sendGrokTurn({
        sessionId: "t-long",
        cwd: "/repo",
        model: "grok:grok-4.6",
        runtimeMode: "supervised",
        text: "long task",
        attachments: [],
        onEvent: (e) => events.push(e),
      }).finally(() => {
        settled = true;
      });
      await handshake();
      await waitFor(
        () => parse().some((message) => message.method === "session/prompt"),
        "session/prompt",
      );
      const prompt = parse().find(
        (message) => message.method === "session/prompt",
      )!;

      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(settled).toBe(false);
      expect(events.some((e) => e.type === "session.error")).toBe(false);

      reply(prompt.id, { stopReason: "end_turn" });
      await turn;
      expect(settled).toBe(true);
      expect(events).toContainEqual({ type: "message.completed" });

      // Compaction still retains its 30-minute timeout.
      sent.length = 0;
      const compact = compactGrokContext({
        sessionId: "t-long",
        cwd: "/repo",
        model: "grok:grok-4.6",
        runtimeMode: "supervised",
        onEvent: () => undefined,
      });
      const compactFailure = expect(compact).rejects.toThrow(
        /_x\.ai\/compact_conversation timed out/,
      );
      await waitFor(
        () =>
          parse().some(
            (message) => message.method === "_x.ai/compact_conversation",
          ),
        "compact_conversation",
      );
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      await compactFailure;
    } finally {
      vi.useRealTimers();
      await stopGrokSession("t-long");
    }
  });

  it("runs read-only mode in plan permission mode and denies mutating permissions synchronously", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGrokTurn({
      sessionId: "t-ro",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "read-only",
      text: "inspect",
      attachments: [],
      onEvent: (e) => events.push(e),
    });
    await handshake();
    expect(spawnedArgs.at(-1)).toContain("--permission-mode");
    expect(spawnedArgs.at(-1)).toContain("plan");
    expect(spawnedArgs.at(-1)).not.toContain("--always-approve");
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    const promptId = parse().find((m) => m.method === "session/prompt")!.id;

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "session/request_permission",
        params: {
          sessionId: "S1",
          toolCall: { toolCallId: "c_read", kind: "read", title: "Read file" },
          options: [
            { optionId: "opt-allow", kind: "allow_once" },
            { optionId: "opt-deny", kind: "reject_once" },
          ],
        },
      }),
    );
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "session/request_permission",
        params: {
          sessionId: "S1",
          toolCall: { toolCallId: "c_exec", kind: "execute", title: "Run rm" },
          options: [
            { optionId: "opt-allow", kind: "allow_once" },
            { optionId: "opt-deny", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () =>
        parse().some((m) => m.id === 21 && m.result) &&
        parse().some((m) => m.id === 22 && m.result),
      "read-only replies",
    );
    expect(parse().find((m) => m.id === 21 && m.result).result.outcome.optionId).toBe(
      "opt-allow",
    );
    expect(parse().find((m) => m.id === 22 && m.result).result.outcome.optionId).toBe(
      "opt-deny",
    );
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);

    reply(promptId, { stopReason: "end_turn" });
    await turn;
    await stopGrokSession("t-ro");
  });

  it("emits canRemember and selects allow_always on session approval replies", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGrokTurn({
      sessionId: "t-remember",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      text: "run tests",
      attachments: [],
      onEvent: (e) => events.push(e),
    });
    await handshake();
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    const promptId = parse().find((m) => m.method === "session/prompt")!.id;
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "session/request_permission",
        params: {
          sessionId: "S1",
          toolCall: {
            toolCallId: "call_rem",
            title: "Execute `npm test`",
            kind: "execute",
            rawInput: { variant: "Bash", command: "npm test" },
          },
          options: [
            { optionId: "once-1", kind: "allow_once" },
            { optionId: "always-2", kind: "allow_always" },
            { optionId: "no-3", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((e) => e.type === "approval.requested"),
      "approval.requested",
    );
    const asked = events.find(
      (e): e is Extract<HarnessEvent, { type: "approval.requested" }> =>
        e.type === "approval.requested",
    )!;
    expect(asked.canRemember).toBe(true);

    respondGrokApproval("t-remember", 31, "session");
    await waitFor(
      () => parse().some((m) => m.id === 31 && m.result),
      "session permission response",
    );
    expect(parse().find((m) => m.id === 31 && m.result).result.outcome.optionId).toBe(
      "always-2",
    );
    expect(events).toContainEqual({
      type: "approval.resolved",
      requestId: 31,
      decision: "allow",
    });

    reply(promptId, { stopReason: "end_turn" });
    await turn;
    await stopGrokSession("t-remember");
  });

  it("passes appMcp into ACP mcpServers on session/new and session/load", async () => {
    const appMcp = {
      name: "monocode_app",
      command: "/usr/local/bin/monocode-host",
      args: ["app-mcp", "thread"],
      env: { MONOCODE_APP_ENDPOINT: "127.0.0.1:7000" },
    };
    const expectedMcp = [
      {
        name: "monocode_app",
        command: "/usr/local/bin/monocode-host",
        args: ["app-mcp", "thread"],
        env: [{ name: "MONOCODE_APP_ENDPOINT", value: "127.0.0.1:7000" }],
      },
    ];

    const turn1 = sendGrokTurn({
      sessionId: "t-mcp",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      appMcp,
      text: "hello",
      onEvent: () => undefined,
    });
    await handshake();
    expect(parse().find((m) => m.method === "session/new")!.params.mcpServers).toEqual(
      expectedMcp,
    );
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt 1",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn1;
    await stopGrokSession("t-mcp");

    sent.length = 0;
    bindGrokSession("t-mcp", "S1", "/repo");
    const turn2 = sendGrokTurn({
      sessionId: "t-mcp",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      appMcp,
      text: "again",
      onEvent: () => undefined,
    });
    await waitFor(
      () => parse().some((m) => m.method === "initialize"),
      "initialize 2",
    );
    reply(parse().find((m) => m.method === "initialize")!.id, initResult);
    await waitFor(
      () => parse().some((m) => m.method === "authenticate"),
      "authenticate 2",
    );
    reply(parse().find((m) => m.method === "authenticate")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/resume"),
      "session/resume",
    );
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: parse().find((m) => m.method === "session/resume")!.id,
        error: { code: -32601, message: "unsupported" },
      }),
    );
    await waitFor(
      () => parse().some((m) => m.method === "session/load"),
      "session/load",
    );
    expect(parse().find((m) => m.method === "session/load")!.params.mcpServers).toEqual(
      expectedMcp,
    );
    reply(parse().find((m) => m.method === "session/load")!.id, {
      sessionId: "S1",
      models: { currentModelId: "grok-4.6" },
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt 2",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn2;
    await stopGrokSession("t-mcp");
  });

  it("auto-allows read-only monocode_app calls with allow_once in read-only and supervised while denying mutating calls in read-only", async () => {
    const appMcp = {
      name: "monocode_app",
      command: process.execPath,
      args: ["cli.js", "app-mcp", "thread"],
      env: { MONOCODE_APP_ENDPOINT: "127.0.0.1:7000" },
    };
    const roEvents: HarnessEvent[] = [];
    const roTurn = sendGrokTurn({
      sessionId: "t-app-policy",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "read-only",
      appMcp,
      text: "inspect",
      onEvent: (event) => roEvents.push(event),
    });
    await handshake();
    await waitFor(() => parse().some((m) => m.method === "session/prompt"), "ro prompt");

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 901,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "grok-app-ro",
            kind: "other",
            title: "monocode_app/app",
            rawInput: { action: "notes.list", input: {} },
          },
          options: [
            { optionId: "allow_always", kind: "allow_always" },
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      }),
    );
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 902,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "grok-app-mut",
            kind: "other",
            title: "monocode_app/app",
            rawInput: { action: "agents.start", input: { name: "w1" } },
          },
          options: [
            { optionId: "allow_always", kind: "allow_always" },
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () =>
        parse().some((m) => m.id === 901 && m.result) &&
        parse().some((m) => m.id === 902 && m.result),
      "grok app policy replies",
    );
    expect(parse().find((m) => m.id === 901)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(parse().find((m) => m.id === 902)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    expect(roEvents.some((e) => e.type === "approval.requested")).toBe(false);
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await roTurn;

    // Supervised mode: read-only app call is auto-allowed with allow_once without prompting.
    sent.length = 0;
    const supEvents: HarnessEvent[] = [];
    const supTurn = sendGrokTurn({
      sessionId: "t-app-policy-sup",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      appMcp,
      text: "check",
      onEvent: (event) => supEvents.push(event),
    });
    await handshake();
    await waitFor(() => parse().some((m) => m.method === "session/prompt"), "sup prompt");
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 903,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "grok-sup-ro",
            kind: "other",
            name: "mcp__monocode_app__app",
            rawInput: { action: "projects.list", input: {} },
          },
          options: [
            { optionId: "allow_always", kind: "allow_always" },
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(() => parse().some((m) => m.id === 903 && m.result), "grok sup ro");
    expect(parse().find((m) => m.id === 903)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(supEvents.some((e) => e.type === "approval.requested")).toBe(false);
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await supTurn;
    await stopGrokSession("t-app-policy");
    await stopGrokSession("t-app-policy-sup");
  });
});
