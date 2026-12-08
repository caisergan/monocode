import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  close: vi.fn(),
  request: vi.fn(),
  resolveBinary: vi.fn(),
  spawnChild: vi.fn(),
  killChild: vi.fn(),
  writeChild: vi.fn(),
  frames: [] as Array<(record: Record<string, unknown>) => void>,
}));

vi.mock("../../core/child", () => ({
  killChild: mocks.killChild,
  resolveOmpBinary: vi.fn(),
  resolvePiBinary: mocks.resolveBinary,
  spawnChild: mocks.spawnChild,
  unwatchChild: vi.fn(),
  watchChild: vi.fn(),
  writeChild: mocks.writeChild,
}));

vi.mock("./piClient", () => ({
  PiRpc: class {
    constructor(
      _sessionId: string,
      onFrame: (record: Record<string, unknown>) => void,
    ) {
      mocks.frames.push(onFrame);
    }

    request = mocks.request;
    close = mocks.close;
    cancelRequest = vi.fn();
    pushLine = vi.fn();
  },
}));

import {
  compactPiContext,
  respondPiQuestion,
  sendPiTurn,
  steerPiTurn,
  stopPiSession,
} from "./pi";
import { TurnNotReadyError, type HarnessEvent } from "../../core/types";

describe("Pi live session", () => {
  beforeEach(() => {
    mocks.close.mockReset();
    mocks.request.mockReset();
    mocks.resolveBinary.mockReset();
    mocks.spawnChild.mockReset();
    mocks.killChild.mockReset();
    mocks.writeChild.mockReset();
    mocks.frames.length = 0;
    mocks.resolveBinary.mockResolvedValue({ path: "/fake/pi" });
    mocks.spawnChild.mockResolvedValue(undefined);
    mocks.killChild.mockResolvedValue(undefined);
    mocks.writeChild.mockResolvedValue(undefined);
    mocks.request.mockImplementation(
      async (command: Record<string, unknown>) => {
        if (command.type === "get_state") {
          return {
            data: {
              sessionId: "pi_session",
              model: { contextWindow: 200_000 },
            },
          };
        }
        if (command.type === "compact") {
          return { data: { estimatedTokensAfter: 32_000 } };
        }
        return { data: {} };
      },
    );
  });

  it("publishes the resolved Pi default model for provider usage", async () => {
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") return { data: {
        sessionId: "pi_default",
        model: { provider: "openai-codex", id: "gpt-5.4", contextWindow: 200_000 },
      } };
      return { data: {} };
    });
    const events: HarnessEvent[] = [];
    await compactPiContext({
      sessionId: "pi-default", cwd: "/repo", model: "pi:default",
      runtimeMode: "supervised", onEvent: event => events.push(event),
    });
    expect(events).toContainEqual({
      type: "session.configChanged", model: "pi:openai-codex/gpt-5.4",
    });
    await stopPiSession("pi-default");
  });

  it("does not publish an intermediate default when explicit model selection fails", async () => {
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") return { data: {
        sessionId: "pi_explicit",
        model: { provider: "anthropic", id: "claude-sonnet-5", contextWindow: 200_000 },
      } };
      if (command.type === "set_model") throw new Error("Model unavailable");
      return { data: {} };
    });
    const events: HarnessEvent[] = [];
    await expect(compactPiContext({
      sessionId: "pi-explicit", cwd: "/repo", model: "pi:openai-codex/gpt-5.4",
      runtimeMode: "supervised", onEvent: event => events.push(event),
    })).rejects.toThrow("Model unavailable");
    expect(events.filter(event => event.type === "session.configChanged")).toEqual([]);
    expect(mocks.request).toHaveBeenCalledWith({ type: "set_model", provider: "openai-codex", modelId: "gpt-5.4" });
    await stopPiSession("pi-explicit");
  });

  it("uses the compact RPC command and publishes the post-compact estimate", async () => {
    const events: HarnessEvent[] = [];

    await compactPiContext({
      sessionId: "pi-compact",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      onEvent: (event) => events.push(event),
    });

    expect(mocks.request).toHaveBeenCalledWith(
      { type: "compact" },
      30 * 60_000,
    );
    expect(events).toContainEqual({
      type: "context",
      used: 32_000,
      window: 200_000,
    });
    await stopPiSession("pi-compact");
  });

  it("publishes readable Ponytail status and extension notifications", async () => {
    const events: HarnessEvent[] = [];
    await compactPiContext({
      sessionId: "pi-ansi",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      onEvent: (event) => events.push(event),
    });
    const frame = mocks.frames[0]!;
    frame({
      type: "extension_ui_request",
      id: "ponytail-status",
      method: "setStatus",
      statusKey: "ponytail",
      statusText:
        "\u001b[38;5;241m○\u001b[39m \u001b[38;5;244mponytail:\u001b[39m \u001b[38;5;188m⚡ FULL\u001b[0m",
    });
    frame({
      type: "extension_ui_request",
      id: "plugin-notify",
      method: "notify",
      message: "\u001b[32mPlugin ready\u001b[0m",
    });
    frame({
      type: "extension_ui_request",
      id: "empty-status",
      method: "setStatus",
      statusText: "\u001b[0m",
    });
    expect(events.filter((event) => event.type === "status")).toEqual([
      { type: "status", key: "ponytail", text: "○ ponytail: ⚡ FULL" },
      { type: "status", text: "Plugin ready" },
    ]);
    await stopPiSession("pi-ansi");
  });

  it("publishes animated extension status as one keyed slot", async () => {
    const events: HarnessEvent[] = [];
    await compactPiContext({
      sessionId: "pi-caveman",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      onEvent: (event) => events.push(event),
    });
    const frame = mocks.frames[0]!;
    for (const [id, statusText] of [
      ["frame-1", "⠋ \u001b[2mcaveman level: \u001b[0mULTRA"],
      ["frame-2", "⠙ \u001b[2mcaveman level: \u001b[0mULTRA"],
      ["clear", ""],
    ]) {
      frame({
        type: "extension_ui_request",
        id,
        method: "setStatus",
        statusKey: "caveman",
        statusText,
      });
    }
    expect(events.filter((event) => event.type === "status")).toEqual([
      { type: "status", key: "caveman", text: "⠋ caveman level: ULTRA" },
      { type: "status", key: "caveman", text: "⠙ caveman level: ULTRA" },
      { type: "status", key: "caveman", text: "" },
    ]);
    await stopPiSession("pi-caveman");
  });

  it("counts a steer delivered once Pi reads it, and returns one it never read", async () => {
    let reportsQueue = true;
    const queue: string[] = [];
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state")
        return { data: { sessionId: "pi_steer", model: { contextWindow: 200_000 } } };
      if (command.type === "steer" && reportsQueue) {
        queue.push(String(command.message));
        mocks.frames[0]!({ type: "queue_update", steering: [...queue], followUp: [] });
        return { data: { disposition: "queued" } };
      }
      return { data: {} };
    });
    const turn = sendPiTurn({
      sessionId: "pi-steer",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "Work",
      attachments: [],
      onEvent: () => undefined,
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );
    const steer = (text: string) =>
      steerPiTurn({ sessionId: "pi-steer", cwd: "/repo", model: "pi:default", text });

    let readSettled = false;
    const read = steer("Read this").then(() => (readSettled = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(readSettled).toBe(false);
    // Pi takes it into the turn.
    queue.shift();
    mocks.frames[0]!({ type: "queue_update", steering: [...queue], followUp: [] });
    await read;

    // A Pi that does not report its queue: its answer is trusted.
    reportsQueue = false;
    await steer("Old Pi");
    reportsQueue = true;

    const unread = steer("Too late");
    await new Promise((r) => setTimeout(r, 10));
    mocks.frames[0]!({ type: "agent_settled" });
    await expect(unread).rejects.toBeInstanceOf(TurnNotReadyError);
    await turn;
    // It runs as the next turn, so Pi must not read it from its queue too.
    expect(mocks.request).toHaveBeenCalledWith({ type: "clear_queue" });
    await stopPiSession("pi-steer");
  });

  it("applies modelSettings.thinking on fresh Pi spawns instead of dropping it", async () => {
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") {
        return {
          data: {
            sessionId: "pi_think",
            model: {
              provider: "openai-codex",
              id: "gpt-5.4",
              contextWindow: 200_000,
            },
            thinkingLevel: "medium",
          },
        };
      }
      return { data: {} };
    });
    const turn = sendPiTurn({
      sessionId: "pi-thinking-fresh",
      cwd: "/repo",
      model: "pi:openai-codex/gpt-5.4",
      modelSettings: { thinking: "xhigh" },
      runtimeMode: "supervised",
      text: "Think deeply",
      attachments: [],
      onEvent: () => undefined,
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );
    expect(mocks.spawnChild).toHaveBeenCalledWith(
      "pi-thinking-fresh",
      "/fake/pi",
      ["--mode", "rpc", "--model", "openai-codex/gpt-5.4", "--thinking", "xhigh"],
      "/repo",
      undefined,
      "pi",
    );
    expect(mocks.request).toHaveBeenCalledWith({
      type: "set_thinking_level",
      level: "xhigh",
    });
    mocks.frames[0]!({ type: "agent_settled" });
    await turn;
    await stopPiSession("pi-thinking-fresh");
  });

  it("reads thinkingLevel from get_state and skips redundant set_thinking_level when already matching", async () => {
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") {
        return {
          data: {
            sessionId: "pi_think_synced",
            model: { provider: "openai-codex", id: "gpt-5.4", contextWindow: 200_000 },
            thinkingLevel: "xhigh",
          },
        };
      }
      return { data: {} };
    });
    await compactPiContext({
      sessionId: "pi-thinking-synced",
      cwd: "/repo",
      model: "pi:openai-codex/gpt-5.4",
      modelSettings: { thinking: "xhigh" },
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });
    expect(mocks.request).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "set_thinking_level" }),
    );
    await compactPiContext({
      sessionId: "pi-thinking-synced",
      cwd: "/repo",
      model: "pi:openai-codex/gpt-5.4",
      modelSettings: { thinking: "low" },
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });
    expect(mocks.request).toHaveBeenCalledWith({
      type: "set_thinking_level",
      level: "low",
    });
    await stopPiSession("pi-thinking-synced");
  });

  it("rejects steer with TurnNotReadyError and clears queue when turn ends while rpc.request is in flight", async () => {
    let resolveSteer!: (value: unknown) => void;
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") {
        return { data: { sessionId: "pi_inflight", model: { contextWindow: 200_000 } } };
      }
      if (command.type === "steer") {
        return new Promise((resolve) => {
          resolveSteer = resolve;
        });
      }
      return { data: {} };
    });
    const turn = sendPiTurn({
      sessionId: "pi-steer-inflight",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "Work",
      attachments: [],
      onEvent: () => undefined,
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );

    const steer = steerPiTurn({
      sessionId: "pi-steer-inflight",
      cwd: "/repo",
      model: "pi:default",
      text: "Just missed it",
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith({
        type: "steer",
        message: "Just missed it",
      }),
    );

    // Turn finishes while the steer RPC is still in flight.
    mocks.frames[0]!({ type: "agent_settled" });
    await turn;

    // Now the late RPC ack arrives — steer MUST reject and clear_queue.
    resolveSteer({ data: { disposition: "queued" } });
    await expect(steer).rejects.toBeInstanceOf(TurnNotReadyError);
    expect(mocks.request).toHaveBeenCalledWith({ type: "clear_queue" });
    await stopPiSession("pi-steer-inflight");
  });

  it("rejects steer upfront with TurnNotReadyError while the turn is settling", async () => {
    let resolveStats!: (value: unknown) => void;
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") {
        return { data: { sessionId: "pi_settling", model: { contextWindow: 200_000 } } };
      }
      if (command.type === "get_session_stats") {
        return new Promise((resolve) => {
          resolveStats = resolve;
        });
      }
      return { data: {} };
    });
    const turn = sendPiTurn({
      sessionId: "pi-steer-settling",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "Work",
      attachments: [],
      onEvent: () => undefined,
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );

    // Enter live.settling (get_session_stats is pending).
    mocks.frames[0]!({ type: "agent_settled" });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        { type: "get_session_stats" },
        4_000,
      ),
    );

    await expect(
      steerPiTurn({
        sessionId: "pi-steer-settling",
        cwd: "/repo",
        model: "pi:default",
        text: "During settle",
      }),
    ).rejects.toBeInstanceOf(TurnNotReadyError);
    expect(mocks.request).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "steer" }),
    );

    resolveStats({ data: {} });
    await turn;
    await stopPiSession("pi-steer-settling");
  });

  it("handles async queue_update arriving immediately after the steer RPC reply", async () => {
    const queue: string[] = [];
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") {
        return { data: { sessionId: "pi_async_q", model: { contextWindow: 200_000 } } };
      }
      if (command.type === "steer") {
        // Reply FIRST, emit queue_update asynchronously on a later tick.
        const msg = String(command.message);
        queue.push(msg);
        setTimeout(() => {
          mocks.frames[0]?.({
            type: "queue_update",
            steering: [...queue],
            followUp: [],
          });
        }, 10);
        return { data: { disposition: "queued" } };
      }
      return { data: {} };
    });

    const turn = sendPiTurn({
      sessionId: "pi-steer-async-queue",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "Work",
      attachments: [],
      onEvent: () => undefined,
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );

    let readSettled = false;
    const read = steerPiTurn({
      sessionId: "pi-steer-async-queue",
      cwd: "/repo",
      model: "pi:default",
      text: "Async queued",
    }).then(() => {
      readSettled = true;
    });

    // After queue_update arrives at 10ms, steer MUST still wait until Pi reads it.
    await new Promise((r) => setTimeout(r, 30));
    expect(readSettled).toBe(false);

    // Pi dequeues and reads it -> resolves!
    queue.shift();
    mocks.frames[0]!({ type: "queue_update", steering: [...queue], followUp: [] });
    await read;
    expect(readSettled).toBe(true);

    // Second steer with async queue_update that is never read before agent_settled.
    const unread = steerPiTurn({
      sessionId: "pi-steer-async-queue",
      cwd: "/repo",
      model: "pi:default",
      text: "Async unread",
    });
    await new Promise((r) => setTimeout(r, 25));
    mocks.frames[0]!({ type: "agent_settled" });
    await expect(unread).rejects.toBeInstanceOf(TurnNotReadyError);
    await turn;
    expect(mocks.request).toHaveBeenCalledWith({ type: "clear_queue" });
    await stopPiSession("pi-steer-async-queue");
  });

  it("routes Pi extension select/input/editor requests to question.asked and respondPiQuestion", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendPiTurn({
      sessionId: "pi-questions",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "Ask me",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );
    const frame = mocks.frames[0]!;

    // 1. select question (with ANSI option text preserved on reply)
    frame({
      type: "extension_ui_request",
      id: "pi-select-1",
      method: "select",
      title: "Pick target",
      options: ["dev", "\u001b[32mprod\u001b[0m"],
    });
    const selectAsked = events.find(
      (event): event is Extract<HarnessEvent, { type: "question.asked" }> =>
        event.type === "question.asked",
    );
    expect(selectAsked).toBeDefined();
    expect(selectAsked?.questions[0]?.options.map((o) => o.label)).toEqual([
      "dev",
      "prod",
    ]);
    respondPiQuestion("pi-questions", selectAsked!.requestId, {
      kind: "answered",
      answers: { "pi-select-1": ["1"] },
    });
    await vi.waitFor(() =>
      expect(mocks.writeChild).toHaveBeenCalledWith(
        "pi-questions",
        JSON.stringify({
          type: "extension_ui_response",
          id: "pi-select-1",
          value: "\u001b[32mprod\u001b[0m",
        }),
      ),
    );

    // 2. input question + cancel request from Pi
    frame({
      type: "extension_ui_request",
      id: "pi-input-2",
      method: "input",
      title: "Enter note",
    });
    const inputAsked = events
      .filter(
        (event): event is Extract<HarnessEvent, { type: "question.asked" }> =>
          event.type === "question.asked",
      )
      .at(-1);
    expect(inputAsked?.title).toBe("Enter note");
    frame({
      type: "extension_ui_request",
      id: "pi-input-2",
      method: "cancel",
    });
    await vi.waitFor(() =>
      expect(mocks.writeChild).toHaveBeenCalledWith(
        "pi-questions",
        JSON.stringify({
          type: "extension_ui_response",
          id: "pi-input-2",
          cancelled: true,
        }),
      ),
    );
    expect(events).toContainEqual({
      type: "question.resolved",
      requestId: inputAsked!.requestId,
      decision: "skipped",
    });

    mocks.frames[0]!({ type: "agent_settled" });
    await turn;
    await stopPiSession("pi-questions");
  });

  it("spawns Pi with read-only tools for runtimeMode read-only and respawns when mode changes", async () => {
    await compactPiContext({
      sessionId: "pi-readonly",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "read-only",
      onEvent: () => undefined,
    });
    expect(mocks.spawnChild).toHaveBeenLastCalledWith(
      "pi-readonly",
      "/fake/pi",
      ["--mode", "rpc", "--tools", "read,grep,find,ls"],
      "/repo",
      undefined,
      "pi",
    );

    // Switching back to supervised respawns without --tools restriction (while resuming session).
    const turn = sendPiTurn({
      sessionId: "pi-readonly",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "Edit now",
      attachments: [],
      onEvent: () => undefined,
    });
    await vi.waitFor(() =>
      expect(mocks.spawnChild).toHaveBeenCalledTimes(2),
    );
    expect(mocks.spawnChild).toHaveBeenLastCalledWith(
      "pi-readonly",
      "/fake/pi",
      ["--mode", "rpc", "--session", "pi_session"],
      "/repo",
      undefined,
      "pi",
    );
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );
    mocks.frames.at(-1)!({ type: "agent_settled" });
    await turn;
    await stopPiSession("pi-readonly");
  });

  it("keeps a Pi turn open across agent_end and post-run compaction until agent_settled", async () => {
    const events: HarnessEvent[] = [];
    let finished = false;
    const turn = sendPiTurn({
      sessionId: "pi-post-end-compact",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "Keep working",
      attachments: [],
      onEvent: (event) => events.push(event),
    }).then(() => {
      finished = true;
    });
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        expect.objectContaining({ type: "prompt" }),
        15_000,
      ),
    );
    const frame = mocks.frames[0]!;

    frame({ type: "agent_end", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished).toBe(false);
    expect(mocks.request).not.toHaveBeenCalledWith(
      { type: "get_session_stats" },
      4_000,
    );

    frame({ type: "compaction_start", reason: "threshold" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished).toBe(false);
    expect(events).toContainEqual({
      type: "status",
      text: "Compacting context…",
    });

    frame({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished).toBe(false);

    frame({ type: "agent_settled", aborted: false });
    await turn;
    expect(finished).toBe(true);
    expect(mocks.request).toHaveBeenCalledWith(
      { type: "get_session_stats" },
      4_000,
    );
    await stopPiSession("pi-post-end-compact");
  });

  it("finishes a Pi turn immediately when prompt returns disposition handled", async () => {
    mocks.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "get_state") {
        return {
          data: {
            sessionId: "pi_handled",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "prompt") {
        return { data: { disposition: "handled" } };
      }
      return { data: {} };
    });

    const events: HarnessEvent[] = [];
    await sendPiTurn({
      sessionId: "pi-handled",
      cwd: "/repo",
      model: "pi:default",
      runtimeMode: "supervised",
      text: "/custom-command",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    expect(events).toContainEqual({ type: "message.completed" });
    await stopPiSession("pi-handled");
  });
});
