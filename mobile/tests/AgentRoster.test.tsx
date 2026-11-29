import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentRoster } from "@/features/sessions/AgentRoster";
import type { OrchestrationInfo, SessionSummary } from "@/features/workspace/types";

const state = vi.hoisted(() => ({
  connected: true,
  lead: {
    id: "lead-1",
    projectId: "proj-1",
    title: "Implement orchestration",
    harness: "claude",
    model: "claude:opus",
    branch: "main",
    updatedAt: 100,
    busy: true,
  } as SessionSummary,
  stopAgent: vi.fn(async () => {}),
  closeAgent: vi.fn(async () => {}),
  stopLeadAndAgents: vi.fn(async () => {}),
  alert: vi.fn(),
  push: vi.fn(),
  back: vi.fn(),
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  ActivityIndicator: () => <span>loading</span>,
  Alert: { alert: state.alert },
  StyleSheet: { hairlineWidth: 1 },
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  selectionAsync: vi.fn(),
  ImpactFeedbackStyle: { Medium: "medium", Heavy: "heavy" },
}));
vi.mock("expo-router", () => ({
  router: { push: state.push, back: state.back },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ connected: state.connected }),
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    findSession: (id: string | undefined) =>
      id === state.lead.id ? state.lead : undefined,
    stopAgent: state.stopAgent,
    closeAgent: state.closeAgent,
    stopLeadAndAgents: state.stopLeadAndAgents,
  }),
  useConversation: () => ({ busy: true, orchestration: null }),
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  useSessionLayout: () => ({ pageTop: 0 }),
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({
  radii: { card: 22, row: 12, pill: 999 },
  useColors: () => new Proxy({}, { get: () => "#fff" }),
  themedStyles: (build: (c: Record<string, string>) => object) => () =>
    build(new Proxy({}, { get: () => "#fff" })),
  withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const orchestration: OrchestrationInfo = {
  enabled: true,
  live: true,
  driver: "host",
  runningCount: 1,
  blockedCount: 1,
  failedCount: 0,
  agents: [
    {
      sessionId: "agent-api",
      name: "api",
      title: "Implement RPC endpoints",
      harness: "codex",
      modelName: "GPT-5",
      branch: "feat/api",
      status: "running",
    },
    {
      sessionId: "agent-ui",
      name: "ui",
      title: "Build iOS roster",
      harness: "claude",
      modelName: "Opus",
      branch: "feat/ui",
      status: "blocked",
      waiting: "approval",
    },
    {
      sessionId: "agent-old",
      name: "docs",
      title: "Update README",
      harness: "claude",
      status: "closed",
      outcome: "completed",
    },
  ],
};

describe("AgentRoster", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const findButton = (match: string) =>
    [...host.querySelectorAll("button")].find(
      (b) =>
        b.getAttribute("aria-label") === match || b.textContent === match,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    state.connected = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("shows lead header, driver badge, open agents, Stop/Close actions, past agents toggle, and Stop all confirmation", async () => {
    act(() =>
      root.render(
        <AgentRoster
          projectId="proj-1"
          sessionId="lead-1"
          orchestration={orchestration}
        />,
      ),
    );

    expect(host.textContent).toContain("Implement orchestration");
    expect(host.textContent).toContain("Autonomous on host");
    expect(host.textContent).toContain("1 working");
    expect(host.textContent).toContain("1 needs you");
    expect(host.textContent).toContain("api");
    expect(host.textContent).toContain("Working");
    expect(host.textContent).toContain("ui");
    expect(host.textContent).toContain("Needs approval");
    // Past agent hidden until expanded
    expect(host.textContent).toContain("1 past agent");
    expect(host.textContent).not.toContain("Update README");

    // Stop button exists for running agent `api`, not for blocked agent `ui`
    expect(findButton("Stop api")).toBeTruthy();
    expect(findButton("Stop ui")).toBeUndefined();

    await act(async () => findButton("Stop api")!.click());
    expect(state.stopAgent).toHaveBeenCalledWith("lead-1", "api");

    await act(async () => findButton("Close ui")!.click());
    expect(state.closeAgent).toHaveBeenCalledWith("lead-1", "ui");

    // Tapping an open agent row closes sheet and opens child agent with leadId
    const apiRow = findButton("api, Working, Implement RPC endpoints")!;
    act(() => apiRow.click());
    expect(state.back).toHaveBeenCalledOnce();
    expect(state.push).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: {
        projectId: "proj-1",
        sessionId: "agent-api",
        leadId: "lead-1",
      },
    });

    // Expand collapsible past agents and open archived transcript
    act(() => findButton("1 past agent")!.click());
    expect(host.textContent).toContain("Update README");
    expect(host.textContent).toContain("Done");
    state.push.mockClear();
    const pastRow = findButton("docs, Done, Update README")!;
    act(() => pastRow.click());
    expect(state.push).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: {
        projectId: "proj-1",
        sessionId: "agent-old",
        leadId: "lead-1",
      },
    });

    // Destructive Stop lead & all agents asks confirmation first
    act(() => findButton("Stop lead and all agents")!.click());
    expect(state.stopLeadAndAgents).not.toHaveBeenCalled();
    const buttons = state.alert.mock.lastCall![2] as {
      text: string;
      onPress?: () => void;
    }[];
    await act(async () => buttons.find((b) => b.text === "Stop all")!.onPress!());
    expect(state.stopLeadAndAgents).toHaveBeenCalledWith("lead-1");
  });
});
