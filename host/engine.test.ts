import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TurnNotReadyError,
  type AppMcpServerSpec,
  type SendTurnInput,
} from "../src/integrations/harness/core/types";
import type { HostProvider } from "./providers";
import {
  HostEngine,
  TURN_FINISHED_ERROR,
  flushDelay,
  parseCommand,
  type HostEngineOptions,
} from "./engine";
import { HostStore } from "./store";
import { formatSessionTitle } from "../src/features/sessions/model/session";
import { readAttachmentChunk, writeAttachmentChunk } from "./attachments";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(
  harness: "codex" | "claude" = "codex",
  engineOptions?: HostEngineOptions,
) {
  const directory = mkdtempSync(join(tmpdir(), "monocode-engine-test-"));
  const store = new HostStore(join(directory, "host.db"));
  const project = store.addProject(directory, "Test");
  const turns: Array<{
    input: SendTurnInput;
    finish: () => void;
    fail: (error: Error) => void;
  }> = [];
  const provider: HostProvider = {
    send: vi.fn(
      (input) =>
        new Promise<void>((resolve, reject) => {
          turns.push({ input, finish: resolve, fail: reject });
        }),
    ),
    cancel: vi.fn(async (sessionId: string) => {
      [...turns].reverse().find((t) => t.input.sessionId === sessionId)?.finish();
    }),
    stop: vi.fn(async (sessionId: string) => {
      [...turns].reverse().find((t) => t.input.sessionId === sessionId)?.finish();
    }),
    bind: vi.fn(),
    approve: vi.fn(),
    answer: vi.fn(),
  };
  const engine = new HostEngine(
    store,
    { codex: provider, claude: provider },
    engineOptions,
  );
  const created = engine.command({
    type: "create",
    commandId: "create",
    projectId: project.id,
    harness,
    model: `${harness}:test`,
    runtimeMode: "supervised",
  });
  cleanups.push(async () => {
    await engine.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    store,
    provider,
    project,
    engine,
    turns,
    id: created.sessionId,
  };
}

describe("headless session ownership", () => {
  it.each(["send", "compact"] as const)("clears the old draft when a normal %s starts", async (type) => {
    const { engine, store, turns, provider, id } = setup();
    provider.compact = (input) => provider.send({ ...input, text: "/compact" });
    engine.command({ type: "draft", commandId: "draft", sessionId: id, text: "Later" });
    engine.command({ type, commandId: "next", sessionId: id, text: "New work" });
    expect(store.session(id).session.blocks.some((block) => block.draft)).toBe(false);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].finish();
  });

  it("contains a persistence failure while requesting approval", async () => {
    const { engine, store, turns, provider, id } = setup();
    engine.command({ type: "send", commandId: "approval-failure", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(store, "save").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      expect(() => turns[0].input.onEvent({ type: "approval.requested", requestId: 1, title: "Run?" })).not.toThrow();
      await vi.waitFor(() => expect(provider.stop).toHaveBeenCalled());
      await vi.waitFor(() => expect(store.session(id).status).toBe("interrupted"));
    } finally { log.mockRestore(); }
  });

  it("stores a remote draft with an uploaded file, then sends it in plan mode", async () => {
    const { engine, store, turns, id } = setup();
    const fileId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    expect(
      writeAttachmentChunk(store, {
        id: fileId,
        offset: 0,
        size: 5,
        data: Buffer.from("hello").toString("base64"),
      }),
    ).toEqual({ offset: 5 });
    const attachment = {
      id: fileId,
      name: "notes.txt",
      mimeType: "text/plain",
      kind: "file" as const,
      size: 5,
    };
    engine.command({
      type: "draft",
      commandId: "draft-1",
      sessionId: id,
      text: "Plan this",
      attachments: [attachment],
    });
    expect(store.session(id).session.blocks[0]).toMatchObject({
      draft: true,
      attachments: [{ name: "notes.txt" }],
    });
    expect(store.summaries(store.session(id).projectId)[0].draft).toBe(true);
    engine.command({
      type: "send",
      commandId: "send-draft",
      sessionId: id,
      text: "Plan this",
      intent: "plan",
      draftBlockId: "draft-1",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input).toMatchObject({
      intent: "plan",
      attachments: [{ name: "notes.txt", size: 5 }],
    });
    expect(turns[0].input.attachments?.[0].path).toContain(fileId);
    expect(store.summaries(store.session(id).projectId)[0].draft).toBe(false);
    turns[0].finish();
  });

  it("passes an uploaded image to the host provider on an attachment-only turn", async () => {
    const { engine, store, turns, id } = setup("claude");
    const fileId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const image = Buffer.from("image-bytes");
    writeAttachmentChunk(store, {
      id: fileId,
      offset: 0,
      size: image.length,
      data: image.toString("base64"),
    });
    engine.command({
      type: "send",
      commandId: "image-turn",
      sessionId: id,
      text: "",
      attachments: [
        {
          id: fileId,
          name: "shot.png",
          mimeType: "image/png",
          kind: "image",
          size: image.length,
        },
      ],
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input.attachments?.[0]).toMatchObject({
      name: "shot.png",
      data: image.toString("base64"),
    });
    expect(readAttachmentChunk(store, { sessionId: id, id: fileId, offset: 0 })).toEqual({
      offset: image.length, size: image.length, data: image.toString("base64"),
    });
    const other = engine.command({ type: "create", commandId: "other-session", projectId: store.session(id).projectId,
      harness: "claude", model: "claude:test", runtimeMode: "supervised" });
    expect(() => readAttachmentChunk(store, { sessionId: other.sessionId, id: fileId, offset: 0 })).toThrow();
    turns[0].finish();
  });

  it("removes a remote draft without starting the provider", () => {
    const { engine, store, provider, id } = setup();
    engine.command({
      type: "draft",
      commandId: "draft-2",
      sessionId: id,
      text: "Later",
    });
    engine.command({
      type: "removeDraft",
      commandId: "remove-2",
      sessionId: id,
      draftBlockId: "draft-2",
    });
    expect(store.session(id).session.blocks).toEqual([]);
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("marks a reviewed host plan as built after its build turn", async () => {
    const { engine, store, turns, id } = setup();
    engine.command({
      type: "send",
      commandId: "plan-turn",
      sessionId: id,
      text: "Plan this",
      intent: "plan",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({ type: "plan", text: "# Steps\n\n1. Change code" });
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    const plan = store
      .session(id)
      .session.blocks.find((block) => block.role === "plan")!;
    engine.command({
      type: "send",
      commandId: "build-turn",
      sessionId: id,
      text: `Build the approved plan:\n\n${plan.text}`,
      intent: "build",
      planBlockId: plan.id,
    });
    expect(
      store.session(id).session.blocks.find((block) => block.id === plan.id)
        ?.plan?.status,
    ).toBe("building");
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    turns[1].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(
      store.session(id).session.blocks.find((block) => block.id === plan.id)
        ?.plan?.status,
    ).toBe("built");
  });

  it("keeps a manually renamed title when first-turn generation finishes later", async () => {
    const { engine, store, provider, turns, id } = setup();
    let finishTitle: (title: {
      title: string;
      workItem: null;
    }) => void = () => {};
    provider.generateTitle = vi.fn(
      () =>
        new Promise((resolve) => {
          finishTitle = resolve;
        }),
    );
    engine.command({
      type: "send",
      commandId: "name-first-turn",
      sessionId: id,
      text: "Fix remote project titles",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    engine.updateSession(id, { title: "codex · My own title" });
    finishTitle({ title: "Generated title", workItem: null });
    await vi.waitFor(() =>
      expect(provider.generateTitle).toHaveBeenCalledTimes(1),
    );
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(store.session(id).session.title).toBe("codex · My own title");
  });

  it("continues a chat from its recap, keeping the card and the source's title", async () => {
    const { engine, store, provider, turns, id } = setup("claude");
    provider.generateTitle = vi.fn(async () => null);
    engine.command({
      type: "send",
      commandId: "continue-turn",
      sessionId: id,
      text: "",
      handoff: {
        from: "claude",
        brief: "## First request\nAdd remote handoffs",
        source: "Remote handoffs",
        sourceId: "source-session",
        files: 2,
      },
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input.text).toContain("Continue from where you left off.");
    expect(turns[0].input.text).toContain(
      "<handoff>\n## First request\nAdd remote handoffs\n</handoff>",
    );
    const { session } = store.session(id);
    expect(session.title).toBe(formatSessionTitle("claude", "Remote handoffs"));
    expect(session.blocks.at(-1)).toMatchObject({
      role: "user",
      text: "",
      secondOpinion: {
        kind: "handoff",
        from: "claude",
        to: "claude",
        source: "Remote handoffs",
        sourceId: "source-session",
        files: 2,
      },
    });
    expect(provider.generateTitle).not.toHaveBeenCalled();
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
  });

  it("puts the user's own words ahead of the recap", async () => {
    const { engine, store, turns, id } = setup();
    engine.command({
      type: "send",
      commandId: "continue-with-text",
      sessionId: id,
      text: "Now add tests",
      handoff: { from: "codex", brief: "Recap", source: "New session" },
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input.text).toMatch(/^You are continuing[^]*\n\nNow add tests\n/);
    expect(store.session(id).session.title).toBe(
      formatSessionTitle("codex", "Handoff"),
    );
    expect(store.session(id).session.blocks.at(-1)?.text).toBe("Now add tests");
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
  });

  it("uses one creation timestamp and advances only updatedAt on later commands", () => {
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
    try {
      const { engine, store, project, id } = setup();
      const initial = store.session(id);
      const timestamps = {
        createdAt: initial.createdAt,
        updatedAt: initial.createdAt,
        revision: 1,
      };
      expect(initial).toMatchObject(timestamps);
      expect(store.sessions(project.id)[0]).toMatchObject(timestamps);
      expect(store.summaries(project.id)[0]).toMatchObject(timestamps);

      now = initial.updatedAt + 1_000;
      engine.command({
        type: "configure",
        commandId: "configure-timestamps",
        sessionId: id,
        model: "codex:updated",
        modelSettings: {},
        runtimeMode: "supervised",
      });
      const updatedTimestamps = {
        createdAt: initial.createdAt,
        updatedAt: initial.updatedAt + 1_000,
        revision: 2,
      };
      expect(store.session(id)).toMatchObject(updatedTimestamps);
      expect(store.sessions(project.id)[0]).toMatchObject(updatedTimestamps);
      expect(store.summaries(project.id)[0]).toMatchObject(updatedTimestamps);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps remote card changes in host history and removes deleted sessions", () => {
    const { store, project, id } = setup();
    const initial = store.summaries(project.id)[0];
    expect(initial.model).toBe("codex:test");
    expect(initial.createdAt).toBe(initial.updatedAt);

    store.save(
      {
        ...store.session(id),
        revision: initial.revision + 1,
        updatedAt: initial.updatedAt + 1_000,
      },
      { type: "session.test" },
    );
    expect(store.summaries(project.id)[0]).toMatchObject({
      createdAt: initial.createdAt,
      updatedAt: initial.updatedAt + 1_000,
    });

    const updated = store.updateSession(id, {
      title: "Codex · Renamed",
      pinned: true,
      archived: true,
      linkedWorkItem: {
        kind: "issue",
        repo: "example/repo",
        number: 42,
        url: "https://github.com/example/repo/issues/42",
      },
    });
    expect(updated).toMatchObject({
      title: "Codex · Renamed",
      pinned: true,
      archived: true,
      model: "codex:test",
      linkedWorkItem: { number: 42 },
    });
    expect(store.summaries(project.id)[0]).toMatchObject({
      title: updated.title,
      pinned: true,
      archived: true,
      revision: updated.revision,
    });
    expect(store.sync(id, initial.revision)).toMatchObject({ kind: "delta" });
    const pr = (number: number) => ({
      kind: "pr" as const,
      repo: "example/repo",
      number,
      url: `https://github.com/example/repo/pull/${number}`,
    });
    store.updateSession(id, { linkedWorkItems: [pr(43), pr(41)] });
    expect(store.summaries(project.id)[0]).toMatchObject({
      linkedWorkItem: pr(43),
      linkedWorkItems: [pr(43), pr(41)],
    });
    // A client that only knows one link replaces the list.
    store.updateSession(id, { linkedWorkItem: pr(41) });
    expect(store.summaries(project.id)[0]).toMatchObject({
      linkedWorkItem: pr(41),
    });
    expect(store.summaries(project.id)[0].linkedWorkItems).toBeUndefined();
    store.updateSession(id, { linkedWorkItem: null });
    expect(store.summaries(project.id)[0].linkedWorkItem).toBeUndefined();

    store.deleteSession(id);
    expect(store.summaries(project.id)).toEqual([]);
    expect(() => store.session(id)).toThrow("Session not found");
  });

  it("includes the harness ID in remote summaries, including older cached rows", () => {
    const { store, project, id } = setup();
    const current = store.session(id);
    store.save(
      {
        ...current,
        revision: current.revision + 1,
        session: { ...current.session, providerSessionId: "harness-session" },
      },
      { type: "session.test" },
    );
    expect(store.summaries(project.id)[0].providerSessionId).toBe(
      "harness-session",
    );

    const legacySummary = { ...store.summaries(project.id)[0] };
    delete legacySummary.providerSessionId;
    store.db.prepare("UPDATE sessions SET summary=? WHERE id=?").run(
      JSON.stringify(legacySummary),
      id,
    );
    expect(store.summaries(project.id)[0].providerSessionId).toBe(
      "harness-session",
    );
    const repaired = store.db
      .prepare("SELECT summary FROM sessions WHERE id=?")
      .get(id)!;
    expect(JSON.parse(String(repaired.summary)).providerSessionId).toBe(
      "harness-session",
    );
  });

  it("keeps a legacy session's last known timestamp when adding creation time", () => {
    const { directory, store, project, id } = setup();
    const legacy = { ...store.session(id) };
    delete legacy.createdAt;
    store.db.prepare("UPDATE sessions SET snapshot=? WHERE id=?").run(
      JSON.stringify(legacy),
      id,
    );

    const reopened = new HostStore(join(directory, "host.db"));
    cleanups.push(() => reopened.close());
    const original = reopened.session(id);
    reopened.save(
      {
        ...original,
        revision: original.revision + 1,
        updatedAt: original.updatedAt + 1_000,
      },
      { type: "session.test" },
    );
    expect(reopened.summaries(project.id)[0]).toMatchObject({
      createdAt: original.updatedAt,
      updatedAt: original.updatedAt + 1_000,
    });
  });

  it("preserves the transaction error and invalidates cached state if rollback fails", () => {
    const { store, id } = setup();
    const cached = store.session(id);
    store.db.prepare("UPDATE sessions SET snapshot=? WHERE id=?").run(
      JSON.stringify({
        ...cached,
        session: { ...cached.session, title: "Updated" },
      }),
      id,
    );
    const exec = store.db.exec.bind(store.db);
    const rollback = vi.spyOn(store.db, "exec").mockImplementation((sql) => {
      if (sql === "ROLLBACK") throw new Error("rollback failed");
      return exec(sql);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const original = new Error("transaction failed");
    try {
      expect(() =>
        store.transaction(() => {
          throw original;
        }),
      ).toThrow(original);
      expect(store.session(id).session.title).toBe("Updated");
    } finally {
      rollback.mockRestore();
      log.mockRestore();
      store.db.exec("ROLLBACK");
    }
  });
  it("keeps the checkout idle while a branch switch is in progress", async () => {
    const { engine, project, id, turns } = setup();
    let finishSwitch = () => {};
    const switching = engine.withIdleProject(
      project.id,
      () =>
        new Promise<void>((resolve) => {
          finishSwitch = resolve;
        }),
    );
    expect(() =>
      engine.command({
        type: "send",
        commandId: "during-switch",
        sessionId: id,
        text: "Work",
      }),
    ).toThrow("branch switch");
    expect(() =>
      engine.command({
        type: "create",
        commandId: "new-during-switch",
        projectId: project.id,
        harness: "codex",
        model: "codex:test",
        runtimeMode: "supervised",
      }),
    ).toThrow("branch switch");
    finishSwitch();
    await switching;
    engine.command({
      type: "send",
      commandId: "after-switch",
      sessionId: id,
      text: "Work",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].finish();
  });

  it("runs provider context compaction once and persists its transcript marker", async () => {
    const { engine, store, provider, id } = setup();
    let finishCompact = () => {};
    provider.compact = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCompact = resolve;
        }),
    );
    const command = { type: "compact", commandId: "compact", sessionId: id };
    const receipt = engine.command(command);
    expect(engine.command(command)).toEqual(receipt);
    await vi.waitFor(() => expect(provider.compact).toHaveBeenCalledTimes(1));
    expect(store.session(id).session.blocks).toContainEqual(
      expect.objectContaining({ text: "/compact" }),
    );
    finishCompact();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
  });

  it("persists model and permission changes for the next turn and rejects changes mid-turn", async () => {
    const { engine, store, turns, id } = setup();
    const change = {
      type: "configure",
      commandId: "settings",
      sessionId: id,
      model: "codex:new",
      modelSettings: { reasoningEffort: "high" },
      runtimeMode: "full-access",
    };
    const receipt = engine.command(change);
    expect(engine.command(change)).toEqual(receipt);
    expect(store.session(id).session).toMatchObject({
      model: "codex:new",
      modelSettings: { reasoningEffort: "high" },
      runtimeMode: "full-access",
    });
    engine.command({
      type: "send",
      commandId: "turn",
      sessionId: id,
      text: "Continue",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input).toMatchObject({
      model: "codex:new",
      modelSettings: { reasoningEffort: "high" },
      runtimeMode: "full-access",
    });
    expect(() => engine.command({ ...change, commandId: "later" })).toThrow(
      "current turn",
    );
    turns[0].finish();
  });
  it("keeps working with no client, persists output, and deduplicates a lost acknowledgement", async () => {
    const { engine, store, turns, provider, id } = setup();
    const command = {
      type: "send",
      commandId: "send-once",
      sessionId: id,
      text: "Do the work",
    };
    const receipt = engine.command(command);
    expect(engine.command(command)).toEqual(receipt);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(provider.send).toHaveBeenCalledTimes(1);
    const before = store.session(id).revision;
    turns[0].input.onEvent({
      type: "session.providerBound",
      providerSessionId: "provider-thread",
    });
    turns[0].input.onEvent({
      type: "message.delta",
      text: "still working while disconnected",
    });
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(
      store
        .session(id)
        .session.blocks.some((block) => block.text.includes("still working")),
    ).toBe(true);
    expect(store.events(id, before).events?.length).toBeGreaterThan(1);
    expect(engine.command(command)).toEqual(receipt);
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(provider.bind).toHaveBeenCalledWith(
      id,
      "provider-thread",
      expect.any(String),
    );
    expect(() =>
      engine.command({ ...command, text: "Changed payload" }),
    ).toThrow("different payload");
  });

  it.each(["codex", "claude"] as const)(
    "keeps %s turn timing and model provenance after settlement and reconnect",
    async (harness) => {
      const { engine, store, turns, id } = setup(harness);
      engine.command({
        type: "send",
        commandId: "first-turn",
        sessionId: id,
        text: "Inspect the project",
      });
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      const running = store.session(id);
      expect(running.session.blocks[0]).toMatchObject({
        id: "first-turn",
        startedAt: expect.any(Number),
        turnModel: { harness, id: `${harness}:test` },
      });
      turns[0].input.onEvent({ type: "message.delta", text: "Found it" });
      turns[0].finish();
      await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));

      const reconnected = store.sync(id);
      expect(reconnected.kind).toBe("snapshot");
      if (reconnected.kind !== "snapshot") return;
      expect(reconnected.value.session.blocks[0]).toMatchObject({
        id: "first-turn",
        startedAt: expect.any(Number),
        durationMs: expect.any(Number),
        turnModel: { harness, id: `${harness}:test` },
      });
      expect(
        reconnected.value.session.blocks[0].durationMs,
      ).toBeGreaterThanOrEqual(0);
      expect(reconnected.value.session.blocks[1].text).toBe("Found it");

      const delta = store.sync(id, running.revision);
      expect(delta.kind).toBe("delta");
      if (delta.kind === "delta")
        expect(
          delta.blocks.some(
            (block) => block.id === "first-turn" && block.durationMs != null,
          ),
        ).toBe(true);
    },
  );

  it("serializes concurrent sends and accepts only one approval decision for a run", async () => {
    const { engine, store, turns, provider, id } = setup();
    engine.command({
      type: "send",
      commandId: "send",
      sessionId: id,
      text: "Work",
    });
    expect(() =>
      engine.command({
        type: "send",
        commandId: "other-send",
        sessionId: id,
        text: "More work",
      }),
    ).toThrow("already running");
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 7,
      title: "Run a command?",
    });
    const runId = store.session(id).runId!;
    const approval = {
      type: "approve",
      commandId: "approval-1",
      sessionId: id,
      runId,
      requestId: 7,
      decision: "allow",
    };
    expect(() => engine.command({ ...approval, runId: "stale" })).toThrow(
      "finished or replaced",
    );
    engine.command(approval);
    engine.command(approval);
    expect(() =>
      engine.command({
        ...approval,
        commandId: "approval-2",
        decision: "deny",
      }),
    ).toThrow("already resolved");
    expect(provider.approve).toHaveBeenCalledTimes(1);
    expect(provider.approve).toHaveBeenCalledWith(id, 7, "allow");
  });

  it("hands a message to the running turn and keeps it in the transcript", async () => {
    const { engine, store, turns, provider, id } = setup("claude");
    provider.steer = vi.fn(async () => {});
    engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const runId = store.session(id).runId!;
    const steer = {
      type: "steer",
      commandId: "steer-1",
      sessionId: id,
      runId,
      text: "Also check the logs",
    };
    expect(() => engine.command({ ...steer, runId: "stale" })).toThrow(
      "finished or replaced",
    );
    engine.command(steer);
    // A retried request returns its receipt without a second delivery.
    engine.command(steer);
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalledTimes(1));
    expect(provider.steer).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: id, text: "Also check the logs" }),
    );
    const saved = store.session(id);
    expect(saved.status).toBe("running");
    expect(saved.session.blocks.at(-1)).toMatchObject({
      id: "steer-1",
      role: "user",
      text: "Also check the logs",
    });
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(() =>
      engine.command({ ...steer, commandId: "steer-2" }),
    ).toThrow("finished or replaced");
  });

  it("reports a message the running turn could not take", async () => {
    const { engine, store, turns, provider, id } = setup("claude");
    provider.steer = vi.fn(async () => {
      throw new Error("No active turn to steer");
    });
    engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    engine.command({
      type: "steer",
      commandId: "steer",
      sessionId: id,
      runId: store.session(id).runId!,
      text: "Too early",
    });
    await vi.waitFor(() => {
      expect(
        store.session(id).session.blocks.some((block) =>
          block.text?.includes("No active turn to steer"),
        ),
      ).toBe(true);
    });
    turns[0].finish();
  });

  it("holds messages until the agent is ready and delivers them in order", async () => {
    const { engine, store, turns, provider, id } = setup("claude");
    let ready = false;
    const delivered: string[] = [];
    provider.steer = vi.fn(async (input) => {
      if (!ready) throw new TurnNotReadyError("No active turn to steer");
      delivered.push(input.text);
    });
    engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const runId = store.session(id).runId!;
    engine.command({ type: "steer", commandId: "early", sessionId: id, runId, text: "Early" });
    engine.command({ type: "steer", commandId: "second", sessionId: id, runId, text: "Second" });
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalled());
    expect(delivered).toEqual([]);
    ready = true;
    turns[0].input.onAccepted?.();
    await vi.waitFor(() => expect(delivered).toEqual(["Early", "Second"]));
    const saved = store.session(id);
    expect(saved.session.turnReady).toBe(true);
    expect(saved.session.blocks.some((block) => block.notice === "error")).toBe(false);
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(turns).toHaveLength(1);
  });

  it("refuses a message once the agent has finished its turn", async () => {
    const { engine, store, turns, provider, id } = setup("claude", {
      idleProviderTtlMs: 0,
    });
    provider.steer = vi.fn(async () => {});
    let release!: () => void;
    vi.mocked(provider.stop).mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const runId = store.session(id).runId!;
    turns[0].finish();
    await vi.waitFor(() => expect(provider.stop).toHaveBeenCalled());
    expect(store.session(id).status).toBe("running");
    expect(() =>
      engine.command({ type: "steer", commandId: "late", sessionId: id, runId, text: "Late" }),
    ).toThrow(TURN_FINISHED_ERROR);
    expect(store.session(id).session.blocks.some((block) => block.id === "late")).toBe(false);
    release();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.steer).not.toHaveBeenCalled();
  });

  it("runs a message the agent never took as the next turn", async () => {
    const { engine, store, turns, provider, id } = setup("claude");
    provider.steer = vi.fn(async () => {
      throw new TurnNotReadyError("No active turn to steer");
    });
    engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    engine.command({
      type: "steer",
      commandId: "late",
      sessionId: id,
      runId: store.session(id).runId!,
      text: "Then add tests",
    });
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalled());
    turns[0].finish();
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].input.text).toBe("Then add tests");
    const saved = store.session(id);
    expect(saved.status).toBe("running");
    // The message keeps its one transcript entry; no error is shown.
    expect(
      saved.session.blocks.filter((block) => block.role === "user").map((block) => block.text),
    ).toEqual(["Work", "Then add tests"]);
    expect(saved.session.blocks.some((block) => block.notice === "error")).toBe(false);
    turns[1].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
  });

  it("says a held message was not sent when the turn is stopped", async () => {
    const { engine, store, turns, provider, id } = setup("claude");
    provider.steer = vi.fn(async () => {
      throw new TurnNotReadyError("No active turn to steer");
    });
    engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const runId = store.session(id).runId!;
    engine.command({ type: "steer", commandId: "held", sessionId: id, runId, text: "Held" });
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalled());
    engine.command({ type: "cancel", commandId: "stop", sessionId: id, runId });
    await vi.waitFor(() =>
      expect(
        store.session(id).session.blocks.some((block) =>
          block.text?.includes("did not read it"),
        ),
      ).toBe(true),
    );
    expect(store.session(id).status).toBe("idle");
    expect(turns).toHaveLength(1);
  });

  it("writes streamed output of large sessions less often", () => {
    expect(flushDelay(0)).toBe(120);
    expect(flushDelay(200_000)).toBeGreaterThan(120);
    expect(flushDelay(50_000_000)).toBe(600);
  });

  it("refuses a mid-turn message for an agent that cannot take one", async () => {
    const { engine, store, turns, id } = setup();
    engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(() =>
      engine.command({
        type: "steer",
        commandId: "steer",
        sessionId: id,
        runId: store.session(id).runId!,
        text: "More",
      }),
    ).toThrow("cannot take a message mid-turn");
    turns[0].finish();
  });

  it("stores pending questions and rejects a second device's stale answer", async () => {
    const { engine, store, turns, provider, id } = setup();
    engine.command({
      type: "send",
      commandId: "send",
      sessionId: id,
      text: "Work",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({
      type: "question.asked",
      requestId: 3,
      questions: [
        {
          id: "q1",
          prompt: "Choose",
          multiSelect: false,
          allowCustom: false,
          options: [{ id: "yes", label: "Yes" }],
        },
      ],
    });
    const reply = {
      type: "answer",
      commandId: "answer",
      sessionId: id,
      runId: store.session(id).runId,
      requestId: 3,
      reply: { kind: "answered", answers: { q1: ["yes"] } },
    };
    engine.command(reply);
    expect(store.session(id).session.pendingQuestion).toBeUndefined();
    expect(() =>
      engine.command({ ...reply, commandId: "other-answer" }),
    ).toThrow("already resolved");
    expect(provider.answer).toHaveBeenCalledTimes(1);
  });

  it("recovers interrupted durable state without replaying an uncertain provider send", async () => {
    const { store, provider, id } = setup();
    const value = store.session(id);
    store.transaction(() =>
      store.save(
        {
          ...value,
          revision: value.revision + 1,
          status: "running",
          runId: "old-run",
          session: {
            ...value.session,
            busy: true,
            providerSessionId: "retained",
            blocks: [
              {
                id: "interrupted-turn",
                role: "user",
                text: "Work",
                startedAt: value.updatedAt - 2_000,
              },
            ],
          },
        },
        { type: "accepted" },
      ),
    );
    const recovered = new HostEngine(store, { codex: provider });
    expect(store.session(id).status).toBe("interrupted");
    expect(store.session(id).session.busy).toBe(false);
    expect(store.session(id).session.blocks[0].durationMs).toBe(2_000);
    expect(provider.send).not.toHaveBeenCalled();
    expect(provider.bind).toHaveBeenCalledWith(
      id,
      "retained",
      value.session.cwd,
    );
    await recovered.close();
  });

  it("retries a failed event write and settles the stopped turn", async () => {
    const { engine, store, turns, id } = setup();
    engine.command({
      type: "send",
      commandId: "send",
      sessionId: id,
      text: "Work",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const original = store.save.bind(store);
    let failed = false;
    vi.spyOn(store, "save").mockImplementation((value, event) => {
      if (!failed && (event as { type?: string }).type === "events") {
        failed = true;
        throw new Error("temporary storage error");
      }
      return original(value, event);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      turns[0].input.onEvent({
        type: "message.delta",
        text: "Retained output",
      });
      turns[0].finish();
      await vi.waitFor(
        () => expect(store.session(id).status).toBe("interrupted"),
        {
          timeout: 4_000,
        },
      );
      expect(
        store
          .session(id)
          .session.blocks.some((block) => block.text === "Retained output"),
      ).toBe(true);
      expect(store.session(id).session.busy).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it("retries a failed final settlement", async () => {
    const { engine, store, turns, id } = setup();
    engine.command({
      type: "send",
      commandId: "send",
      sessionId: id,
      text: "Work",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const original = store.save.bind(store);
    let failed = false;
    vi.spyOn(store, "save").mockImplementation((value, event) => {
      if (!failed && (event as { type?: string }).type === "settled") {
        failed = true;
        throw new Error("temporary storage error");
      }
      return original(value, event);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      turns[0].finish();
      await vi.waitFor(
        () => expect(store.session(id).status).toBe("interrupted"),
        {
          timeout: 4_000,
        },
      );
      expect(store.session(id).session.busy).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it("batches streamed output and syncs only changed blocks", async () => {
    const { engine, store, turns, id, project } = setup();
    engine.command({
      type: "send",
      commandId: "send",
      sessionId: id,
      text: "Work",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const started = store.session(id).revision;
    for (let index = 0; index < 50; index++)
      turns[0].input.onEvent({
        type: "message.delta",
        text: `chunk ${index} `,
      });
    expect(store.session(id).revision).toBe(started);
    await vi.waitFor(() =>
      expect(store.session(id).revision).toBe(started + 1),
    );
    const sync = store.sync(id, started);
    expect(sync.kind).toBe("delta");
    if (sync.kind !== "delta") return;
    expect(sync.blocks.map((block) => block.role)).toEqual(["assistant"]);
    expect(sync.blockIds).toHaveLength(2);

    turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 1,
      title: "Run a command?",
    });
    expect(store.session(id).revision).toBe(started + 2);

    const streamed = store.session(id).revision;
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    const settled = store.sync(id, streamed);
    if (settled.kind !== "delta") throw new Error("Expected a delta");
    expect(
      settled.blocks.some(
        (block) => block.role === "user" && block.durationMs != null,
      ),
    ).toBe(true);
    expect(store.sync(id, store.session(id).revision).kind).toBe("unchanged");
    expect(store.sync(id).kind).toBe("snapshot");
    expect(store.summaries(project.id)[0]).toMatchObject({
      id,
      status: "idle",
      title: "codex · Work",
    });
  });

  it("requires snapshot recovery when the client's event cursor is invalid", () => {
    const { store, id } = setup();
    expect(store.events(id, 100_000).snapshot?.session.id).toBe(id);
  });

  it("validates untrusted commands before execution", () => {
    expect(() =>
      parseCommand({ type: "send", commandId: "x", sessionId: "y", text: "" }),
    ).toThrow();
    const handoff = { from: "codex", brief: "Recap" };
    expect(
      parseCommand({ type: "send", commandId: "x", sessionId: "y", text: "", handoff }),
    ).toMatchObject({ handoff });
    for (const invalid of [
      { from: "shell", brief: "Recap" },
      { from: "codex", brief: 42 },
      { from: "codex", brief: "Recap", files: -1 },
      { from: "codex", brief: "Recap", sourceId: "" },
    ])
      expect(() =>
        parseCommand({ type: "send", commandId: "x", sessionId: "y", text: "", handoff: invalid }),
      ).toThrow();
    expect(() =>
      parseCommand({ type: "draft", commandId: "x", sessionId: "y", text: "Hi", handoff }),
    ).toThrow();
    expect(() =>
      parseCommand({
        type: "create",
        commandId: "x",
        projectId: "y",
        harness: "shell",
        model: "x",
        runtimeMode: "auto",
      }),
    ).toThrow();
    expect(() =>
      parseCommand({
        type: "answer",
        commandId: "x",
        sessionId: "y",
        runId: "z",
        requestId: 1,
        reply: { kind: "answered", answers: { a: [42] } },
      }),
    ).toThrow();
  });
});

describe("desktop app access", () => {
  it("sends the desktop's context to the agent only and grants the running turn", async () => {
    const { engine, store, turns, id } = setup();
    expect(engine.appAccess(id)).toBe(false);
    engine.command({
      type: "send",
      commandId: "lead-turn",
      sessionId: id,
      text: "Start two agents",
      context: "<monocode_agents>\nUse the CLI\n</monocode_agents>",
      appAccess: true,
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input.text).toBe(
      "<monocode_agents>\nUse the CLI\n</monocode_agents>\n\nStart two agents",
    );
    const user = store.session(id).session.blocks.find((block) => block.role === "user");
    expect(user?.text).toBe("Start two agents");
    expect(engine.appAccess(id)).toBe(true);
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(engine.appAccess(id)).toBe(false);
    // A turn sent without the grant has none.
    engine.command({ type: "send", commandId: "plain", sessionId: id, text: "Next" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].input.text).toBe("Next");
    expect(engine.appAccess(id)).toBe(false);
    turns[1].finish();
  });

  it("accepts context and app access only on a send", () => {
    expect(
      parseCommand({ type: "send", commandId: "c", sessionId: "s", text: "Hi", context: "x", appAccess: true }),
    ).toMatchObject({ context: "x", appAccess: true });
    expect(() =>
      parseCommand({ type: "draft", commandId: "c", sessionId: "s", text: "Hi", context: "x" }),
    ).toThrow("Invalid turn context");
    expect(() =>
      parseCommand({ type: "send", commandId: "c", sessionId: "s", text: "Hi", appAccess: "yes" }),
    ).toThrow("Invalid app access");
    expect(() =>
      parseCommand({ type: "send", commandId: "c", sessionId: "s", text: "Hi", context: "a".repeat(64_001) }),
    ).toThrow("Invalid turn context");
  });

  it("makes agents' worktrees while a turn runs, one at a time", async () => {
    const { engine, project, turns, id } = setup();
    engine.command({ type: "send", commandId: "busy", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await expect(engine.withIdleProject(project.id, async () => 1)).rejects.toThrow(
      "Wait for running host sessions",
    );
    const order: string[] = [];
    let release!: () => void;
    const first = engine.withUnswitchedProject(project.id, async () => {
      order.push("first");
      await new Promise<void>((resolve) => (release = resolve));
      order.push("first done");
    });
    const second = engine.withUnswitchedProject(project.id, async () => {
      order.push("second");
      return 2;
    });
    await vi.waitFor(() => expect(order).toEqual(["first"]));
    release();
    await expect(second).resolves.toBe(2);
    await first;
    expect(order).toEqual(["first", "first done", "second"]);
    turns[0].finish();
  });

  it("serializes withIdleProject and withUnswitchedProject on one unified project queue (F-11)", async () => {
    const { engine, project } = setup();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const unswitched = engine.withUnswitchedProject(project.id, async () => {
      order.push("unswitched:start");
      await new Promise<void>((resolve) => (releaseFirst = resolve));
      order.push("unswitched:end");
    });
    const idleAfter = engine.withIdleProject(project.id, async () => {
      order.push("idle:start");
      order.push("idle:end");
    });
    await vi.waitFor(() => expect(order).toEqual(["unswitched:start"]));
    releaseFirst();
    await Promise.all([unswitched, idleAfter]);
    expect(order).toEqual(["unswitched:start", "unswitched:end", "idle:start", "idle:end"]);

    // And in reverse: an active idle project lock queues a concurrent worktree creation until it finishes.
    const reverse: string[] = [];
    let releaseIdle!: () => void;
    const idleFirst = engine.withIdleProject(project.id, async () => {
      reverse.push("idle:start");
      await new Promise<void>((resolve) => (releaseIdle = resolve));
      reverse.push("idle:end");
    });
    const unswitchedAfter = engine.withUnswitchedProject(project.id, async () => {
      reverse.push("unswitched:start");
      reverse.push("unswitched:end");
    });
    await vi.waitFor(() => expect(reverse).toEqual(["idle:start"]));
    releaseIdle();
    await Promise.all([idleFirst, unswitchedAfter]);
    expect(reverse).toEqual(["idle:start", "idle:end", "unswitched:start", "unswitched:end"]);
  });

  it("preserves explicit create title, persists internal/origin fields, marks interrupted notices, and blocks child appAccess", async () => {
    const { engine, store, project, provider, turns, id: leadId } = setup("claude");
    provider.generateTitle = vi.fn(async () => ({ title: "Should not run", workItem: null }));
    provider.steer = vi.fn(async () => {});

    // F-08: create with explicit title & agentOf skips placeholderTitle and generateTitle.
    const child = engine.command({
      type: "create",
      commandId: "child-create",
      projectId: project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
      title: "worker: Fix tests",
      agentOf: { sessionId: leadId, name: "worker" },
    });
    expect(store.session(child.sessionId).session.title).toBe("worker: Fix tests");
    expect(store.session(child.sessionId).agentOf).toEqual({ sessionId: leadId, name: "worker" });
    expect(store.summaries(project.id).find((s) => s.id === child.sessionId)?.agentOf).toEqual({
      sessionId: leadId,
      name: "worker",
    });

    // Child agent MUST NEVER get appAccess even if requested.
    engine.command({
      type: "send",
      commandId: "child-send",
      sessionId: child.sessionId,
      text: "Run unit tests",
      appAccess: true,
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(engine.appAccess(child.sessionId)).toBe(false);
    expect(store.session(child.sessionId).session.title).toBe("worker: Fix tests");
    expect(provider.generateTitle).not.toHaveBeenCalled();

    // Approval with decision "session" degrades cleanly to "allow".
    turns[0].input.onEvent({ type: "approval.requested", requestId: 9, title: "Run tests?" });
    engine.command({
      type: "approve",
      commandId: "child-approve",
      sessionId: child.sessionId,
      runId: store.session(child.sessionId).runId!,
      requestId: 9,
      decision: "session",
    });
    expect(provider.approve).toHaveBeenCalledWith(child.sessionId, 9, "allow");
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(child.sessionId).status).toBe("idle"));

    // F-07: internal & origin persisted on send and steer blocks.
    engine.command({
      type: "send",
      commandId: "orch-wake-1",
      sessionId: leadId,
      text: "[Orchestration update] worker finished",
      internal: true,
      origin: "orchestration",
      appAccess: true,
    });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(store.session(leadId).session.blocks[0]).toMatchObject({
      id: "orch-wake-1",
      role: "user",
      internal: true,
      origin: "orchestration",
    });
    expect(provider.generateTitle).not.toHaveBeenCalled();

    engine.command({
      type: "steer",
      commandId: "orch-steer-1",
      sessionId: leadId,
      runId: store.session(leadId).runId!,
      text: "[Orchestration update] worker blocked",
      internal: true,
      origin: "orchestration",
    });
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalledTimes(1));
    expect(store.session(leadId).session.blocks.at(-1)).toMatchObject({
      id: "orch-steer-1",
      role: "user",
      internal: true,
      origin: "orchestration",
    });

    // B2-2: host close/restart interrupts running sessions with interrupted:true notice.
    await engine.close();
    const afterClose = store.session(leadId);
    expect(afterClose.status).toBe("interrupted");
    expect(afterClose.session.blocks.at(-1)).toMatchObject({
      role: "system",
      notice: "interrupt",
      interrupted: true,
    });
  });

  it("stamps active-writing outputRate on the root user block while excluding sub-1.5s tool pauses", async () => {
    const { engine, store, turns, id } = setup();
    let now = 1_700_000_000_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      engine.command({
        type: "send",
        commandId: "speed-turn",
        sessionId: id,
        text: "Write something",
      });
      await vi.waitFor(() => expect(turns).toHaveLength(1));

      // Burst 1: 400 ASCII chars (100 tokens) over 1000ms => 100 tok/s
      now += 1000;
      turns[0].input.onEvent({ type: "message.delta", text: "a".repeat(80) });
      now += 500;
      turns[0].input.onEvent({ type: "message.delta", text: "b".repeat(200) });
      now += 500;
      turns[0].input.onEvent({ type: "message.delta", text: "c".repeat(200) });

      // Sub-1.5s tool execution with large output must pause and never count output.
      turns[0].input.onEvent({
        type: "tool.started",
        callId: "tool-1",
        title: "Read",
        kind: "read",
        status: "in_progress",
      });
      now += 900;
      turns[0].input.onEvent({
        type: "tool.updated",
        callId: "tool-1",
        status: "completed",
        detail: "z".repeat(40_000),
      });

      // Burst 2: 400 ASCII chars (100 tokens) over 1000ms => 100 tok/s
      now += 200;
      turns[0].input.onEvent({ type: "message.delta", text: "d".repeat(80) });
      now += 1000;
      turns[0].input.onEvent({ type: "message.delta", text: "e".repeat(400) });

      turns[0].finish();
      await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));

      const userBlock = store
        .session(id)
        .session.blocks.find((block) => block.id === "speed-turn");
      expect(userBlock?.outputRate).toBeDefined();
      expect(userBlock!.outputRate!).toBeGreaterThan(95);
      expect(userBlock!.outputRate!).toBeLessThan(110);
    } finally {
      dateNow.mockRestore();
    }
  });
});

describe("warm idle provider pool (C2)", () => {
  it("reuses a warm provider across clean turns without calling stop, then stops on evictProvider and close", async () => {
    const { engine, store, turns, provider, id } = setup("claude");
    engine.command({ type: "send", commandId: "t1", sessionId: id, text: "First" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({
      type: "session.providerBound",
      providerSessionId: "warm-session-1",
    });
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).not.toHaveBeenCalled();

    // Turn 2 reuses the warm provider cleanly.
    engine.command({ type: "send", commandId: "t2", sessionId: id, text: "Second" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(provider.stop).not.toHaveBeenCalled();
    turns[1].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).not.toHaveBeenCalled();

    // Explicit eviction stops the provider and re-binds the providerSessionId.
    vi.mocked(provider.bind).mockClear();
    await engine.evictProvider(id);
    expect(provider.stop).toHaveBeenCalledTimes(1);
    expect(provider.stop).toHaveBeenCalledWith(id);
    expect(provider.bind).toHaveBeenCalledWith(id, "warm-session-1", expect.any(String));

    // Turn 3 warms it again; engine.close() stops it.
    engine.command({ type: "send", commandId: "t3", sessionId: id, text: "Third" });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    turns[2].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).toHaveBeenCalledTimes(1);

    await engine.close();
    expect(provider.stop).toHaveBeenCalledTimes(2);
  });

  it("evicts warm providers on configure changes, launch fingerprint changes, failures, cancel, usageLimit, and session deletion", async () => {
    const { engine, store, project, turns, provider, id } = setup("claude");
    let currentAppMcp: AppMcpServerSpec | undefined;
    let controls = false;
    engine.setHooks({
      prepareSend: () => ({ appAccess: true, ...(currentAppMcp ? { appMcp: currentAppMcp } : {}) }),
      controlsAgents: () => controls,
    });

    // Warm Turn 1.
    engine.command({ type: "send", commandId: "w1", sessionId: id, text: "One" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).toHaveBeenCalledTimes(0);

    // configure changing model evicts immediately.
    engine.command({
      type: "configure",
      commandId: "cfg-1",
      sessionId: id,
      model: "claude:other",
      modelSettings: {},
      runtimeMode: "supervised",
    });
    await vi.waitFor(() => expect(provider.stop).toHaveBeenCalledTimes(1));

    // Warm Turn 2, then launch fingerprint changes via appMcp / controlsAgents on Turn 3.
    engine.command({ type: "send", commandId: "w2", sessionId: id, text: "Two" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    turns[1].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).toHaveBeenCalledTimes(1);

    controls = true;
    currentAppMcp = {
      name: "monocode_app",
      command: "monocode-host",
      args: ["app-mcp", "thread"],
      env: { MONOCODE_APP_SESSION: id },
      autoApprove: true,
    };
    engine.command({ type: "send", commandId: "w3", sessionId: id, text: "Three" });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(provider.stop).toHaveBeenCalledTimes(2);
    expect(turns[2].input.appMcp).toEqual(currentAppMcp);
    expect(turns[2].input.controlsAgents).toBe(true);

    // Turn 3 fails -> immediately stopped, not kept warm.
    turns[2].fail(new Error("crash"));
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).toHaveBeenCalledTimes(3);

    // Turn 4 hits usage limit -> immediately stopped.
    engine.command({ type: "send", commandId: "w4", sessionId: id, text: "Four" });
    await vi.waitFor(() => expect(turns).toHaveLength(4));
    turns[3].input.onEvent({ type: "usage.limited", resetsAt: Date.now() + 60_000 });
    turns[3].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).toHaveBeenCalledTimes(4);

    // Turn 5 is cancelled -> immediately stopped.
    engine.command({ type: "send", commandId: "w5", sessionId: id, text: "Five" });
    await vi.waitFor(() => expect(turns).toHaveLength(5));
    engine.command({ type: "cancel", commandId: "c5", sessionId: id, runId: store.session(id).runId! });
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(provider.stop).toHaveBeenCalledTimes(5);

    // Separate warm session deleted via store.deleteSession -> automatically evicted.
    const extra = engine.command({
      type: "create",
      commandId: "del-create",
      projectId: project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
    });
    engine.command({ type: "send", commandId: "del-send", sessionId: extra.sessionId, text: "Hi" });
    await vi.waitFor(() => expect(turns).toHaveLength(6));
    turns[5].finish();
    await vi.waitFor(() => expect(store.session(extra.sessionId).status).toBe("idle"));
    expect(provider.stop).toHaveBeenCalledTimes(5);

    store.deleteSession(extra.sessionId);
    await vi.waitFor(() => expect(provider.stop).toHaveBeenCalledWith(extra.sessionId));
  });

  it("evicts idle providers on TTL expiration and enforces LRU maxIdleProviders cap", async () => {
    // 1. Short TTL automatic eviction.
    const ttlSetup = setup("claude", { idleProviderTtlMs: 120, maxIdleProviders: 4 });
    ttlSetup.engine.command({
      type: "send",
      commandId: "ttl-1",
      sessionId: ttlSetup.id,
      text: "Warm briefly",
    });
    await vi.waitFor(() => expect(ttlSetup.turns).toHaveLength(1));
    ttlSetup.turns[0].finish();
    await ttlSetup.engine.afterRun(ttlSetup.id);
    expect(ttlSetup.store.session(ttlSetup.id).status).toBe("idle");
    expect(ttlSetup.provider.stop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ttlSetup.provider.stop).toHaveBeenCalledWith(ttlSetup.id));

    // 2. LRU eviction when maxIdleProviders = 2.
    const lru = setup("claude", { idleProviderTtlMs: 60_000, maxIdleProviders: 2 });
    const sessionA = lru.id;
    const sessionB = lru.engine.command({
      type: "create",
      commandId: "lru-b",
      projectId: lru.project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
    }).sessionId;
    const sessionC = lru.engine.command({
      type: "create",
      commandId: "lru-c",
      projectId: lru.project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
    }).sessionId;

    const runClean = async (sid: string, cmd: string) => {
      const before = lru.turns.length;
      lru.engine.command({ type: "send", commandId: cmd, sessionId: sid, text: cmd });
      await vi.waitFor(() => expect(lru.turns).toHaveLength(before + 1));
      lru.turns.at(-1)!.finish();
      await vi.waitFor(() => expect(lru.store.session(sid).status).toBe("idle"));
    };

    await runClean(sessionA, "a1");
    await runClean(sessionB, "b1");
    // Touch A again so B becomes least-recently-used.
    await runClean(sessionA, "a2");
    expect(lru.provider.stop).not.toHaveBeenCalled();

    // Parking C exceeds cap (2) and evicts B (oldest), keeping A and C warm.
    await runClean(sessionC, "c1");
    await vi.waitFor(() => expect(lru.provider.stop).toHaveBeenCalledTimes(1));
    expect(lru.provider.stop).toHaveBeenCalledWith(sessionB);
  });
});

describe("read-only protection, appMcp, steer recovery, approval collision, and store seenTurns", () => {
  it("accepts read-only in parseCommand and blocks configure escalation for read-only agents (C4, H5.4, CL-07b)", () => {
    expect(
      parseCommand({
        type: "create",
        commandId: "c-ro",
        projectId: "p1",
        harness: "claude",
        model: "claude:test",
        runtimeMode: "read-only",
      }),
    ).toMatchObject({ runtimeMode: "read-only" });
    expect(
      parseCommand({
        type: "configure",
        commandId: "cfg-ro",
        sessionId: "s1",
        model: "claude:test",
        modelSettings: {},
        runtimeMode: "read-only",
      }),
    ).toMatchObject({ runtimeMode: "read-only" });

    const { engine, project, id: leadId } = setup("claude");
    const hookedReadOnly = new Set<string>();
    engine.setHooks({ isReadOnlySession: (sid) => hookedReadOnly.has(sid) });

    // 1. Child agent created with runtimeMode "read-only" cannot escalate via configure.
    const roChild = engine.command({
      type: "create",
      commandId: "ro-child",
      projectId: project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "read-only",
      agentOf: { sessionId: leadId, name: "inspector" },
    }).sessionId;
    expect(() =>
      engine.command({
        type: "configure",
        commandId: "ro-escalate",
        sessionId: roChild,
        model: "claude:test",
        modelSettings: {},
        runtimeMode: "full-access",
      }),
    ).toThrow("Cannot change permission mode of a read-only agent");

    // Staying in read-only mode (changing model/settings) is allowed.
    expect(() =>
      engine.command({
        type: "configure",
        commandId: "ro-model-change",
        sessionId: roChild,
        model: "claude:other",
        modelSettings: { effort: "high" },
        runtimeMode: "read-only",
      }),
    ).not.toThrow();

    // 2. Session flagged via hooks.isReadOnlySession is also protected.
    const legacyChild = engine.command({
      type: "create",
      commandId: "legacy-ro-child",
      projectId: project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
      agentOf: { sessionId: leadId, name: "legacy" },
    }).sessionId;
    hookedReadOnly.add(legacyChild);
    expect(() =>
      engine.command({
        type: "configure",
        commandId: "legacy-escalate",
        sessionId: legacyChild,
        model: "claude:test",
        modelSettings: {},
        runtimeMode: "supervised",
      }),
    ).toThrow("Cannot change permission mode of a read-only agent");

    // 3. Regular user session (not an agent) in read-only mode CAN switch modes.
    const userRo = engine.command({
      type: "create",
      commandId: "user-ro",
      projectId: project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "read-only",
    }).sessionId;
    expect(() =>
      engine.command({
        type: "configure",
        commandId: "user-ro-switch",
        sessionId: userRo,
        model: "claude:test",
        modelSettings: {},
        runtimeMode: "supervised",
      }),
    ).not.toThrow();
  });

  it("preserves intent, controlsAgents, and appMcp in continueUndelivered() and blocks appMcp on child agents", async () => {
    const { engine, store, project, provider, turns, id: leadId } = setup("claude");
    provider.steer = vi.fn(async () => {
      throw new TurnNotReadyError("Still starting");
    });
    const mcpSpec: AppMcpServerSpec = {
      name: "monocode_app",
      command: "monocode-host",
      args: ["app-mcp", "thread"],
      env: { MONOCODE_APP_SESSION: leadId },
      autoApprove: true,
    };
    engine.setHooks({
      prepareSend: () => ({
        appAccess: true,
        intent: "plan",
        appMcp: mcpSpec,
      }),
      controlsAgents: (sid) => sid === leadId,
    });

    engine.command({
      type: "send",
      commandId: "lead-plan",
      sessionId: leadId,
      text: "Plan work",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input).toMatchObject({
      intent: "plan",
      controlsAgents: true,
      appMcp: mcpSpec,
    });

    engine.command({
      type: "steer",
      commandId: "held-steer",
      sessionId: leadId,
      runId: store.session(leadId).runId!,
      text: "Also verify MCP",
    });
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalledTimes(1));

    // Finish Turn 1; held steer continues as Turn 2 keeping intent, controlsAgents, and appMcp!
    turns[0].finish();
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].input).toMatchObject({
      text: "Also verify MCP",
      intent: "plan",
      controlsAgents: true,
      appMcp: mcpSpec,
    });
    expect(provider.stop).not.toHaveBeenCalled();
    turns[1].finish();
    await vi.waitFor(() => expect(store.session(leadId).status).toBe("idle"));

    // Child agent NEVER gets appMcp even if prepareSend returned one.
    const childId = engine.command({
      type: "create",
      commandId: "child-no-mcp",
      projectId: project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
      agentOf: { sessionId: leadId, name: "worker" },
    }).sessionId;
    engine.command({
      type: "send",
      commandId: "child-turn",
      sessionId: childId,
      text: "Work",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(turns[2].input.appMcp).toBeUndefined();
    expect(turns[2].input.controlsAgents).toBe(false);
    turns[2].finish();
  });

  it("prevents cross-turn requestId collision on canRemember approvals (M2.1)", async () => {
    const { engine, store, provider, turns, id } = setup("claude");
    // Turn 1: requestId 1 with canRemember: true, approved.
    engine.command({ type: "send", commandId: "t1", sessionId: id, text: "Turn 1" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 1,
      title: "Run ls",
      canRemember: true,
    });
    engine.command({
      type: "approve",
      commandId: "a1",
      sessionId: id,
      runId: store.session(id).runId!,
      requestId: 1,
      decision: "session",
    });
    expect(provider.approve).toHaveBeenLastCalledWith(id, 1, "session");
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));

    // Turn 2: reuses requestId 1, this time with canRemember: false.
    engine.command({ type: "send", commandId: "t2", sessionId: id, text: "Turn 2" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    turns[1].input.onEvent({
      type: "approval.requested",
      requestId: 1,
      title: "Run dangerous cmd",
      canRemember: false,
    });
    engine.command({
      type: "approve",
      commandId: "a2",
      sessionId: id,
      runId: store.session(id).runId!,
      requestId: 1,
      decision: "session",
    });
    // Must degrade to plain "allow" instead of matching Turn 1's decided block!
    expect(provider.approve).toHaveBeenLastCalledWith(id, 1, "allow");
    turns[1].finish();
  });

  it("returns held steers newest-first on stop/failure, drains on persistence error, suppresses noisy internal steer errors and duplicate session errors, preserves drafts on internal sends, and records resolvedModel (M1.1, M1.3, M1.4, C3)", async () => {
    const { engine, store, provider, turns, id } = setup("claude");
    const outcomes: Array<{ commandId: string; outcome: string }> = [];
    const simulatedMailbox: string[] = [];
    engine.setHooks({
      onSteerOutcome: (_sid, commandId, outcome) => {
        outcomes.push({ commandId, outcome });
        if (outcome !== "delivered") simulatedMailbox.unshift(commandId);
      },
    });

    // 1. Reverse order return on multiple held steers when cancelled (M1.1).
    provider.steer = vi.fn(async () => {
      throw new TurnNotReadyError("not ready");
    });
    engine.command({ type: "send", commandId: "s1", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const run1 = store.session(id).runId!;
    engine.command({
      type: "steer",
      commandId: "orch1",
      sessionId: id,
      runId: run1,
      text: "Update 1",
      internal: true,
    });
    engine.command({
      type: "steer",
      commandId: "orch2",
      sessionId: id,
      runId: run1,
      text: "Update 2",
      internal: true,
    });
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalled());
    engine.command({ type: "cancel", commandId: "c1", sessionId: id, runId: run1 });
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(outcomes).toEqual([
      { commandId: "orch2", outcome: "stopped" },
      { commandId: "orch1", outcome: "stopped" },
    ]);
    // Prepending on each callback restores chronological order [orch1, orch2].
    expect(simulatedMailbox).toEqual(["orch1", "orch2"]);

    // 2. Internal steer failure in drainSteers does NOT append a noisy session.error block (M1.4).
    outcomes.length = 0;
    provider.steer = vi.fn(async () => {
      throw new Error("steer rejected");
    });
    engine.command({ type: "send", commandId: "s2", sessionId: id, text: "Work 2" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    engine.command({
      type: "steer",
      commandId: "orch-fail",
      sessionId: id,
      runId: store.session(id).runId!,
      text: "Wakeup",
      internal: true,
    });
    await vi.waitFor(() =>
      expect(outcomes).toEqual([{ commandId: "orch-fail", outcome: "failed" }]),
    );
    expect(
      store.session(id).session.blocks.some((block) => block.notice === "error"),
    ).toBe(false);

    // Also test session.configChanged -> resolvedModel without causing warm eviction on next turn.
    turns[1].input.onEvent({
      type: "session.configChanged",
      model: "claude:claude-opus-4-6",
    });
    expect(engine.resolvedModel(id)).toBe("claude:claude-opus-4-6");
    expect(store.session(id).session.model).toBe("claude:claude-opus-4-6");
    turns[1].finish();
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));

    // 3. Internal send preserves an unsent draft block (C3), and reuses warm provider after configChanged.
    vi.mocked(provider.stop).mockClear();
    engine.command({ type: "draft", commandId: "user-draft", sessionId: id, text: "Unsent note" });
    engine.command({
      type: "send",
      commandId: "internal-wake",
      sessionId: id,
      text: "[Orchestration update] agent done",
      internal: true,
      origin: "orchestration",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(provider.stop).not.toHaveBeenCalled();
    expect(
      store
        .session(id)
        .session.blocks.some((block) => block.id === "user-draft" && block.draft === true),
    ).toBe(true);

    // 4. Duplicate session.error suppression when provider emits session.error AND throws.
    turns[2].input.onEvent({
      type: "session.error",
      message: "Provider failed cleanly",
    });
    turns[2].fail(new Error("Provider failed cleanly"));
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    const errorBlocks = store
      .session(id)
      .session.blocks.filter((block) => block.notice === "error");
    expect(errorBlocks).toHaveLength(1);
    expect(errorBlocks[0].text).toBe("Provider failed cleanly");

    // 5. Persistence error in active.done .catch() drains active.held via onSteerOutcome("failed") (M1.3).
    outcomes.length = 0;
    provider.steer = vi.fn(async () => {
      throw new TurnNotReadyError("busy");
    });
    engine.command({ type: "send", commandId: "s-persist", sessionId: id, text: "Work 4" });
    await vi.waitFor(() => expect(turns).toHaveLength(4));
    const run4 = store.session(id).runId!;
    engine.command({
      type: "steer",
      commandId: "leak-1",
      sessionId: id,
      runId: run4,
      text: "Held A",
      internal: true,
    });
    engine.command({
      type: "steer",
      commandId: "leak-2",
      sessionId: id,
      runId: run4,
      text: "Held B",
      internal: true,
    });
    await vi.waitFor(() => expect(provider.steer).toHaveBeenCalled());
    const originalSave = store.save.bind(store);
    let failedOnce = false;
    vi.spyOn(store, "save").mockImplementation((value, event) => {
      if (!failedOnce && (event as { type?: string }).type === "settled") {
        failedOnce = true;
        throw new Error("disk full");
      }
      return originalSave(value, event);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      turns[3].finish();
      await vi.waitFor(() =>
        expect(outcomes).toEqual([
          { commandId: "leak-2", outcome: "failed" },
          { commandId: "leak-1", outcome: "failed" },
        ]),
      );
      await vi.waitFor(() => expect(store.session(id).status).toBe("interrupted"), {
        timeout: 4_000,
      });
    } finally {
      log.mockRestore();
    }
  });

  it("persists seenTurns on orchestration_leads and migrates legacy databases idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-store-seenturns-"));
    const dbPath = join(dir, "host.db");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Create a legacy DB missing `seen_turns` on `orchestration_leads`.
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), snapshot TEXT NOT NULL);
      CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 1, wakeups INTEGER NOT NULL DEFAULT 0, full_context_sent INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
    `);
    legacyDb.prepare("INSERT INTO projects VALUES ('p1', ?, 'P1')").run(dir);
    legacyDb
      .prepare("INSERT INTO sessions VALUES ('s1', 'p1', '{}')")
      .run();
    legacyDb
      .prepare("INSERT INTO orchestration_leads VALUES ('s1', 1, 2, 1, 1000)")
      .run();
    legacyDb.close();

    // First open migrates `seen_turns` safely.
    const store1 = new HostStore(dbPath);
    expect(store1.orchestrationLead("s1")).toMatchObject({
      sessionId: "s1",
      enabled: true,
      wakeups: 2,
      fullContextSent: true,
      seenTurns: 0,
    });
    expect(store1.orchestrationLeads()[0].seenTurns).toBe(0);

    // Updating seenTurns persists, and subsequent upserts omitting seenTurns preserve it.
    const updated = store1.upsertOrchestrationLead("s1", { seenTurns: 5 });
    expect(updated.seenTurns).toBe(5);
    const preserved = store1.upsertOrchestrationLead("s1", { wakeups: 3 });
    expect(preserved).toMatchObject({ wakeups: 3, seenTurns: 5 });
    store1.close();

    // Reopening is idempotent and retains persisted seenTurns.
    const store2 = new HostStore(dbPath);
    cleanups.push(() => store2.close());
    expect(store2.orchestrationLead("s1")).toMatchObject({
      wakeups: 3,
      seenTurns: 5,
    });
  });
});
