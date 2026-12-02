import { beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
let onLine: ((line: string) => void) | undefined;
let onStderr: ((line: string) => void) | undefined;
let writeChildHook: ((line: string) => Promise<void> | void) | undefined;
const textFiles = new Map<string, string>();

vi.mock("../../core/child", () => ({
  resolveHermesBinary: async () => ({ path: "/fake/hermes" }),
  spawnChild: async () => undefined,
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (
    _id: string,
    line: (value: string) => void,
    _exit: (code: number | null) => void,
    stderr: (value: string) => void,
  ) => {
    onLine = line;
    onStderr = stderr;
  },
  writeChild: async (_id: string, line: string) => {
    sent.push(line);
    if (writeChildHook) await writeChildHook(line);
  },
  readHarnessTextFile: async (path: string) => {
    const content = textFiles.get(path);
    if (content == null) throw new Error(`missing ${path}`);
    return content;
  },
}));

const {
  bindHermesSession,
  cancelHermesTurn,
  respondHermesApproval,
  respondHermesQuestion,
  sendHermesTurn,
  setHermesBackgroundTimingsForTests,
  steerHermesTurn,
  stopHermesSession,
} = await import("./hermes");
import { TurnNotReadyError, type HarnessEvent } from "../../core/types";

const parse = () => sent.map((line) => JSON.parse(line));

function reply(id: number, result: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

function replyError(id: number, message: string, code = -32000) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}

async function waitFor(predicate: () => boolean, label: string) {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(
    `timed out waiting for ${label}; sent=${JSON.stringify(parse().map((message) => message.method ?? `reply:${message.id}`))}`,
  );
}

async function initialize() {
  await waitFor(
    () => parse().some((message) => message.method === "initialize"),
    "initialize",
  );
  const request = parse().find((message) => message.method === "initialize")!;
  reply(request.id, { protocolVersion: 1 });
}

async function newSession() {
  await waitFor(
    () => parse().some((message) => message.method === "session/new"),
    "session/new",
  );
  const request = parse().find((message) => message.method === "session/new")!;
  reply(request.id, {
    sessionId: "hermes-session-1",
    models: { currentModelId: "nous:hermes-4" },
  });
}

describe("Hermes live ACP sequence", () => {
  beforeEach(() => {
    sent.length = 0;
    onLine = undefined;
    onStderr = undefined;
    writeChildHook = undefined;
    textFiles.clear();
    setHermesBackgroundTimingsForTests();
  });

  it("starts Hermes ACP, selects model and mode, and sends attachments", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendHermesTurn({
      sessionId: "hermes-live-new",
      cwd: "/repo",
      model: "hermes:openrouter:gpt-5",
      runtimeMode: "auto-accept-edits",
      text: "inspect this",
      attachments: [
        {
          id: "image-1",
          name: "screen.png",
          mimeType: "image/png",
          kind: "image",
          size: 4,
          data: "AAAA",
        },
      ],
      onEvent: (event) => events.push(event),
    });

    onStderr?.(
      "2026-09-17 10:24:42 [WARNING] agent.credential_pool: Copilot token exchange degraded to RAW token (exchange unavailable)",
    );

    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((message) => message.method === "session/set_model"),
      "session/set_model",
    );
    const setModel = parse().find(
      (message) => message.method === "session/set_model",
    )!;
    expect(setModel.params.modelId).toBe("openrouter:gpt-5");
    reply(setModel.id, {});

    await waitFor(
      () => parse().some((message) => message.method === "session/set_mode"),
      "session/set_mode",
    );
    const setMode = parse().find(
      (message) => message.method === "session/set_mode",
    )!;
    expect(setMode.params.modeId).toBe("accept_edits");
    reply(setMode.id, {});

    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "session/prompt",
    );
    const prompt = parse().find(
      (message) => message.method === "session/prompt",
    )!;
    expect(prompt.params.prompt).toEqual([
      { type: "text", text: "inspect this" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ]);
    reply(prompt.id, { stopReason: "end_turn" });

    await turn;
    expect(events).toContainEqual({
      type: "session.providerBound",
      providerSessionId: "hermes-session-1",
    });
    expect(events.some((event) => event.type === "session.error")).toBe(false);
    await stopHermesSession("hermes-live-new");
  });

  it("loads a bound Hermes session instead of creating a new one", async () => {
    bindHermesSession("hermes-live-load", "persisted-session", "/repo");
    const turn = sendHermesTurn({
      sessionId: "hermes-live-load",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "continue",
      attachments: [],
      onEvent: () => undefined,
    });

    await initialize();
    await waitFor(
      () => parse().some((message) => message.method === "session/load"),
      "session/load",
    );
    const load = parse().find((message) => message.method === "session/load")!;
    expect(load.params.sessionId).toBe("persisted-session");
    reply(load.id, { models: { currentModelId: "nous:hermes-4" } });

    await waitFor(
      () => parse().some((message) => message.method === "session/set_mode"),
      "session/set_mode",
    );
    const setMode = parse().find(
      (message) => message.method === "session/set_mode",
    )!;
    reply(setMode.id, {});
    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "session/prompt",
    );
    const prompt = parse().find(
      (message) => message.method === "session/prompt",
    )!;
    reply(prompt.id, { stopReason: "end_turn" });

    await turn;
    expect(parse().some((message) => message.method === "session/new")).toBe(
      false,
    );
    expect(parse().some((message) => message.method === "session/resume")).toBe(
      false,
    );
    await stopHermesSession("hermes-live-load");
  });

  it("uses Hermes permission option ids for supervised approvals", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendHermesTurn({
      sessionId: "hermes-live-permission",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "run git",
      attachments: [],
      onEvent: (event) => events.push(event),
    });

    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((message) => message.method === "session/set_mode"),
      "session/set_mode",
    );
    const setMode = parse().find(
      (message) => message.method === "session/set_mode",
    )!;
    reply(setMode.id, {});
    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "session/prompt",
    );
    const prompt = parse().find(
      (message) => message.method === "session/prompt",
    )!;

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 91,
        method: "session/request_permission",
        params: {
          sessionId: "hermes-session-1",
          toolCall: {
            toolCallId: "tool-1",
            title: "Run git status",
            kind: "execute",
            rawInput: { command: "git status" },
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((event) => event.type === "approval.requested"),
      "approval.requested",
    );
    respondHermesApproval("hermes-live-permission", 91, "allow");
    await waitFor(
      () => parse().some((message) => message.id === 91 && message.result),
      "permission response",
    );
    const response = parse().find(
      (message) => message.id === 91 && message.result,
    )!;
    expect(response.result.outcome.optionId).toBe("allow_once");
    reply(prompt.id, { stopReason: "end_turn" });

    await turn;
    await stopHermesSession("hermes-live-permission");
  });

  it("allows a request for the session with Hermes's always option", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendHermesTurn({
      sessionId: "hermes-live-always",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "run tests",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((message) => message.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((message) => message.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "session/prompt",
    );
    const prompt = parse().find((message) => message.method === "session/prompt")!;
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 92,
        method: "session/request_permission",
        params: {
          sessionId: "hermes-session-1",
          toolCall: { toolCallId: "tool-2", title: "Run npm test", kind: "execute" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "always-7", name: "Always allow", kind: "allow_always" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((event) => event.type === "approval.requested"),
      "approval.requested",
    );
    expect(events.find((event) => event.type === "approval.requested")).toMatchObject({
      canRemember: true,
    });
    respondHermesApproval("hermes-live-always", 92, "session");
    await waitFor(
      () => parse().some((message) => message.id === 92 && message.result),
      "permission response",
    );
    expect(
      parse().find((message) => message.id === 92 && message.result)!.result.outcome
        .optionId,
    ).toBe("always-7");
    expect(events).toContainEqual({
      type: "approval.resolved",
      requestId: 92,
      decision: "allow",
    });
    reply(prompt.id, { stopReason: "end_turn" });
    await turn;
    await stopHermesSession("hermes-live-always");
  });

  it("keeps the turn open until Hermes answers a mid-turn prompt", async () => {
    const turn = sendHermesTurn({
      sessionId: "hermes-live-steer",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "first",
      attachments: [],
      onEvent: () => undefined,
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((message) => message.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((message) => message.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "session/prompt",
    );
    const main = parse().find((message) => message.method === "session/prompt")!;

    const steered = steerHermesTurn({
      sessionId: "hermes-live-steer",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      text: "also this",
    });
    await waitFor(
      () => parse().filter((message) => message.method === "session/prompt").length === 2,
      "steer prompt",
    );
    const steer = parse().filter((message) => message.method === "session/prompt")[1];
    expect(steer.params.prompt).toEqual([{ type: "text", text: "/steer also this" }]);

    // Hermes steer-receipt echo is suppressed from emitted deltas.
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "hermes-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "⏩ Steer queued for the active turn: also this",
            },
          },
        },
      }),
    );

    let finished = false;
    void turn.then(() => (finished = true));
    // Hermes queued it: the first prompt ends, the turn waits for the second.
    reply(main.id, { stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(finished).toBe(false);
    reply(steer.id, { stopReason: "end_turn" });
    await steered;
    await turn;

    await expect(
      steerHermesTurn({
        sessionId: "hermes-live-steer",
        cwd: "/repo",
        model: "hermes:nous:hermes-4",
        text: "between turns",
      }),
    ).rejects.toBeInstanceOf(TurnNotReadyError);
    await stopHermesSession("hermes-live-steer");
  });

  it("stays busy and resumes after Hermes background subagents finish", async () => {
    const events: HarnessEvent[] = [];
    const transcript = "/tmp/deleg_abcd/task-0.log";
    const manifest = "/tmp/deleg_abcd/manifest.json";
    textFiles.set(
      manifest,
      JSON.stringify({ tasks: [{ index: 0, status: "running" }] }),
    );
    textFiles.set(
      transcript,
      "=== Hermes subagent live transcript ===\n12:00:01 assistant | Found the lifecycle race.\n12:00:02 final | end status=completed",
    );

    const turn = sendHermesTurn({
      sessionId: "hermes-live-background",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "investigate the race",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    let settled = false;
    void turn.then(() => {
      settled = true;
    });

    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((message) => message.method === "session/set_mode"),
      "session/set_mode",
    );
    const setMode = parse().find(
      (message) => message.method === "session/set_mode",
    )!;
    reply(setMode.id, {});
    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "first session/prompt",
    );
    const firstPrompt = parse().find(
      (message) => message.method === "session/prompt",
    )!;

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "hermes-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "delegate-call",
            kind: "agent",
            title: "Delegate task",
            status: "completed",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "dispatched",
                  mode: "background",
                  delegation_id: "deleg_abcd",
                  live_transcripts: [transcript],
                }),
              },
            ],
          },
        },
      }),
    );
    reply(firstPrompt.id, { stopReason: "end_turn" });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(
      events.find(
        (event) =>
          event.type === "tool.updated" && event.callId === "delegate-call",
      ),
    ).toMatchObject({ status: "in_progress", kind: "agent" });

    textFiles.set(
      manifest,
      JSON.stringify({
        completed: "2026-09-21 12:00:02",
        tasks: [{ index: 0, status: "completed" }],
      }),
    );
    await waitFor(
      () =>
        parse().filter((message) => message.method === "session/prompt")
          .length === 2,
      "background continuation prompt",
    );
    const continuation = parse().filter(
      (message) => message.method === "session/prompt",
    )[1]!;
    expect(continuation.params.prompt[0].text).toContain(
      "Found the lifecycle race",
    );
    expect(continuation.params.prompt[0].text).toContain(transcript);
    expect(
      events
        .filter(
          (event) =>
            event.type === "tool.updated" && event.callId === "delegate-call",
        )
        .at(-1),
    ).toMatchObject({ status: "completed", kind: "agent" });

    reply(continuation.id, { stopReason: "end_turn" });
    await turn;
    expect(settled).toBe(true);
    await stopHermesSession("hermes-live-background");
  });

  it("keeps a long-running session/prompt alive past 31 minutes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const events: HarnessEvent[] = [];
      let settled = false;
      const turn = sendHermesTurn({
        sessionId: "hermes-live-long",
        cwd: "/repo",
        model: "hermes:nous:hermes-4",
        runtimeMode: "supervised",
        text: "long task",
        attachments: [],
        onEvent: (event) => events.push(event),
      }).finally(() => {
        settled = true;
      });

      await initialize();
      await newSession();
      await waitFor(
        () => parse().some((message) => message.method === "session/set_mode"),
        "session/set_mode",
      );
      reply(parse().find((message) => message.method === "session/set_mode")!.id, {});
      await waitFor(
        () => parse().some((message) => message.method === "session/prompt"),
        "session/prompt",
      );
      const prompt = parse().find(
        (message) => message.method === "session/prompt",
      )!;

      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(settled).toBe(false);
      expect(events.some((event) => event.type === "session.error")).toBe(false);

      reply(prompt.id, { stopReason: "end_turn" });
      await turn;
      expect(settled).toBe(true);
      expect(events).toContainEqual({ type: "message.completed" });
    } finally {
      vi.useRealTimers();
      await stopHermesSession("hermes-live-long");
    }
  });

  it("emits usage.limited and session.error when a steer rejects after STEER_ACCEPT_MS", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const events: HarnessEvent[] = [];
      const turn = sendHermesTurn({
        sessionId: "hermes-steer-late-err",
        cwd: "/repo",
        model: "hermes:nous:hermes-4",
        runtimeMode: "supervised",
        text: "first",
        attachments: [],
        onEvent: (event) => events.push(event),
      });
      await initialize();
      await newSession();
      await waitFor(
        () => parse().some((message) => message.method === "session/set_mode"),
        "session/set_mode",
      );
      reply(parse().find((message) => message.method === "session/set_mode")!.id, {});
      await waitFor(
        () => parse().some((message) => message.method === "session/prompt"),
        "session/prompt",
      );
      const main = parse().find((message) => message.method === "session/prompt")!;

      const steerPromise = steerHermesTurn({
        sessionId: "hermes-steer-late-err",
        cwd: "/repo",
        model: "hermes:nous:hermes-4",
        text: "second",
      });
      await waitFor(
        () => parse().filter((m) => m.method === "session/prompt").length === 2,
        "steer prompt",
      );
      const steer = parse().filter((m) => m.method === "session/prompt")[1]!;

      // Advance past STEER_ACCEPT_MS (2s) so steerHermesTurn resolves as accepted.
      await vi.advanceTimersByTimeAsync(2_100);
      await steerPromise;

      // Late rejection MUST surface usage.limited + session.error instead of vanishing.
      replyError(steer.id, "HTTP 429 Too Many Requests: rate_limit_exceeded");
      await vi.waitFor(() =>
        expect(events).toContainEqual({ type: "usage.limited" }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.error",
          message: expect.stringContaining("429"),
        }),
      );

      reply(main.id, { stopReason: "end_turn" });
      await turn;
    } finally {
      vi.useRealTimers();
      await stopHermesSession("hermes-steer-late-err");
    }
  });

  it("pauses STEER_IDLE_MS while an approval, question, or slow tool is active", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const events: HarnessEvent[] = [];
      let finished = false;
      const turn = sendHermesTurn({
        sessionId: "hermes-steer-idle-pause",
        cwd: "/repo",
        model: "hermes:nous:hermes-4",
        runtimeMode: "supervised",
        text: "first",
        attachments: [],
        onEvent: (event) => events.push(event),
      }).finally(() => {
        finished = true;
      });
      await initialize();
      await newSession();
      await waitFor(
        () => parse().some((message) => message.method === "session/set_mode"),
        "session/set_mode",
      );
      reply(parse().find((message) => message.method === "session/set_mode")!.id, {});
      await waitFor(
        () => parse().some((message) => message.method === "session/prompt"),
        "session/prompt",
      );
      const main = parse().find((message) => message.method === "session/prompt")!;

      const steerPromise = steerHermesTurn({
        sessionId: "hermes-steer-idle-pause",
        cwd: "/repo",
        model: "hermes:nous:hermes-4",
        text: "follow up",
      });
      await waitFor(
        () => parse().filter((m) => m.method === "session/prompt").length === 2,
        "steer prompt",
      );
      const steer = parse().filter((m) => m.method === "session/prompt")[1]!;
      await vi.advanceTimersByTimeAsync(2_100);
      await steerPromise;

      // Main prompt finishes; settleSteers waits for the steer.
      reply(main.id, { stopReason: "end_turn" });

      // Approval arrives during steer execution and waits > 60s.
      onLine!(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 501,
          method: "session/request_permission",
          params: {
            toolCall: { toolCallId: "t-slow", title: "terminal: sleep 90" },
            options: [{ optionId: "ok", kind: "allow_once" }],
          },
        }),
      );
      await waitFor(
        () => events.some((e) => e.type === "approval.requested"),
        "approval.requested",
      );

      await vi.advanceTimersByTimeAsync(75_000);
      expect(finished).toBe(false);

      // Approve, then a slow tool runs for > 60s before completing.
      respondHermesApproval("hermes-steer-idle-pause", 501, "allow");
      onLine!(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "t-slow",
              title: "terminal: sleep 90",
              status: "in_progress",
            },
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(75_000);
      expect(finished).toBe(false);

      onLine!(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "t-slow",
              status: "completed",
            },
          },
        }),
      );
      reply(steer.id, { stopReason: "end_turn" });
      await turn;
      expect(finished).toBe(true);
    } finally {
      vi.useRealTimers();
      await stopHermesSession("hermes-steer-idle-pause");
    }
  });

  it("rejects steers with TurnNotReadyError during waitForBackground and re-enables them on handoff", async () => {
    const transcript = "/tmp/deleg_race/task-0.log";
    const manifest = "/tmp/deleg_race/manifest.json";
    textFiles.set(
      manifest,
      JSON.stringify({ tasks: [{ index: 0, status: "running" }] }),
    );
    textFiles.set(transcript, "running...");
    setHermesBackgroundTimingsForTests({ pollMs: 15, stallMs: 10_000 });

    const turn = sendHermesTurn({
      sessionId: "hermes-bg-steer-race",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "run background",
      attachments: [],
      onEvent: () => undefined,
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "first prompt",
    );
    const firstPrompt = parse().find((m) => m.method === "session/prompt")!;
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-1",
            kind: "agent",
            title: "delegate_task: scan repo",
            status: "completed",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "dispatched",
                  mode: "background",
                  delegation_id: "deleg_race",
                  live_transcripts: [transcript],
                }),
              },
            ],
          },
        },
      }),
    );
    reply(firstPrompt.id, { stopReason: "end_turn" });

    // Wait until promptActive flips false while waiting for background.
    await new Promise((r) => setTimeout(r, 25));
    await expect(
      steerHermesTurn({
        sessionId: "hermes-bg-steer-race",
        cwd: "/repo",
        model: "hermes:nous:hermes-4",
        text: "during wait",
      }),
    ).rejects.toBeInstanceOf(TurnNotReadyError);

    // Finish background -> handoff prompt opens -> steering works again.
    textFiles.set(
      manifest,
      JSON.stringify({
        completed: "2026-09-21 12:00:02",
        tasks: [{ index: 0, status: "completed" }],
      }),
    );
    await waitFor(
      () => parse().filter((m) => m.method === "session/prompt").length === 2,
      "handoff prompt",
    );
    const handoff = parse().filter((m) => m.method === "session/prompt")[1]!;

    const steer = steerHermesTurn({
      sessionId: "hermes-bg-steer-race",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      text: "during handoff",
    });
    await waitFor(
      () => parse().filter((m) => m.method === "session/prompt").length === 3,
      "steer during handoff",
    );
    const steerReq = parse().filter((m) => m.method === "session/prompt")[2]!;
    expect(steerReq.params.prompt).toEqual([
      { type: "text", text: "/steer during handoff" },
    ]);
    reply(steerReq.id, { stopReason: "end_turn" });
    await steer;
    reply(handoff.id, { stopReason: "end_turn" });
    await turn;
    await stopHermesSession("hermes-bg-steer-race");
  });

  it("settles a stalled background subagent cleanly as failed instead of hanging forever", async () => {
    const events: HarnessEvent[] = [];
    const transcript = "/tmp/deleg_stall/task-0.log";
    const manifest = "/tmp/deleg_stall/manifest.json";
    textFiles.set(
      manifest,
      JSON.stringify({ tasks: [{ index: 0, status: "running" }] }),
    );
    textFiles.set(transcript, "started...\n");
    setHermesBackgroundTimingsForTests({ pollMs: 10, stallMs: 40 });

    const turn = sendHermesTurn({
      sessionId: "hermes-bg-stall",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "run stalled subagent",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "first prompt",
    );
    const firstPrompt = parse().find((m) => m.method === "session/prompt")!;
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-stall-call",
            kind: "agent",
            title: "delegate_task: crashed child",
            status: "completed",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "dispatched",
                  mode: "background",
                  delegation_id: "deleg_stall",
                  live_transcripts: [transcript],
                }),
              },
            ],
          },
        },
      }),
    );
    reply(firstPrompt.id, { stopReason: "end_turn" });

    // No changes to manifest or transcript -> stall watchdog triggers handoff.
    await waitFor(
      () => parse().filter((m) => m.method === "session/prompt").length === 2,
      "stalled background handoff",
    );
    const handoff = parse().filter((m) => m.method === "session/prompt")[1]!;
    expect(handoff.params.prompt[0].text).toContain("stalled");
    expect(
      events
        .filter(
          (e) => e.type === "tool.updated" && e.callId === "bg-stall-call",
        )
        .at(-1),
    ).toMatchObject({ status: "failed", kind: "agent" });

    reply(handoff.id, { stopReason: "end_turn" });
    await turn;
    await stopHermesSession("hermes-bg-stall");
  });

  it("resets the background stall watchdog when the subagent transcript keeps growing", async () => {
    const events: HarnessEvent[] = [];
    const transcript = "/tmp/deleg_active/task-0.log";
    const manifest = "/tmp/deleg_active/manifest.json";
    textFiles.set(
      manifest,
      JSON.stringify({ tasks: [{ index: 0, status: "running" }] }),
    );
    textFiles.set(transcript, "line 1\n");
    setHermesBackgroundTimingsForTests({ pollMs: 15, stallMs: 70 });

    const turn = sendHermesTurn({
      sessionId: "hermes-bg-progress",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "run active subagent",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "first prompt",
    );
    const firstPrompt = parse().find((m) => m.method === "session/prompt")!;
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-active-call",
            kind: "agent",
            title: "delegate_task: active child",
            status: "completed",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "dispatched",
                  mode: "background",
                  delegation_id: "deleg_active",
                  live_transcripts: [transcript],
                }),
              },
            ],
          },
        },
      }),
    );
    reply(firstPrompt.id, { stopReason: "end_turn" });

    // Append to transcript every 35ms across > 100ms (> 70ms stallMs) — must NOT stall!
    await new Promise((r) => setTimeout(r, 35));
    textFiles.set(transcript, "line 1\nline 2\n");
    await new Promise((r) => setTimeout(r, 35));
    textFiles.set(transcript, "line 1\nline 2\nline 3\n");
    await new Promise((r) => setTimeout(r, 35));
    expect(parse().filter((m) => m.method === "session/prompt")).toHaveLength(1);

    // Complete normally -> settles as completed (not failed/stalled).
    textFiles.set(
      manifest,
      JSON.stringify({
        completed: "2026-09-21 12:00:05",
        tasks: [{ index: 0, status: "completed" }],
      }),
    );
    await waitFor(
      () => parse().filter((m) => m.method === "session/prompt").length === 2,
      "completed background handoff",
    );
    const handoff = parse().filter((m) => m.method === "session/prompt")[1]!;
    expect(handoff.params.prompt[0].text).not.toContain("\"status\": \"stalled\"");
    expect(
      events
        .filter(
          (e) => e.type === "tool.updated" && e.callId === "bg-active-call",
        )
        .at(-1),
    ).toMatchObject({ status: "completed", kind: "agent" });

    reply(handoff.id, { stopReason: "end_turn" });
    await turn;
    await stopHermesSession("hermes-bg-progress");
  });

  it("applies effort and service_tier via session/set_config_option and wires appMcp", async () => {
    const turn = sendHermesTurn({
      sessionId: "hermes-config-mcp",
      cwd: "/repo",
      model: "hermes:openrouter:gpt-5",
      modelSettings: { effort: "high", service_tier: "fast" },
      runtimeMode: "supervised",
      appMcp: {
        name: "monocode_app",
        command: "/usr/bin/node",
        args: ["host.js", "app-mcp", "thread"],
        env: { MONOCODE_APP_TOKEN: "secret" },
      },
      text: "configure",
      attachments: [],
      onEvent: () => undefined,
    });

    await initialize();
    const init = parse().find((m) => m.method === "initialize")!;
    expect(init.params.clientCapabilities).toMatchObject({
      elicitation: { form: {} },
      session: { configOptions: { boolean: {} } },
    });

    await waitFor(
      () => parse().some((m) => m.method === "session/new"),
      "session/new",
    );
    const created = parse().find((m) => m.method === "session/new")!;
    expect(created.params.mcpServers).toEqual([
      {
        name: "monocode_app",
        command: "/usr/bin/node",
        args: ["host.js", "app-mcp", "thread"],
        env: [{ name: "MONOCODE_APP_TOKEN", value: "secret" }],
      },
    ]);
    reply(created.id, {
      sessionId: "hermes-cfg-session",
      models: { currentModelId: "nous:hermes-4" },
      configOptions: [
        {
          id: "reasoning_effort",
          category: "thought_level",
          currentValue: "low",
          options: [{ value: "low" }, { value: "high" }],
        },
        {
          id: "service_tier",
          currentValue: "default",
          options: [{ value: "default" }, { value: "fast" }],
        },
      ],
    });

    await waitFor(
      () => parse().some((m) => m.method === "session/set_model"),
      "session/set_model",
    );
    reply(parse().find((m) => m.method === "session/set_model")!.id, {});

    await waitFor(
      () =>
        parse().filter((m) => m.method === "session/set_config_option")
          .length === 1,
      "first set_config_option",
    );
    const firstCfg = parse().filter(
      (m) => m.method === "session/set_config_option",
    )[0]!;
    expect(firstCfg.params).toEqual({
      sessionId: "hermes-cfg-session",
      configId: "reasoning_effort",
      value: "high",
    });
    reply(firstCfg.id, {});

    await waitFor(
      () =>
        parse().filter((m) => m.method === "session/set_config_option")
          .length === 2,
      "second set_config_option",
    );
    const secondCfg = parse().filter(
      (m) => m.method === "session/set_config_option",
    )[1]!;
    expect(secondCfg.params).toEqual({
      sessionId: "hermes-cfg-session",
      configId: "service_tier",
      value: "fast",
    });
    reply(secondCfg.id, {});

    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});

    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "session/prompt",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn;
    await stopHermesSession("hermes-config-mcp");
  });

  it("handles clarify elicitation/create via question.asked and respondHermesQuestion", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendHermesTurn({
      sessionId: "hermes-clarify",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "clarify",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "session/prompt",
    );
    const promptReq = parse().find((m) => m.method === "session/prompt")!;

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Pick deploy target",
          requestedSchema: {
            type: "object",
            properties: {
              answer: { type: "string", enum: ["staging", "prod"] },
            },
          },
        },
      }),
    );

    await waitFor(
      () => events.some((e) => e.type === "question.asked"),
      "question.asked",
    );
    expect(events.find((e) => e.type === "question.asked")).toMatchObject({
      requestId: 77,
      title: "Pick deploy target",
      questions: [
        {
          id: "answer",
          prompt: "Pick deploy target",
          multiSelect: false,
          allowCustom: true,
          options: [
            { id: "staging", label: "staging" },
            { id: "prod", label: "prod" },
          ],
        },
      ],
    });

    respondHermesQuestion("hermes-clarify", 77, {
      kind: "answered",
      answers: { answer: ["staging"] },
    });
    await waitFor(
      () => parse().some((m) => m.id === 77 && m.result),
      "elicitation reply",
    );
    expect(parse().find((m) => m.id === 77 && m.result)!.result).toEqual({
      action: "accept",
      content: { answer: "staging" },
    });
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: 77,
      decision: "answered",
    });

    reply(promptReq.id, { stopReason: "end_turn" });
    await turn;
    await stopHermesSession("hermes-clarify");
  });

  it("enforces runtimeMode read-only by denying mutating permissions without prompting and allowing reads", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendHermesTurn({
      sessionId: "hermes-readonly",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "read-only",
      text: "inspect only",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    const setMode = parse().find((m) => m.method === "session/set_mode")!;
    expect(setMode.params.modeId).toBe("default");
    reply(setMode.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "session/prompt",
    );
    const promptReq = parse().find((m) => m.method === "session/prompt")!;

    // Read permission is allowed automatically via option.kind.
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 81,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "r-1", title: "read_file: src/a.ts" },
          options: [
            { optionId: "yes-read", kind: "allow_once" },
            { optionId: "no-read", kind: "reject_once" },
          ],
        },
      }),
    );
    // Edit permission is denied synchronously via option.kind without approval.requested!
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 82,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "edit-approval-1", title: "patch: src/a.ts" },
          options: [
            { optionId: "yes-edit", kind: "allow_once" },
            { optionId: "no-edit", kind: "reject_once" },
          ],
        },
      }),
    );

    await waitFor(
      () =>
        parse().some((m) => m.id === 81 && m.result) &&
        parse().some((m) => m.id === 82 && m.result),
      "read-only permission replies",
    );
    expect(parse().find((m) => m.id === 81)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "yes-read" },
    });
    expect(parse().find((m) => m.id === 82)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "no-edit" },
    });
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    // edit-approval-1 card is suppressed from tool.updated events!
    expect(
      events.some(
        (e) => e.type === "tool.updated" && e.callId === "edit-approval-1",
      ),
    ).toBe(false);

    reply(promptReq.id, { stopReason: "end_turn" });
    await turn;
    await stopHermesSession("hermes-readonly");
  });

  it("cancels without stalling on a wedged stdin and answers pending permissions as cancelled", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendHermesTurn({
      sessionId: "hermes-cancel-order",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "run and cancel",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "session/prompt",
    );

    // Open a supervised permission request.
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "exec-1", title: "terminal: rm -rf tmp" },
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject-once", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((e) => e.type === "approval.requested"),
      "approval.requested",
    );

    // Simulate a blocked stdin pipe on session/cancel.
    writeChildHook = (line: string) => {
      const msg = JSON.parse(line);
      if (msg.method === "session/cancel") {
        return new Promise<void>(() => undefined);
      }
    };

    // cancelHermesTurn must NOT block on session/cancel write!
    await cancelHermesTurn("hermes-cancel-order");
    await turn;

    await waitFor(
      () => parse().some((m) => m.id === 99 && m.result),
      "cancelled permission reply",
    );
    expect(parse().find((m) => m.id === 99 && m.result)!.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    await stopHermesSession("hermes-cancel-order");
  });

  it("populates editedFiles previews from tool: preview, suppresses approval cards, and deduplicates show_reasoning replays", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendHermesTurn({
      sessionId: "hermes-update-parity",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      text: "edit file",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await initialize();
    await newSession();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "session/prompt",
    );
    const promptReq = parse().find((m) => m.method === "session/prompt")!;

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-approval-4",
            kind: "edit",
            title: "Approve edit",
          },
        },
      }),
    );
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-patch",
            kind: "edit",
            title: "patch: src/feature.ts",
          },
        },
      }),
    );
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-patch",
            status: "completed",
            content: [
              {
                type: "diff",
                path: "src/feature.ts",
                oldText: "old",
                newText: "new",
              },
            ],
          },
        },
      }),
    );
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Updated feature." },
          },
        },
      }),
    );
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "💭 **Reasoning:**\n```\nCheck file.\n```\n\nUpdated feature.",
            },
          },
        },
      }),
    );

    reply(promptReq.id, { stopReason: "end_turn" });
    await turn;

    expect(
      events.some(
        (e) => e.type === "tool.updated" && e.callId === "edit-approval-4",
      ),
    ).toBe(false);
    expect(
      events
        .filter((e) => e.type === "tool.updated" && e.callId === "call-patch")
        .at(-1),
    ).toMatchObject({
      kind: "edit",
      status: "completed",
      preview: { kind: "write", path: "src/feature.ts", additions: 1, deletions: 1 },
    });
    const text = events
      .filter(
        (e): e is Extract<HarnessEvent, { type: "message.delta" }> =>
          e.type === "message.delta",
      )
      .map((e) => e.text)
      .join("");
    expect(text).toBe("Updated feature.");
    await stopHermesSession("hermes-update-parity");
  });

  it("wires appMcp onto session/load when resuming a bound Hermes session", async () => {
    bindHermesSession("hermes-load-mcp", "persisted-mcp", "/repo");
    const turn = sendHermesTurn({
      sessionId: "hermes-load-mcp",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      appMcp: {
        name: "monocode_app",
        command: "/usr/bin/node",
        args: ["host.js", "app-mcp", "thread"],
        env: { MONOCODE_APP_URL: "http://127.0.0.1:9999" },
      },
      text: "continue",
      attachments: [],
      onEvent: () => undefined,
    });
    await initialize();
    await waitFor(
      () => parse().some((m) => m.method === "session/load"),
      "session/load",
    );
    const load = parse().find((m) => m.method === "session/load")!;
    expect(load.params.mcpServers).toEqual([
      {
        name: "monocode_app",
        command: "/usr/bin/node",
        args: ["host.js", "app-mcp", "thread"],
        env: [{ name: "MONOCODE_APP_URL", value: "http://127.0.0.1:9999" }],
      },
    ]);
    reply(load.id, { models: { currentModelId: "nous:hermes-4" } });
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "session/set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "session/prompt",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn;
    await stopHermesSession("hermes-load-mcp");
  });

  it("auto-allows read-only monocode_app calls and case-insensitive read kinds, denies mutating app calls in read-only, and ignores env key order in appMcpKey", async () => {
    const appMcpA = {
      name: "monocode_app",
      command: process.execPath,
      args: ["cli.js", "app-mcp", "thread"],
      env: { B_KEY: "2", A_KEY: "1" },
    };
    const appMcpB = {
      name: "monocode_app",
      command: process.execPath,
      args: ["cli.js", "app-mcp", "thread"],
      env: { A_KEY: "1", B_KEY: "2" },
    };
    const roEvents: HarnessEvent[] = [];
    const roTurn = sendHermesTurn({
      sessionId: "hermes-app-policy",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "read-only",
      appMcp: appMcpA,
      text: "inspect",
      attachments: [],
      onEvent: (event) => roEvents.push(event),
    });
    await initialize();
    await waitFor(() => parse().some((m) => m.method === "session/new"), "session/new");
    reply(parse().find((m) => m.method === "session/new")!.id, {
      sessionId: "hermes-app-1",
      models: { currentModelId: "nous:hermes-4" },
    });
    await waitFor(() => parse().some((m) => m.method === "session/set_mode"), "set_mode");
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(() => parse().some((m) => m.method === "session/prompt"), "prompt ro");

    // 1) Read-only monocode_app call -> allow_once (never allow_always)
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 501,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "hermes-app-ro",
            kind: "other",
            title: "monocode_app:app",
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
    // 2) Mutating monocode_app call -> reject_once
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 502,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "hermes-app-mut",
            kind: "other",
            title: "monocode_app:app",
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
    // 3) Uppercase READ kind -> allow_once (case-insensitive check)
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 503,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "hermes-upper-read",
            kind: "READ",
            title: "Read file",
          },
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () =>
        parse().some((m) => m.id === 501 && m.result) &&
        parse().some((m) => m.id === 502 && m.result) &&
        parse().some((m) => m.id === 503 && m.result),
      "hermes ro replies",
    );
    expect(parse().find((m) => m.id === 501)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(parse().find((m) => m.id === 502)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    expect(parse().find((m) => m.id === 503)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(roEvents.some((e) => e.type === "approval.requested")).toBe(false);
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await roTurn;

    // 4) Next turn in supervised with reordered appMcp.env keys must reuse live session
    // (no second initialize) and auto-allow read-only monocode_app calls with allow_once.
    sent.length = 0;
    const supEvents: HarnessEvent[] = [];
    const supTurn = sendHermesTurn({
      sessionId: "hermes-app-policy",
      cwd: "/repo",
      model: "hermes:nous:hermes-4",
      runtimeMode: "supervised",
      appMcp: appMcpB,
      text: "check",
      attachments: [],
      onEvent: (event) => supEvents.push(event),
    });
    await waitFor(() => parse().some((m) => m.method === "session/prompt"), "sup prompt");
    expect(parse().some((m) => m.method === "initialize")).toBe(false);
    expect(parse().some((m) => m.method === "session/new")).toBe(false);
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 504,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "hermes-sup-ro",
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
    await waitFor(() => parse().some((m) => m.id === 504 && m.result), "hermes sup ro");
    expect(parse().find((m) => m.id === 504)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(supEvents.some((e) => e.type === "approval.requested")).toBe(false);
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await supTurn;
    await stopHermesSession("hermes-app-policy");
  });
});
