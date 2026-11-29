import { describe, expect, it } from "vitest";

import type { Turn } from "@/features/workspace/types";
import { applyFrames } from "@/features/workspace/watchUpdates";

const turn = (id: string, text: string): Turn => ({
  id,
  items: [{ type: "text", id: `${id}:a`, text }],
});

describe("watch frames", () => {
  it("rejects append edits against a missing or stale baseline and accepts a fresh snapshot", () => {
    const patches = [
      {
        id: "a",
        edits: [{ path: ["items", 0, "text"], from: 4, append: "ing" }],
      },
    ];
    const frame = { order: ["a"], patches };
    expect(applyFrames([], [frame])).toBeNull();
    expect(applyFrames([turn("a", "wrong length")], [frame])).toBeNull();
    const restored = applyFrames(
      [],
      [{ order: ["a"], turns: [turn("a", "Work")] }, frame],
    );
    expect(restored?.turns).toEqual([turn("a", "Working")]);
  });

  it("swaps in changed turns and keeps the rest as they were", () => {
    const a = turn("a", "done");
    const start = [a, turn("b", "Wor")];
    const applied = applyFrames(start, [
      { busy: true, order: ["a", "b"], turns: [turn("b", "Work")] },
      { busy: true, order: ["a", "b"], turns: [turn("b", "Working")] },
    ])!;
    expect(applied.turns[0]).toBe(a);
    expect(applied.turns[1]).toEqual(turn("b", "Working"));
    expect(applied.busy).toBe(true);
  });

  it("keeps the same list when a frame changes nothing", () => {
    const start = [turn("a", "done")];
    expect(
      applyFrames(start, [{ busy: false, order: ["a"], turns: [] }])!.turns,
    ).toBe(start);
  });

  it("asks for a fresh watch when a frame names a turn it never got", () => {
    expect(applyFrames([], [{ order: ["a"], turns: [] }])).toBeNull();
  });

  it("preserves question transitions in a burst, including clears before reused IDs", () => {
    const question = {
      requestId: 4,
      questions: [{ id: "q", prompt: "Which?", multiSelect: false, allowCustom: true, options: [] }],
    };
    expect(applyFrames([], [{ order: [], turns: [] }])!.questions).toEqual([]);
    expect(applyFrames([], [{ order: [], turns: [], question }])!.questions).toEqual([question]);
    expect(
      applyFrames([], [
        { order: [], turns: [], question },
        { order: [], turns: [], question: null },
        { order: [], turns: [], question },
      ])!.questions,
    ).toEqual([question, null, question]);
  });

  it("carries an error until the next good frame", () => {
    expect(
      applyFrames([], [{ error: "Mono is no longer available" }])!.error,
    ).toBe("Mono is no longer available");
  });
  it("takes a machine's approval as it changes, its clear, and leaves it be otherwise", () => {
    const approval = { requestId: 7, title: "Run npm run deploy", kind: "shell" };
    const a = turn("a", "done");
    expect(applyFrames([a], [{ busy: true, approval }])).toMatchObject({ turns: [a], approval });
    expect(applyFrames([a], [{ approval }, { approval: null }])?.approval).toBeNull();
    expect(applyFrames([a], [{ busy: false }])).not.toHaveProperty("approval");
  });

  it("applies usage state transitions without transcript edits and preserves explicit clears", () => {
    const usageLimit = { token: "a", resumeAtReset: false, canResume: false, canAutoResume: true,
      resetsAt: 123456, resetLabel: "Resets tomorrow", limitation: "Keep desktop running" };
    expect(applyFrames([], [{ usageLimit }])!.usageLimit).toEqual(usageLimit);
    expect(applyFrames([], [{}])!.usageLimit).toBeUndefined();
    const armed = { ...usageLimit, token: "b", resumeAtReset: true };
    expect(applyFrames([], [{ usageLimit }, { usageLimit: armed }])!.usageLimit).toEqual(armed);
    expect(applyFrames([], [{ usageLimit: armed }, { usageLimit: null }])!.usageLimit).toBeNull();
  });

  it("propagates orchestration, agentOf, agentRequests, canSteer, and mode frames", () => {
    const orchestration = {
      enabled: true,
      live: true,
      driver: "host" as const,
      agents: [],
      runningCount: 1,
      blockedCount: 0,
      failedCount: 0,
    };
    const agentOf = { sessionId: "lead-1", name: "api", title: "Lead" };
    const agentRequests = [
      {
        sessionId: "agent-1",
        name: "api",
        title: "API",
        kind: "approval" as const,
        approval: { requestId: 3, title: "Run tests", canRemember: true },
      },
    ];
    const applied = applyFrames([], [
      { orchestration, agentOf, agentRequests, canSteer: false, mode: "orchestrator" },
    ])!;
    expect(applied.orchestration).toEqual(orchestration);
    expect(applied.agentOf).toEqual(agentOf);
    expect(applied.agentRequests).toEqual(agentRequests);
    expect(applied.canSteer).toBe(false);
    expect(applied.mode).toBe("orchestrator");

    // Older backends omitting these fields leave them undefined
    const plain = applyFrames([], [{ busy: true }])!;
    expect(plain).not.toHaveProperty("orchestration");
    expect(plain).not.toHaveProperty("agentRequests");
    expect(plain).not.toHaveProperty("canSteer");
    expect(plain).not.toHaveProperty("mode");
  });

});
