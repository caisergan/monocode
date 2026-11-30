import { describe, expect, it } from "vitest";

import {
  agentCanStop,
  agentIsWorking,
  agentNeedsYou,
  agentStatusLabel,
  collectAgentSessions,
  filterTopLevelSessions,
  isChildAgent,
  isLeadOrchestrated,
  isSessionLive,
  leadAgentCountLabel,
  leadBlockedLabel,
  leadRollup,
  leadWorkingLabel,
  orchestrationDriverLabel,
  resolveSession,
  sameOrchestration,
  searchSessionsWithAgents,
  sessionNeedsYou,
  sortAgentsByPriority,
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
    expect(orchestrationDriverLabel("offline")).toBe("Host offline");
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
    expect(leadWorkingLabel(orch)).toBe("1 working");
    expect(sameOrchestration(orch, { ...orch })).toBe(true);
    expect(sameOrchestration(orch, { ...orch, blockedCount: 2 })).toBe(false);
  });

  it("evaluates orchestration predicates and stop capabilities accurately", () => {
    expect(isLeadOrchestrated(null)).toBe(false);
    expect(isLeadOrchestrated(undefined)).toBe(false);
    expect(
      isLeadOrchestrated({
        enabled: false,
        live: false,
        agents: [],
        runningCount: 0,
        blockedCount: 0,
        failedCount: 0,
      }),
    ).toBe(false);
    expect(
      isLeadOrchestrated({
        enabled: true,
        live: false,
        agents: [],
        runningCount: 0,
        blockedCount: 0,
        failedCount: 0,
      }),
    ).toBe(true);
    expect(
      isLeadOrchestrated({
        enabled: false,
        live: false,
        agents: [makeAgent("api", "completed")],
        runningCount: 0,
        blockedCount: 0,
        failedCount: 0,
      }),
    ).toBe(true);

    expect(leadWorkingLabel(null)).toBeNull();
    expect(
      leadWorkingLabel({
        enabled: true,
        live: false,
        agents: [makeAgent("api", "completed")],
        runningCount: 0,
        blockedCount: 0,
        failedCount: 0,
      }),
    ).toBeNull();
    expect(
      leadWorkingLabel({
        enabled: true,
        live: true,
        agents: [makeAgent("a", "running"), makeAgent("b", "running")],
        runningCount: 2,
        blockedCount: 0,
        failedCount: 0,
      }),
    ).toBe("2 working");

    expect(agentNeedsYou(makeAgent("a", "blocked"))).toBe(true);
    expect(agentNeedsYou(makeAgent("a", "running", { waiting: "approval" }))).toBe(true);
    expect(agentNeedsYou(makeAgent("a", "closed", { waiting: "approval" }))).toBe(false);
    expect(agentNeedsYou(makeAgent("a", "running"))).toBe(false);
    expect(agentNeedsYou(makeAgent("a", "queued"))).toBe(false);

    expect(agentIsWorking(makeAgent("a", "running"))).toBe(true);
    expect(agentIsWorking(makeAgent("a", "queued"))).toBe(true);
    expect(agentIsWorking(makeAgent("a", "blocked"))).toBe(false);
    expect(agentIsWorking(makeAgent("a", "completed"))).toBe(false);

    expect(agentCanStop(makeAgent("a", "running"))).toBe(true);
    expect(agentCanStop(makeAgent("a", "queued"))).toBe(true);
    expect(agentCanStop(makeAgent("a", "blocked"))).toBe(true);
    expect(agentCanStop(makeAgent("a", "completed"))).toBe(false);
    expect(agentCanStop(makeAgent("a", "failed"))).toBe(false);
    expect(agentCanStop(makeAgent("a", "stopped"))).toBe(false);
    expect(agentCanStop(makeAgent("a", "closed"))).toBe(false);
  });

  it("sorts agents by priority without mutating input and breaks ties by newest updatedAt then original order", () => {
    const input: AgentEntry[] = [
      makeAgent("past-1", "closed", { outcome: "completed", updatedAt: 500 }),
      makeAgent("done-old", "completed", { updatedAt: 100 }),
      makeAgent("done-new", "completed", { updatedAt: 300 }),
      makeAgent("stopped-1", "stopped"),
      makeAgent("failed-1", "failed"),
      makeAgent("queued-1", "queued"),
      makeAgent("run-first", "running"),
      makeAgent("run-second", "running"),
      makeAgent("run-newest", "running", { updatedAt: 900 }),
      makeAgent("blocked-generic", "blocked"),
      makeAgent("q-old", "blocked", { waiting: "question", updatedAt: 200 }),
      makeAgent("q-new", "blocked", { waiting: "question", updatedAt: 400 }),
      makeAgent("appr-1", "blocked", { waiting: "approval", updatedAt: 100 }),
      makeAgent("appr-2", "blocked", { waiting: "approval", updatedAt: 600 }),
    ];
    const snapshot = [...input];

    const sorted = sortAgentsByPriority(input);
    expect(input).toEqual(snapshot);
    expect(sorted.map((a) => a.name)).toEqual([
      "appr-2",
      "appr-1",
      "q-new",
      "q-old",
      "blocked-generic",
      "run-newest",
      "run-first",
      "run-second",
      "queued-1",
      "failed-1",
      "stopped-1",
      "done-new",
      "done-old",
      "past-1",
    ]);
  });
});
