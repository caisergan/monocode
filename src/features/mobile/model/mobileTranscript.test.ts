import { describe, expect, it } from "vitest";
import { newSession, type Block } from "../../sessions/model/session";
import { mobileTranscript } from "./mobileTranscript";

const at = Date.UTC(2026, 9, 13, 9);

function session(blocks: Block[]) {
  return { ...newSession("claude", "/repo"), blocks };
}

const prompt = (id: string, text: string, extra: Partial<Block> = {}) =>
  ({
    id,
    role: "user",
    text,
    startedAt: at,
    durationMs: 64_000,
    ...extra,
  }) as Block;
const tool = (id: string, title: string) =>
  ({
    id,
    role: "tool",
    text: title,
    tool: { kind: "read", title, status: "completed" },
  }) as Block;
const reply = (id: string, text: string, extra: Partial<Block> = {}) =>
  ({ id, role: "assistant", text, ...extra }) as Block;

describe("mobile transcript", () => {
  it("folds a settled session turn's work behind its status line", () => {
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Fix the bug"),
        reply("p", "Looking into it."),
        tool("t", "Read src/app.ts"),
        reply("a", "Fixed it."),
      ]),
      { busy: false },
    );
    expect(turn.items.map((item) => item.type)).toEqual([
      "user",
      "header",
      "text",
    ]);
    const header = turn.items[1];
    expect(header).toMatchObject({ live: false, durationMs: 64_000 });
    // Opened, the fold reads as on desktop: the note, then the work after it.
    expect(header.type === "header" && header.entries).toEqual([
      { type: "prose", id: "p", text: "Looking into it." },
      expect.objectContaining({
        type: "phase",
        kind: "research",
        title: "Read src/app.ts",
      }),
    ]);
    expect(turn.items[2]).toMatchObject({ text: "Fixed it." });
    expect(turn).toMatchObject({
      footer: true,
      completedAt: at + 64_000,
      copyText: "Looking into it.\n\nFixed it.",
    });
    expect(turn.stampAt).toBeUndefined();
  });

  it("keeps a running turn live, with its work open", () => {
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Fix the bug", { durationMs: undefined }),
        tool("t", "Read src/app.ts"),
      ]),
      { busy: true },
    );
    expect(turn.items[1]).toMatchObject({
      type: "header",
      live: true,
      startedAt: at,
    });
    expect(turn.items.some((item) => item.type === "work")).toBe(true);
    expect(turn.footer).toBeUndefined();
  });

  it("signs a Mono's turn, hides its work and stamps the day", () => {
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Check the build"),
        tool("t", "Read src/app.ts"),
        reply("a", "All green."),
      ]),
      { busy: false, mono: { name: "Pip" } },
    );
    expect(turn.stampAt).toBe(at);
    expect(turn.items.map((item) => item.type)).toEqual([
      "user",
      "header",
      "text",
    ]);
    expect(turn.items[1]).toMatchObject({ label: "Pip", entries: [] });
  });

  it("pins a Mono's reaction to the message it answers", () => {
    const [turn] = mobileTranscript(
      session([prompt("u", "thanks!"), reply("a", "<reaction>👍</reaction>")]),
      { busy: false, mono: { name: "Pip" } },
    );
    expect(turn.items).toEqual([
      expect.objectContaining({ type: "user", reaction: "👍" }),
    ]);
    expect(turn.footer).toBeUndefined();
  });

  it("puts a session the Mono started on a card after the reply that follows it", () => {
    const launch = {
      sessionId: "app-1",
      cwd: "/repo",
      title: "Fix the build",
      harness: "codex" as const,
      model: "gpt-5",
    };
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Fix the build", { monoSpawnedSessions: [launch] }),
        reply("a", "Started a session on it."),
        reply("b", "It's done."),
      ]),
      {
        busy: false,
        mono: { name: "Pip" },
        launch: (entry) => ({
          id: entry.sessionId,
          projectId: "repo",
          project: "repo",
          title: entry.title,
          harness: entry.harness,
          state: "working",
        }),
      },
    );
    expect(turn.items.map((item) => item.type)).toEqual([
      "user",
      "header",
      "text",
      "sessions",
      "text",
    ]);
    expect(turn.items[3]).toEqual({
      type: "sessions",
      id: "a:launches",
      sessions: [
        {
          id: "app-1",
          projectId: "repo",
          project: "repo",
          title: "Fix the build",
          harness: "codex",
          state: "working",
        },
      ],
    });
  });

  it("projects internal orchestration wake-up blocks as orchestration-update notices", () => {
    const body =
      "[Orchestration update] api finished · docs needs input\n- api finished its turn, 12s.\n  Final message:\n  STATUS: DONE";
    const turns = mobileTranscript(
      session([
        prompt("u1", "Build the feature"),
        reply("a1", "Started api and docs."),
        {
          ...prompt("w1", body, { internal: true }),
          origin: "orchestration",
        } as Block,
        reply("a2", "Reviewing api now."),
        // Also match legacy internal wake-up blocks identified only by tag prefix.
        prompt("w2", "[Orchestration update] docs finished\n- docs finished its turn.", {
          internal: true,
        }),
        reply("a3", "All done."),
        // Unrelated internal blocks stay hidden.
        prompt("hidden-internal", "Hidden system steering", { internal: true }),
      ]),
      { busy: false },
    );
    expect(turns).toHaveLength(3);
    expect(turns[1].items[0]).toEqual({
      type: "notice",
      id: "w1",
      kind: "orchestration-update",
      text: "api finished · docs needs input",
      detail: body,
    });
    expect(turns[1].items.some((item) => item.type === "user")).toBe(false);
    expect(turns[2].items[0]).toEqual({
      type: "notice",
      id: "w2",
      kind: "orchestration-update",
      text: "docs finished",
      detail: "[Orchestration update] docs finished\n- docs finished its turn.",
    });
    expect(JSON.stringify(turns)).not.toContain("Hidden system steering");
  });

  it("uses device-neutral waiting-for-approval notice copy", () => {
    const approvalBlock: Block = {
      id: "app-1",
      role: "approval",
      text: "Run npm test",
      tool: { kind: "shell", title: "Run npm test", status: "pending" },
      approval: { requestId: 1 },
    };
    const [normalTurn] = mobileTranscript(
      session([prompt("u", "Run tests"), approvalBlock]),
      { busy: true },
    );
    const header = normalTurn.items.find((item) => item.type === "header");
    expect(header).toMatchObject({
      type: "header",
      waiting: "Waiting for approval",
    });
    expect(JSON.stringify(normalTurn)).not.toContain("on desktop");

    const [monoTurn] = mobileTranscript(
      session([prompt("u", "Run tests"), approvalBlock]),
      { busy: true, mono: { name: "Pip" } },
    );
    const monoNotice = monoTurn.items.find((item) => item.type === "notice");
    expect(monoNotice).toMatchObject({
      type: "notice",
      text: expect.stringMatching(/^Waiting for approval: /),
    });
    expect(monoNotice?.type === "notice" && monoNotice.text).not.toContain("on desktop");
  });

  it("forwards measured outputRate on settled session turns and omits it for Monos", () => {
    const [sessionTurn] = mobileTranscript(
      session([
        prompt("u", "Explain", {
          outputRate: 73.2,
          turnMetrics: {
            inputTokens: 500,
            outputTokens: 120,
            reasoningTokens: 40,
          },
        }),
        reply("a", "Here it is."),
      ]),
      { busy: false },
    );
    expect(sessionTurn.outputRate).toBe(73.2);
    expect(sessionTurn.metrics).toEqual({
      inputTokens: 500,
      outputTokens: 120,
      reasoningTokens: 40,
    });

    const [monoTurn] = mobileTranscript(
      session([
        prompt("u", "Explain", { outputRate: 73.2 }),
        reply("a", "Here it is."),
      ]),
      { busy: false, mono: { name: "Pip" } },
    );
    expect(monoTurn.outputRate).toBeUndefined();
    expect(monoTurn.metrics).toBeUndefined();
  });
});
