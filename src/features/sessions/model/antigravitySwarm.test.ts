import { describe, expect, it } from "vitest";
import { parseAntigravitySwarm, formatModelLabel } from "./antigravitySwarm";
import {
  isSwarmActive,
  stopSwarmState,
  swarmProgress,
  swarmTokenTotals,
} from "./swarm";
import { consumeSwarmCommand } from "./swarmCommand";
import { applyHarnessEvent } from "../../../integrations/harness/core/apply";
import { isNativeCommandPrompt } from "../../skills/model/skills";
import type { Session } from "./session";

describe("antigravity swarm parser & state transitions", () => {
  it("parses real agy swarm.json, plan.json, members.json, board.jsonl, and worker transcripts", () => {
    const state = parseAntigravitySwarm(
      {
        swarmJson: JSON.stringify({
          version: 1,
          backend: "local",
          swarm_id: "ec9ae601-9f4c-40a4-94d7-94d3d48eb146",
          created_at: "2026-11-29T01:33:56Z",
        }),
        planJson: JSON.stringify({
          goal: {
            title: "Tabs vs Spaces Mini-Debate",
            line: "Two workers debate tabs vs spaces in two short rounds.",
          },
          tasks: {
            pro: "Argue for tabs",
            con: "Argue for spaces",
          },
          threads: [
            {
              id: "t-debate",
              title: "Tabs vs spaces debate",
              tasks: ["pro", "con"],
            },
          ],
        }),
        membersJson: JSON.stringify({
          title: "Tabs vs Spaces Mini-Debate",
          members: {
            coordinator: {
              conversation_id: "ec9ae601",
              role: "coordinator",
              phase: "RUNNING",
              wake_mode: "mentions",
              killed: false,
              model: "gemini-4-neon-medium",
              workspace_mode: "inherit",
            },
            pro: {
              conversation_id: "61a5768c",
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
              killed: false,
              model: "gemini-3.8-flash-low",
              workspace_mode: "share",
            },
            con: {
              conversation_id: "2c02a49e",
              role: "worker",
              phase: "KILLED",
              wake_mode: "working",
              killed: true,
              model: "gemini-3.8-flash-low",
              workspace_mode: "inherit",
            },
          },
        }),
        boardJsonl: [
          JSON.stringify({
            seq: 1,
            agent: "coordinator",
            text: "@pro Argue FOR tabs.",
            time: "2026-11-29 04:33:57",
            kind: "brief",
          }),
          JSON.stringify({
            seq: 2,
            agent: "con",
            text: "@coordinator [done] Spaces win.",
            time: "2026-11-29 04:34:07",
          }),
        ].join("\n"),
        subagentStates: {
          con: "SUBAGENT_STATE_KILLED",
        },
        memberTranscripts: {
          pro: [
            JSON.stringify({
              step_index: 1,
              type: "SYSTEM_MESSAGE",
              created_at: "2026-11-29T01:33:58Z",
              content:
                "You have just started. Your assignment (recorded on the board as #1):\n\nArgue for tabs cleanly.\n</SYSTEM_MESSAGE>",
            }),
            JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              created_at: "2026-11-29T01:34:00Z",
              model: "gemini-3.8-flash-low",
              input_tokens: 12000,
              cache_read_tokens: 4000,
              output_tokens: 320,
              tool_calls: [{ name: "post_message", args: { text: "@con Tabs." } }],
            }),
            JSON.stringify({
              step_index: 3,
              type: "GENERIC",
              status: "DONE",
              content: '{"status":"posted"}',
            }),
          ].join("\n"),
        },
      },
      "fallback",
      true,
    );

    expect(state).not.toBeNull();
    expect(state!.title).toBe("Tabs vs Spaces Mini-Debate");
    expect(state!.status).toBe("working");
    expect(swarmProgress(state!)).toEqual({ done: 1, total: 2, percent: 50 });
    expect(swarmTokenTotals(state!)).toEqual({
      uncached: 12000,
      cacheRead: 4000,
      output: 320,
    });

    const pro = state!.members.find((m) => m.name === "pro")!;
    expect(pro.state).toBe("working");
    expect(pro.workspace).toBe("share");
    expect(pro.model).toBe("Gemini 3.8 Flash (Low)");
    expect(pro.runBlock.agentRun?.prompt).toBe("Argue for tabs cleanly.");
    expect(pro.runBlock.agentRun?.steps).toHaveLength(1);
    expect(pro.runBlock.agentRun?.steps[0].status).toBe("completed");

    const stopped = stopSwarmState(state!, 1_700_000_000_000);
    expect(isSwarmActive(state!)).toBe(true);
    expect(isSwarmActive(stopped)).toBe(false);
    expect(stopped.status).toBe("stopped");
    expect(stopped.members.find((m) => m.name === "pro")?.state).toBe("stopped");
    expect(stopped.members.find((m) => m.name === "con")?.state).toBe("retired");
    expect(stopped.posts.at(-1)?.body).toContain("[stopped]");

    // Empty workstreams report 0% while working and 100% only once done.
    expect(swarmProgress({ ...state!, workstreams: [], status: "working" })).toEqual({
      done: 0,
      total: 0,
      percent: 0,
    });
    expect(swarmProgress({ ...state!, workstreams: [], status: "done" })).toEqual({
      done: 0,
      total: 0,
      percent: 100,
    });
  });

  it("applies swarm.updated harness events and tracks unread posts", () => {
    const base: Session = {
      id: "s1",
      title: "Test",
      harness: "antigravity",
      model: "gemini-4-neon",
      cwd: "/tmp",
      runtimeMode: "auto",
      createdAt: 1,
      updatedAt: 1,
      busy: true,
      blocks: [],
    };
    const swarm = parseAntigravitySwarm(
      {
        swarmJson: JSON.stringify({ swarm_id: "s1", created_at: "2026-11-29T01:33:56Z" }),
        membersJson: JSON.stringify({ title: "Demo", members: {} }),
        boardJsonl: JSON.stringify({ seq: 1, agent: "coordinator", text: "hi", time: "2026-11-29 04:33:57" }),
        subagentStates: {},
        memberTranscripts: {},
      },
      "s1",
      true,
    )!;
    const next = applyHarnessEvent(base, { type: "swarm.updated", swarm });
    expect(next.swarm?.title).toBe("Demo");
    expect(next.swarm?.unreadPosts).toBe(1);
  });

  it("matches leading /swarm commands and formats model labels", () => {
    expect(consumeSwarmCommand("/swarm Refactor auth")).toEqual({
      swarm: true,
      text: "Refactor auth",
    });
    expect(consumeSwarmCommand("  /SWARM  ")).toEqual({
      swarm: true,
      text: "",
    });
    expect(consumeSwarmCommand("/swarming foo")).toEqual({
      swarm: false,
      text: "/swarming foo",
    });
    expect(
      isNativeCommandPrompt("/swarm Spawn @backend and @frontend", {
        harness: "antigravity",
        cwd: "/tmp",
      }),
    ).toBe(true);
    expect(
      isNativeCommandPrompt("Explain how auth works", {
        harness: "antigravity",
        cwd: "/tmp",
      }),
    ).toBe(false);
    expect(
      isNativeCommandPrompt("/swarm Spawn workers", {
        harness: "claude",
        cwd: "/tmp",
      }),
    ).toBe(false);
    expect(formatModelLabel("gemini-4-neon-medium")).toBe("Gemini 4 Neon (Medium)");
  });
});
