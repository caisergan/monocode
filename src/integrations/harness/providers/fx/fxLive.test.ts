import { describe, expect, it, vi, beforeEach } from "vitest";

const sent: string[] = [];
let onLine: ((line: string) => void) | undefined;
let onExit: ((code: number | null) => void) | undefined;

vi.mock("../../core/child", () => ({
  resolveFxBinary: async () => ({ path: "/fake/fx" }),
  spawnChild: async () => undefined,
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

const { bindFxSession, sendFxTurn, stopFxSession } = await import("./fx");
import type { HarnessEvent } from "../../core/types";

function reply(id: number, result: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
function notify(update: unknown) {
  onLine!(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "S1", update },
    }),
  );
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

describe("fx live turn sequence", () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it("auto-approves a permission request instead of blocking the turn", async () => {
    const events: HarnessEvent[] = [];
    const input = {
      sessionId: "t1",
      cwd: "/repo",
      model: "fx:zai/glm-5.2",
      modelSettings: {},
      runtimeMode: "supervised" as const,
      text: "hey",
      attachments: [],
      onEvent: (e: HarnessEvent) => events.push(e),
    };

    const turn1 = sendFxTurn(input as never);
    await waitFor(
      () => parse().some((m) => m.method === "initialize"),
      "initialize",
    );
    reply(parse().find((m) => m.method === "initialize")!.id, {
      protocolVersion: 1,
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/new"),
      "session/new",
    );
    reply(parse().find((m) => m.method === "session/new")!.id, {
      sessionId: "S1",
      configOptions: [
        { id: "provider", category: "model", currentValue: "gateway" },
        { id: "model", category: "model", currentValue: "zai/glm-5.2" },
        { id: "mode", category: "mode", currentValue: "ask" },
      ],
    });
    // model already matches -> set_config_option is skipped; set_mode then prompt
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode t1",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t1",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn1;
    console.log(
      "TURN 1 OK, messages:",
      parse().map((m) => m.method ?? `reply:${m.id}`),
    );

    // ---- turn 2 ----
    sent.length = 0;
    const turn2 = sendFxTurn({ ...input, text: "check the repo" } as never);
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode t2",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t2",
    );
    const promptId = parse().find((m) => m.method === "session/prompt")!.id;
    console.log(
      "turn2 outbound ids:",
      parse().map((m) => `${m.method}=${m.id}`),
    );

    notify({
      sessionUpdate: "tool_call",
      toolCallId: "call_a",
      title: "Running",
      kind: "execute",
      status: "pending",
    });

    // fx numbers its OWN requests from 1
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/request_permission",
        params: {
          sessionId: "S1",
          toolCall: {
            toolCallId: "call_a",
            title: "terminal.exec git status -s",
            kind: "execute",
            status: "pending",
            rawInput: {
              action: "exec",
              command: "git status -s",
              cwd: "/repo",
            },
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            {
              optionId: "allow_always",
              name: "Allow for this session",
              kind: "allow_always",
            },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      }),
    );

    await waitFor(
      () => parse().some((m) => m.id === 1 && m.result),
      "auto permission response",
    );
    const response = parse().find((m) => m.id === 1 && m.result);
    console.log(
      "auto-approved without any UI round trip:",
      JSON.stringify(response),
    );
    expect(response.result.outcome.optionId).toBe("allow_always");
    expect(
      events.some((e) => e.type === "approval.requested"),
      "fx must never park a turn on an approval",
    ).toBe(false);

    reply(promptId, { stopReason: "end_turn" });
    await turn2;
    await stopFxSession("t1");
  });

  it("routes a late exit to the current turn's listener, not turn 1's", async () => {
    const turn1Events: HarnessEvent[] = [];
    const turn2Events: HarnessEvent[] = [];
    const base = {
      sessionId: "t2",
      cwd: "/repo",
      model: "fx:zai/glm-5.2",
      modelSettings: {},
      runtimeMode: "supervised" as const,
      attachments: [],
    };

    const turn1 = sendFxTurn({
      ...base,
      text: "hey",
      onEvent: (e: HarnessEvent) => turn1Events.push(e),
    } as never);
    await waitFor(
      () => parse().some((m) => m.method === "initialize"),
      "initialize",
    );
    reply(parse().find((m) => m.method === "initialize")!.id, {
      protocolVersion: 1,
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/new"),
      "session/new",
    );
    reply(parse().find((m) => m.method === "session/new")!.id, {
      sessionId: "S2",
      configOptions: [
        { id: "model", category: "model", currentValue: "zai/glm-5.2" },
      ],
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode t1",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t1",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn1;

    // Turn 2 registers a new listener; fx then dies mid-turn.
    sent.length = 0;
    const turn2 = sendFxTurn({
      ...base,
      text: "again",
      onEvent: (e: HarnessEvent) => turn2Events.push(e),
    } as never);
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode t2",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t2",
    );
    onExit!(1);
    await turn2.catch(() => undefined);

    expect(
      turn2Events.some((e) => e.type === "session.ended"),
      "session.ended must reach the turn that is actually running",
    ).toBe(true);
    expect(turn1Events.some((e) => e.type === "session.ended")).toBe(false);
    await stopFxSession("t2");
  });

  it("keeps a long-running session/prompt alive past 31 minutes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const events: HarnessEvent[] = [];
      let settled = false;
      const turn = sendFxTurn({
        sessionId: "t-long",
        cwd: "/repo",
        model: "fx:zai/glm-5.2",
        modelSettings: {},
        runtimeMode: "supervised" as const,
        text: "long task",
        attachments: [],
        onEvent: (e: HarnessEvent) => events.push(e),
      } as never).finally(() => {
        settled = true;
      });

      await waitFor(
        () => parse().some((m) => m.method === "initialize"),
        "initialize",
      );
      reply(parse().find((m) => m.method === "initialize")!.id, {
        protocolVersion: 1,
      });
      await waitFor(
        () => parse().some((m) => m.method === "session/new"),
        "session/new",
      );
      reply(parse().find((m) => m.method === "session/new")!.id, {
        sessionId: "S-long",
        configOptions: [
          { id: "model", category: "model", currentValue: "zai/glm-5.2" },
        ],
      });
      await waitFor(
        () => parse().some((m) => m.method === "session/set_mode"),
        "set_mode",
      );
      reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
      await waitFor(
        () => parse().some((m) => m.method === "session/prompt"),
        "prompt",
      );
      const promptId = parse().find((m) => m.method === "session/prompt")!.id;

      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(settled).toBe(false);
      expect(events.some((e) => e.type === "session.error")).toBe(false);

      reply(promptId, { stopReason: "end_turn" });
      await turn;
      expect(settled).toBe(true);
      expect(events).toContainEqual({ type: "message.completed" });
    } finally {
      vi.useRealTimers();
      await stopFxSession("t-long");
    }
  });

  it("sets ask mode, allows reads, and denies mutating permissions in read-only mode", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendFxTurn({
      sessionId: "t-ro",
      cwd: "/repo",
      model: "fx:zai/glm-5.2",
      modelSettings: {},
      runtimeMode: "read-only",
      text: "inspect only",
      attachments: [],
      onEvent: (e: HarnessEvent) => events.push(e),
    });

    await waitFor(
      () => parse().some((m) => m.method === "initialize"),
      "initialize",
    );
    reply(parse().find((m) => m.method === "initialize")!.id, {
      protocolVersion: 1,
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/new"),
      "session/new",
    );
    reply(parse().find((m) => m.method === "session/new")!.id, {
      sessionId: "S-ro",
      configOptions: [
        { id: "model", category: "model", currentValue: "zai/glm-5.2" },
      ],
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode",
    );
    const setMode = parse().find((m) => m.method === "session/set_mode")!;
    expect(setMode.params.modeId).toBe("ask");
    reply(setMode.id, {});

    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    const promptId = parse().find((m) => m.method === "session/prompt")!.id;

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "session/request_permission",
        params: {
          sessionId: "S-ro",
          toolCall: { toolCallId: "call_exec", title: "Run rm -rf", kind: "execute" },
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
        id: 11,
        method: "session/request_permission",
        params: {
          sessionId: "S-ro",
          toolCall: { toolCallId: "call_read", title: "Read file", kind: "read" },
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      }),
    );

    await waitFor(
      () =>
        parse().some((m) => m.id === 10 && m.result) &&
        parse().some((m) => m.id === 11 && m.result),
      "read-only permission replies",
    );
    expect(parse().find((m) => m.id === 10 && m.result).result.outcome.optionId).toBe(
      "reject_once",
    );
    expect(parse().find((m) => m.id === 11 && m.result).result.outcome.optionId).toBe(
      "allow_once",
    );
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);

    reply(promptId, { stopReason: "end_turn" });
    await turn;
    await stopFxSession("t-ro");
  });

  it("passes appMcp into ACP mcpServers on session/new and session/load", async () => {
    const appMcp = {
      name: "monocode_app",
      command: "/usr/local/bin/monocode-host",
      args: ["app-mcp", "thread"],
      env: { MONOCODE_APP_ENDPOINT: "127.0.0.1:5000" },
    };
    const expectedMcp = [
      {
        name: "monocode_app",
        command: "/usr/local/bin/monocode-host",
        args: ["app-mcp", "thread"],
        env: [{ name: "MONOCODE_APP_ENDPOINT", value: "127.0.0.1:5000" }],
      },
    ];

    const turn1 = sendFxTurn({
      sessionId: "t-mcp",
      cwd: "/repo",
      model: "fx:zai/glm-5.2",
      runtimeMode: "supervised",
      appMcp,
      text: "hello",
      onEvent: () => undefined,
    });
    await waitFor(
      () => parse().some((m) => m.method === "initialize"),
      "initialize",
    );
    reply(parse().find((m) => m.method === "initialize")!.id, {
      protocolVersion: 1,
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/new"),
      "session/new",
    );
    expect(parse().find((m) => m.method === "session/new")!.params.mcpServers).toEqual(
      expectedMcp,
    );
    reply(parse().find((m) => m.method === "session/new")!.id, {
      sessionId: "S-mcp",
      configOptions: [{ id: "model", category: "model", currentValue: "zai/glm-5.2" }],
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn1;
    await stopFxSession("t-mcp");

    // Verify session/load fallback also receives mcpServers.
    sent.length = 0;
    bindFxSession("t-mcp", "S-mcp", "/repo");
    const turn2 = sendFxTurn({
      sessionId: "t-mcp",
      cwd: "/repo",
      model: "fx:zai/glm-5.2",
      runtimeMode: "supervised",
      appMcp,
      text: "again",
      onEvent: () => undefined,
    });
    await waitFor(
      () => parse().some((m) => m.method === "initialize"),
      "initialize 2",
    );
    reply(parse().find((m) => m.method === "initialize")!.id, {
      protocolVersion: 1,
    });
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
      sessionId: "S-mcp",
      configOptions: [{ id: "model", category: "model", currentValue: "zai/glm-5.2" }],
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode 2",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt 2",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn2;
    await stopFxSession("t-mcp");
  });

  it("auto-allows read-only monocode_app calls with allow_once in read-only and supervised while denying mutating calls in read-only", async () => {
    const appMcp = {
      name: "monocode_app",
      command: process.execPath,
      args: ["cli.js", "app-mcp", "thread"],
      env: { MONOCODE_APP_ENDPOINT: "127.0.0.1:9000" },
    };
    const turn = sendFxTurn({
      sessionId: "t-app-policy",
      cwd: "/repo",
      model: "fx:zai/glm-5.2",
      runtimeMode: "read-only",
      appMcp,
      text: "inspect",
      onEvent: () => undefined,
    });
    await waitFor(() => parse().some((m) => m.method === "initialize"), "init");
    reply(parse().find((m) => m.method === "initialize")!.id, { protocolVersion: 1 });
    await waitFor(() => parse().some((m) => m.method === "session/new"), "new");
    reply(parse().find((m) => m.method === "session/new")!.id, {
      sessionId: "S-app",
      configOptions: [{ id: "model", category: "model", currentValue: "zai/glm-5.2" }],
    });
    await waitFor(() => parse().some((m) => m.method === "session/set_mode"), "mode");
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(() => parse().some((m) => m.method === "session/prompt"), "prompt");

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 801,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "fx-app-ro",
            kind: "other",
            title: "monocode_app__app",
            rawInput: { action: "folders.list", input: {} },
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
        id: 802,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "fx-app-mut",
            kind: "other",
            title: "monocode_app__app",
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
        parse().some((m) => m.id === 801 && m.result) &&
        parse().some((m) => m.id === 802 && m.result),
      "fx app policy replies",
    );
    expect(parse().find((m) => m.id === 801)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(parse().find((m) => m.id === 802)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn;

    // Supervised mode: read-only app call picks allow_once (never allow_always).
    sent.length = 0;
    const supTurn = sendFxTurn({
      sessionId: "t-app-policy",
      cwd: "/repo",
      model: "fx:zai/glm-5.2",
      runtimeMode: "supervised",
      appMcp,
      text: "check",
      onEvent: () => undefined,
    });
    await waitFor(() => parse().some((m) => m.method === "session/set_mode"), "sup mode");
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(() => parse().some((m) => m.method === "session/prompt"), "sup prompt");
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 803,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "fx-sup-ro",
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
    await waitFor(() => parse().some((m) => m.id === 803 && m.result), "fx sup ro");
    expect(parse().find((m) => m.id === 803)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await supTurn;
    await stopFxSession("t-app-policy");
  });
});
