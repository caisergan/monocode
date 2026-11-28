import { beforeEach, describe, expect, it, vi } from "vitest";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";

const mock = vi.hoisted(() => {
  const listeners = new Map<string, (line: string) => void>();
  const exits = new Map<string, (code: number | null) => void>();
  return {
    listeners,
    exits,
    sent: [] as {
      thread: string;
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
    }[],
    spawn: vi.fn(async () => undefined),
    kill: vi.fn(async (id: string) => {
      listeners.delete(id);
      exits.delete(id);
    }),
    exec: vi.fn(async () => ""),
    promptMode: "title" as "title" | "tool" | "permission",
  };
});

vi.mock("../../core/child", () => ({
  resolveAntigravityBinary: async () => ({ path: "/fake/agy", args: ["acp"] }),
  spawnChild: mock.spawn,
  killChild: mock.kill,
  execChild: mock.exec,
  unwatchChild: (id: string) => {
    mock.listeners.delete(id);
    mock.exits.delete(id);
  },
  watchChild: (
    id: string,
    line: (line: string) => void,
    exit?: (code: number | null) => void,
  ) => {
    mock.listeners.set(id, line);
    if (exit) mock.exits.set(id, exit);
  },
  writeChild: async (thread: string, line: string) => {
    const message = JSON.parse(line);
    mock.sent.push({ thread, ...message });
    if (!message.method || message.id == null) return;
    queueMicrotask(() => {
      const deliver = (payload: unknown) =>
        mock.listeners.get(thread)?.(JSON.stringify(payload));
      switch (message.method) {
        case "initialize":
          deliver({ jsonrpc: "2.0", id: message.id, result: {} });
          break;
        case "session/new":
          deliver({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              sessionId: SESSION_ID,
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "gemini-4-neon",
                  options: [
                    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                    { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
                  ],
                },
                {
                  id: "thought_level",
                  category: "thought_level",
                  currentValue: "xhigh",
                  options: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                    { value: "xhigh", name: "Extra" },
                  ],
                },
              ],
            },
          });
          break;
        case "session/set_config_option":
          deliver({
            jsonrpc: "2.0",
            id: message.id,
            result:
              message.params?.configId === "model"
                ? {
                    configOptions: [
                      {
                        id: "model",
                        category: "model",
                        currentValue: message.params.value,
                        options: [
                          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                          { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
                        ],
                      },
                      {
                        id: "thought_level",
                        category: "thought_level",
                        currentValue: "high",
                        options: [
                          { value: "low", name: "Low" },
                          { value: "medium", name: "Medium" },
                          { value: "high", name: "High" },
                        ],
                      },
                    ],
                  }
                : {},
          });
          break;
        case "session/set_mode":
          deliver({ jsonrpc: "2.0", id: message.id, result: {} });
          break;
        case "session/prompt":
          if (mock.promptMode === "tool") {
            deliver({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: SESSION_ID,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "t1",
                  title: "Read file",
                  kind: "read",
                },
              },
            });
            return;
          }
          if (mock.promptMode === "permission") {
            deliver({
              jsonrpc: "2.0",
              id: 77,
              method: "session/request_permission",
              params: {
                toolCall: { toolCallId: "t1", title: "Read file", kind: "read" },
                options: [
                  { optionId: "yes", kind: "allow_once" },
                  { optionId: "no", kind: "reject_once" },
                ],
              },
            });
          }
          deliver({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: SESSION_ID,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: '{"title":"Fix PR #42 session naming","workItem":{"kind":"pr","number":42}}',
                },
              },
            },
          });
          deliver({
            jsonrpc: "2.0",
            id: message.id,
            result: { stopReason: "end_turn" },
          });
          break;
      }
    });
  },
}));

const { generateAntigravitySessionTitle } = await import("./antigravityTitle");

describe("antigravity session title generation", () => {
  beforeEach(() => {
    mock.listeners.clear();
    mock.exits.clear();
    mock.sent.length = 0;
    mock.spawn.mockClear();
    mock.kill.mockClear();
    mock.exec.mockClear();
    mock.promptMode = "title";
  });

  it("generates an English title with fast Gemini model, low effort, plan mode, and cleans up", async () => {
    const generated = await generateAntigravitySessionTitle({
      sessionId: "session-1",
      cwd: "/repo",
      message: "PR #42 içindeki session naming hatasını düzelt",
    });

    expect(generated).toEqual({
      title: "Fix PR #42 session naming",
      workItem: { kind: "pr", number: 42 },
    });

    const configCalls = mock.sent.filter(
      (m) => m.method === "session/set_config_option",
    );
    expect(configCalls.map((m) => [m.params?.configId, m.params?.value])).toEqual([
      ["model", "gemini-3.8-flash"],
      ["thought_level", "low"],
    ]);
    const modeCall = mock.sent.find((m) => m.method === "session/set_mode");
    expect(modeCall?.params?.modeId).toBe("plan");
    const promptCall = mock.sent.find((m) => m.method === "session/prompt");
    const promptText = (
      promptCall?.params?.prompt as Array<{ text: string }>
    )[0]?.text;
    expect(promptText).toContain("in English");

    expect(mock.kill).toHaveBeenCalledTimes(1);
    expect(mock.exec).toHaveBeenCalledWith(
      "/fake/agy",
      ["conversations", "clean", "--yes", SESSION_ID],
      "/repo",
      "antigravity",
    );
  });

  it("denies permission requests even for read tools and fails closed on tool calls", async () => {
    mock.promptMode = "permission";
    const titled = await generateAntigravitySessionTitle({
      sessionId: "session-2",
      cwd: "/repo",
      message: "Fix PR #42",
    });
    expect(titled?.title).toBe("Fix PR #42 session naming");
    const permissionReply = mock.sent.find((m) => m.id === 77 && m.result);
    expect(permissionReply?.result).toEqual({
      outcome: { outcome: "selected", optionId: "no" },
    });

    mock.promptMode = "tool";
    const rejected = await generateAntigravitySessionTitle({
      sessionId: "session-3",
      cwd: "/repo",
      message: "Fix PR #42",
    });
    expect(rejected).toBeNull();
    expect(mock.exec).toHaveBeenLastCalledWith(
      "/fake/agy",
      ["conversations", "clean", "--yes", SESSION_ID],
      "/repo",
      "antigravity",
    );
  });
});
