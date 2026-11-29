import { describe, expect, it } from "vitest";

import {
  agentStatusLabel,
  collectAgentSessions,
  filterTopLevelSessions,
  isChildAgent,
  isSessionLive,
  leadAgentCountLabel,
  leadBlockedLabel,
  leadRollup,
  orchestrationDriverLabel,
  resolveSession,
  sameOrchestration,
  searchSessionsWithAgents,
  sessionNeedsYou,
  waitingLabel,
} from "@/features/sessions/agents";
import type {
  AgentEntry,
  OrchestrationInfo,
  SessionSummary,
} from "@/features/workspace/types";

const makeSession = (
  id: string,
  extra: Partial<SessionSummary> = {},
): SessionSummary => ({
  id,
  projectId: "proj-1",
  title: `Session ${id}`,
  harness: "claude",
  model: "claude:opus",
  branch: "main",
  updatedAt: 100,
  ...extra,
});

const makeAgent = (
  name: string,
  status: AgentEntry["status"],
  extra: Partial<AgentEntry> = {},
): AgentEntry => ({
  sessionId: `agent-${name}`,
  name,
  title: `Work on ${name}`,
  harness: "codex",
  status,
  ...extra,
});

describe("agents helpers", () => {
  it("defensively filters child agents out of top-level lists and merges/dedupes agentSessions", () => {
    const lead = makeSession("lead-1", { title: "Ship feature" });
    const mixedChild = makeSession("child-1", {
      title: "Old API",
      updatedAt: 100,
      agentOf: { sessionId: "lead-1", name: "api" },
    });
    const fresherChild = makeSession("child-1", {
      title: "Updated API",
      updatedAt: 200,
      agentOf: { sessionId: "lead-1", name: "api" },
    });
    const secondChild = makeSession("child-2", {
      title: "UI",
      updatedAt: 150,
      agentOf: { sessionId: "lead-1", name: "ui" },
    });

    expect(isChildAgent(lead)).toBe(false);
    expect(isChildAgent(mixedChild)).toBe(true);
    expect(filterTopLevelSessions([lead, mixedChild]).map((s) => s.id)).toEqual([
      "lead-1",
    ]);

    const collected = collectAgentSessions(
      [lead, mixedChild],
      [fresherChild, secondChild],
    );
    expect(collected.map((s) => [s.id, s.title])).toEqual([
      ["child-1", "Updated API"],
      ["child-2", "UI"],
    ]);
  });

  it("computes lead rollup counts for open, running, blocked, failed, and past agents", () => {
    const orch: OrchestrationInfo = {
      enabled: true,
      live: true,
      driver: "host",
      runningCount: 1,
      blockedCount: 1,
      failedCount: 1,
      agents: [
        makeAgent("api", "running"),
        makeAgent("ui", "blocked", { waiting: "approval" }),
        makeAgent("tests", "failed"),
        makeAgent("docs", "completed"),
        makeAgent("legacy", "closed", { outcome: "completed" }),
        makeAgent("old-fail", "closed", { outcome: "failed" }),
      ],
    };

    const rollup = leadRollup(orch);
    expect(rollup.open).toBe(4);
    expect(rollup.past).toBe(2);
    expect(rollup.running).toBe(1);
    expect(rollup.blocked).toBe(1);
    expect(rollup.failed).toBe(1);
    expect(rollup.total).toBe(6);
    expect(rollup.openAgents.map((a) => a.name)).toEqual([
      "api",
      "ui",
      "tests",
      "docs",
    ]);
    expect(rollup.pastAgents.map((a) => a.name)).toEqual([
      "legacy",
      "old-fail",
    ]);
  });

  it("keeps leads live while any agent is running or blocked, and handles older payloads", () => {
    const plainIdle = makeSession("s1");
    expect(isSessionLive(plainIdle)).toBe(false);
    expect(sessionNeedsYou(plainIdle)).toBe(false);

    const waitingSession = makeSession("s2", { waiting: "question" });
    expect(isSessionLive(waitingSession)).toBe(true);
    expect(sessionNeedsYou(waitingSession)).toBe(true);

    const leadWithRunningAgent = makeSession("lead-run", {
      busy: false,
      orchestration: {
        enabled: true,
        live: false,
        agents: [makeAgent("api", "running")],
        runningCount: 1,
        blockedCount: 0,
        failedCount: 0,
      },
    });
    expect(isSessionLive(leadWithRunningAgent)).toBe(true);
    expect(sessionNeedsYou(leadWithRunningAgent)).toBe(false);

    const leadWithBlockedAgent = makeSession("lead-blocked", {
      busy: false,
      orchestration: {
        enabled: true,
        live: false,
        agents: [makeAgent("ui", "blocked", { waiting: "approval" })],
        runningCount: 0,
        blockedCount: 1,
        failedCount: 0,
      },
    });
    expect(isSessionLive(leadWithBlockedAgent)).toBe(true);
    expect(sessionNeedsYou(leadWithBlockedAgent)).toBe(true);

    const finishedLead = makeSession("lead-done", {
      busy: false,
      orchestration: {
        enabled: true,
        live: false,
        agents: [makeAgent("api", "completed")],
        runningCount: 0,
        blockedCount: 0,
        failedCount: 0,
      },
    });
    expect(isSessionLive(finishedLead)).toBe(false);
    expect(sessionNeedsYou(finishedLead)).toBe(false);
  });

  it("keeps child agents out of empty search, but finds and tags them with parent lead context when searching", () => {
    const lead = makeSession("lead-1", { title: "Auth refactor" });
    const child = makeSession("child-1", {
      title: "Migrate OAuth tokens",
      agentOf: { sessionId: "lead-1", name: "oauth-worker" },
    });

    expect(searchSessionsWithAgents([lead, child], [child], "").map((s) => s.id)).toEqual([
      "lead-1",
    ]);

    const byName = searchSessionsWithAgents([lead], [child], "oauth-worker");
    expect(byName).toHaveLength(1);
    expect(byName[0].id).toBe("child-1");
    expect(byName[0].agentOf?.title).toBe("Auth refactor");

    const byParentTitle = searchSessionsWithAgents([lead], [child], "Auth refactor");
    expect(byParentTitle.map((s) => s.id)).toEqual(["lead-1", "child-1"]);
  });

  it("resolves regular sessions and child agents cleanly and formats labels", () => {
    const lead = makeSession("lead-1", { title: "Payments" });
    const child = makeSession("child-1", {
      title: "Stripe webhooks",
      agentOf: { sessionId: "lead-1", name: "stripe" },
    });

    expect(resolveSession("lead-1", [lead], [child])?.title).toBe("Payments");
    expect(resolveSession("child-1", [lead], [child])?.agentOf?.title).toBe(
      "Payments",
    );
    expect(resolveSession("missing", [lead], [child])).toBeUndefined();

    expect(waitingLabel("approval")).toBe("Needs approval");
    expect(waitingLabel("question")).toBe("Needs answer");
    expect(waitingLabel(undefined)).toBeNull();

    expect(orchestrationDriverLabel("host")).toBe("Autonomous on host");
    expect(orchestrationDriverLabel("desktop")).toBe("Driven by desktop");
    expect(orchestrationDriverLabel("offline")).toBe("Desktop offline");
    expect(orchestrationDriverLabel(undefined)).toBeNull();

    expect(agentStatusLabel(makeAgent("a", "running"))).toBe("Working");
    expect(agentStatusLabel(makeAgent("a", "blocked", { waiting: "approval" }))).toBe("Needs approval");
    expect(agentStatusLabel(makeAgent("a", "blocked", { waiting: "question" }))).toBe("Needs answer");
    expect(agentStatusLabel(makeAgent("a", "blocked"))).toBe("Needs input");
    expect(agentStatusLabel(makeAgent("a", "queued"))).toBe("Queued");
    expect(agentStatusLabel(makeAgent("a", "completed"))).toBe("Done");
    expect(agentStatusLabel(makeAgent("a", "failed"))).toBe("Failed");
    expect(agentStatusLabel(makeAgent("a", "stopped"))).toBe("Stopped");
    expect(agentStatusLabel(makeAgent("a", "closed", { outcome: "completed" }))).toBe("Done");
    expect(agentStatusLabel(makeAgent("a", "closed", { outcome: "failed" }))).toBe("Failed");
    expect(agentStatusLabel(makeAgent("a", "closed", { outcome: "stopped" }))).toBe("Stopped");
    expect(agentStatusLabel(makeAgent("a", "closed"))).toBe("Closed");

    const orch: OrchestrationInfo = {
      enabled: true,
      live: true,
      agents: [makeAgent("a", "running"), makeAgent("b", "blocked")],
      runningCount: 1,
      blockedCount: 1,
      failedCount: 0,
    };
    expect(leadAgentCountLabel(orch)).toBe("2 agents");
    expect(leadBlockedLabel(orch)).toBe("1 needs you");
    expect(sameOrchestration(orch, { ...orch })).toBe(true);
    expect(sameOrchestration(orch, { ...orch, blockedCount: 2 })).toBe(false);
  });
});
