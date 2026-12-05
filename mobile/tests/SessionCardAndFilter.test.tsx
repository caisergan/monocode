import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionCard } from "@/features/sessions/SessionCard";
import {
  filterSessions,
  NO_FILTER,
  SessionFilterMenu,
  type SessionFilter,
} from "@/features/sessions/SessionFilterMenu";
import { groupSessionsByAge, sameRow, SessionsPage } from "@/features/sessions/SessionsPage";
import type { SessionSummary } from "@/features/workspace/types";

const runtime = vi.hoisted(() => ({ os: "android" as "android" | "ios" }));

vi.mock("react-native", () => ({
  Platform: { get OS() { return runtime.os; } },
  View: ({
    children,
    style,
  }: {
    children?: ReactNode;
    style?: object | object[];
  }) => {
    const merged = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style;
    return (
      <div
        data-style={merged ? JSON.stringify(merged) : undefined}
        style={merged}
      >
        {children}
      </div>
    );
  },
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? <section>{children}</section> : null,
  Text: ({ children, style }: { children?: ReactNode; style?: object }) => (
    <span style={style}>{children}</span>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
    hitSlop,
  }: {
    children?: ReactNode;
    onPress?: (event?: { stopPropagation?: () => void }) => void;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    hitSlop?: unknown;
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState?.selected}
      data-hitslop={hitSlop ? JSON.stringify(hitSlop) : undefined}
      onClick={(event) => onPress?.(event)}
    >
      {children}
    </button>
  ),
  ActivityIndicator: () => null,
  StyleSheet: {
    absoluteFill: {},
    hairlineWidth: 1,
    create: (styles: unknown) => styles,
  },
}));
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({
  default: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    FlatList: () => null,
  },
  FadeIn: { duration: () => ({ delay: () => ({}) }) },
  FadeOut: { duration: () => ({}) },
  LinearTransition: { duration: () => ({}) },
  interpolate: () => 0,
  useAnimatedStyle: () => ({}),
}));
vi.mock("@expo/ui/swift-ui", () => ({
  Host: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  HStack: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Menu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Picker: ({
    children,
    onSelectionChange,
  }: {
    children?: ReactNode;
    onSelectionChange?: (value: string) => void;
  }) => (
    <div data-picker>
      <button onClick={() => onSelectionChange?.("needsYou")}>
        iOS Needs you
      </button>
      {children}
    </div>
  ),
  Label: ({ title }: { title: string }) => <span>{title}</span>,
  Spacer: () => null,
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: () => ({}),
  contentShape: () => ({}),
  frame: () => ({}),
  pickerStyle: () => ({}),
  shapes: { circle: () => ({}) },
  tag: () => ({}),
}));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("@/features/files/FileSearchBar", () => ({
  SEARCH_BAR: 44,
  FileSearchBar: () => null,
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    sessions: [],
    agentSessions: [],
    edited: (s: SessionSummary) => s,
    rememberSession: vi.fn(),
  }),
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  useSessionLayout: () => ({ pageTop: 0, dockBottom: 0 }),
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/features/sessions/TerminalSpinner", () => ({
  TerminalSpinner: () => <span>*</span>,
}));
vi.mock("@/features/sessions/useArrivals", () => ({
  ARRIVE_MS: 200,
  useArrivals: () => ({ sessions: [], arriving: new Set(), moving: false }),
}));
vi.mock("@/features/sessions/useSessionActions", () => ({
  REMOVE_MS: 200,
  useSessionActions: () => ({
    removing: null,
    closeOpenRow: vi.fn(),
  }),
}));
vi.mock("@/features/sessions/useSessionPages", () => ({
  useSessionPages: () => null,
  visibleSessions: () => [],
}));
vi.mock("@/ui/AnimationsPaused", () => ({
  AnimationsPaused: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@/ui/GradualBlur", () => ({
  GradualBlur: () => <div data-testid="gradual-blur" />,
}));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <span data-icon={name} data-color={color} />
  ),
}));
vi.mock("@/ui/Shimmer", () => ({
  Shimmer: ({ children }: { children?: ReactNode }) => (
    <span data-shimmer>{children}</span>
  ),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#EBEBEB",
    inkStrong: "#F4F5F7",
    muted: "#A1A6B2",
    faint: "#737782",
    accent: "#F4F5F7",
    caution: "#F5A524",
    additions: "#00D492",
    deletions: "#FF6467",
    orchFg: "rgba(246, 207, 255, 0.92)",
    orchFill: "rgba(246, 207, 255, 0.11)",
    orchBorder: "rgba(246, 207, 255, 0.28)",
    fill: "rgba(235, 235, 235, 0.06)",
    hairline: "rgba(235, 235, 235, 0.06)",
    inkFill06: "rgba(235, 235, 235, 0.06)",
    selection: "rgba(235, 235, 235, 0.10)",
    stroke: "rgba(235, 235, 235, 0.08)",
    sheet: "#121318",
    surfaceRaised: "#1A1C22",
    background: "#07080A",
  };
  return {
    radii: { card: 20, row: 12, pill: 999 },
    useColors: () => colors,
    themedStyles: (build: (c: typeof colors) => object) => () => build(colors),
    withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const baseSession = (extra: Partial<SessionSummary> = {}): SessionSummary => ({
  id: "s1",
  projectId: "p1",
  title: "Ship mobile orchestration",
  harness: "claude",
  model: "claude:opus",
  modelName: "Opus",
  branch: "main",
  updatedAt: Date.now(),
  ...extra,
});

describe("SessionCard waiting, lead badges, and sameRow", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    runtime.os = "android";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("renders waiting approval and question with caution labels instead of Working...", () => {
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({ busy: true, waiting: "approval" })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("Needs approval");
    expect(host.textContent).not.toContain("Working...");
    const cautionPillEl = [...host.querySelectorAll<HTMLElement>("[data-style]")].find(
      (el) => (el.dataset.style ?? "").includes("#F5A524/0.14"),
    );
    expect(cautionPillEl).toBeTruthy();
    expect(cautionPillEl?.dataset.style).toContain("#F5A524/0.32");
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Ship mobile orchestration, Needs approval",
    );

    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({ busy: true, waiting: "question" })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("Needs answer");
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Ship mobile orchestration, Needs answer",
    );
  });

  it("shows inline orchestration indicator with share icon, triggers onOpenAgents without opening row, and shows parent context on child agents", () => {
    const onPress = vi.fn();
    const onOpenAgents = vi.fn();
    const lead = baseSession({
      busy: true,
      orchestration: {
        enabled: true,
        live: true,
        agents: [
          {
            sessionId: "a1",
            name: "api",
            title: "API",
            harness: "codex",
            status: "running",
          },
          {
            sessionId: "a2",
            name: "ui",
            title: "UI",
            harness: "claude",
            status: "blocked",
            waiting: "approval",
          },
        ],
        runningCount: 1,
        blockedCount: 1,
        failedCount: 0,
      },
    });
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={lead}
          onPress={onPress}
          onOpenAgents={onOpenAgents}
        />,
      ),
    );
    expect(host.textContent).toContain("2 agents");
    expect(host.textContent).toContain("1 needs you");
    // Child blocked state takes priority over lead busy ("Working...").
    expect(host.textContent).not.toContain("Working...");
    expect(host.querySelector('[data-icon="share"]')).not.toBeNull();
    expect(host.querySelector('[data-icon="layers"]')).toBeNull();
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Ship mobile orchestration, 2 agents, 1 needs you",
    );

    const openAgentsBtn = [...host.querySelectorAll("button")].find((el) =>
      el.getAttribute("aria-label")?.startsWith("Open agents"),
    )!;
    expect(openAgentsBtn.dataset.hitslop).toBe(
      JSON.stringify({ top: 11, bottom: 11, left: 8, right: 8 }),
    );
    act(() => openAgentsBtn.click());
    expect(onOpenAgents).toHaveBeenCalledOnce();
    expect(onPress).not.toHaveBeenCalled();

    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({
            id: "a1",
            title: "Build REST routes",
            agentOf: { sessionId: "s1", name: "api", title: "Ship mobile orchestration" },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("Agent api · Ship mobile orchestration");
    expect(host.querySelector('[data-icon="share"]')).not.toBeNull();
    expect(host.querySelector('[data-icon="layers"]')).toBeNull();
  });

  it("keeps persistent inline orchestration count on settled/closed leads and obeys top-right status priority", () => {
    // 1) Lead waiting beats child blocked and lead busy
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({
            busy: true,
            waiting: "question",
            orchestration: {
              enabled: true,
              live: true,
              agents: [
                { sessionId: "a1", name: "api", title: "API", harness: "claude", status: "blocked", waiting: "approval" },
              ],
              runningCount: 0,
              blockedCount: 1,
              failedCount: 0,
            },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("Needs answer");
    expect(host.textContent).not.toContain("1 needs you");
    expect(host.textContent).not.toContain("Working...");

    // 2) Lead busy beats child running
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({
            busy: true,
            orchestration: {
              enabled: true,
              live: true,
              agents: [
                { sessionId: "a1", name: "api", title: "API", harness: "claude", status: "running" },
              ],
              runningCount: 1,
              blockedCount: 0,
              failedCount: 0,
            },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("Working...");
    expect(host.querySelector("[data-shimmer]")?.textContent).toBe("Working...");
    expect(host.textContent).not.toContain("1 working");

    // 3) Lead idle with running child agents shows "N working"
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({
            busy: false,
            orchestration: {
              enabled: true,
              live: true,
              agents: [
                { sessionId: "a1", name: "api", title: "API", harness: "claude", status: "running" },
                { sessionId: "a2", name: "ui", title: "UI", harness: "claude", status: "running" },
              ],
              runningCount: 2,
              blockedCount: 0,
              failedCount: 0,
            },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("2 working");
    expect(host.textContent).not.toContain("Working...");
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Ship mobile orchestration, 2 agents, 2 working",
    );

    // 4) Settled/closed historical orchestrated lead still shows branch + [share] 3 agents + relative time
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({
            busy: false,
            branch: "feat/orchestration",
            updatedAt: Date.now() - 5 * 60_000,
            orchestration: {
              enabled: true,
              live: false,
              agents: [
                { sessionId: "a1", name: "a", title: "A", harness: "claude", status: "closed", outcome: "completed" },
                { sessionId: "a2", name: "b", title: "B", harness: "claude", status: "closed", outcome: "completed" },
                { sessionId: "a3", name: "c", title: "C", harness: "claude", status: "closed", outcome: "completed" },
              ],
              runningCount: 0,
              blockedCount: 0,
              failedCount: 0,
            },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("feat/orchestration");
    expect(host.textContent).toContain("3 agents");
    expect(host.textContent).toContain("5m");
    expect(host.textContent).not.toContain("Working...");
    expect(host.querySelector('[data-icon="share"]')).not.toBeNull();
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Ship mobile orchestration, 3 agents",
    );
  });

  it("renders a trailing share icon on compact orchestrated rows", () => {
    act(() =>
      root.render(
        <SessionCard
          session={baseSession({
            busy: false,
            orchestration: {
              enabled: true,
              live: false,
              agents: [
                { sessionId: "a1", name: "a", title: "A", harness: "claude", status: "closed", outcome: "completed" },
              ],
              runningCount: 0,
              blockedCount: 0,
              failedCount: 0,
            },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.querySelector('[data-icon="share"]')).not.toBeNull();
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Ship mobile orchestration, 1 agent",
    );

    act(() =>
      root.render(
        <SessionCard
          session={baseSession({ busy: false })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.querySelector('[data-icon="share"]')).toBeNull();
  });

  it("invalidates sameRow when only waiting or orchestration changes", () => {
    const a = baseSession({ busy: true });
    const b = baseSession({ busy: true, waiting: "approval" });
    expect(sameRow(a, { ...a })).toBe(true);
    expect(sameRow(a, b)).toBe(false);

    const lead1 = baseSession({
      orchestration: {
        enabled: true,
        live: true,
        agents: [],
        runningCount: 1,
        blockedCount: 0,
        failedCount: 0,
      },
    });
    const lead2 = baseSession({
      orchestration: {
        enabled: true,
        live: true,
        agents: [],
        runningCount: 1,
        blockedCount: 1,
        failedCount: 0,
      },
    });
    expect(sameRow(lead1, lead2)).toBe(false);

    const diff1 = baseSession({
      sessionDiffTotals: { files: 2, additions: 10, deletions: 4 },
    });
    const diff2 = baseSession({
      sessionDiffTotals: { files: 2, additions: 15, deletions: 4 },
    });
    expect(sameRow(diff1, { ...diff1 })).toBe(true);
    expect(sameRow(diff1, diff2)).toBe(false);
  });

  it("renders optional 3-line SessionCard diffstat (+add -del) and omits when absent or zero", () => {
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({
            branch: "feat/obsidian",
            modelName: "Claude Opus 5",
            sessionDiffTotals: { files: 4, additions: 478, deletions: 2 },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("Claude Opus 5");
    expect(host.textContent).toContain("Ship mobile orchestration");
    expect(host.textContent).toContain("feat/obsidian");
    expect(host.textContent).toContain("+478");
    expect(host.textContent).toContain("-2");

    // Zero or absent diff totals hide cleanly (graceful older-host fallback).
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={baseSession({
            sessionDiffTotals: { files: 0, additions: 0, deletions: 0 },
          })}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).not.toContain("+0");
    expect(host.textContent).not.toContain("-0");
  });

  it("groups sessions in strict Active / Today / Yesterday / Last 7 days / Older order", () => {
    const now = new Date(2026, 4, 15, 14, 0, 0).getTime();
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;

    const older = baseSession({ id: "older", updatedAt: now - 14 * day });
    const week = baseSession({ id: "week", updatedAt: now - 4 * day });
    const yesterday = baseSession({ id: "yesterday", updatedAt: now - day });
    const today1 = baseSession({ id: "today-1", updatedAt: now - 2 * hour });
    const today2 = baseSession({ id: "today-2", updatedAt: now - 4 * hour });
    const liveOld = baseSession({ id: "live-old", busy: true, updatedAt: now - 10 * day });
    const waitingOld = baseSession({
      id: "waiting-old",
      waiting: "approval",
      updatedAt: now - 8 * day,
    });

    const grouped = groupSessionsByAge(
      [older, week, yesterday, today1, today2, liveOld, waitingOld],
      now,
    );

    expect(
      grouped.map((entry) =>
        entry.kind === "header"
          ? `H:${entry.label}`
          : `S:${entry.id}:${entry.showDivider ? "div" : "end"}`,
      ),
    ).toEqual([
      "H:Active",
      "S:live-old:div",
      "S:waiting-old:end",
      "H:Today",
      "S:today-1:div",
      "S:today-2:end",
      "H:Yesterday",
      "S:yesterday:end",
      "H:Last 7 days",
      "S:week:end",
      "H:Older",
      "S:older:end",
    ]);

    // Empty groups are omitted cleanly.
    const onlyToday = groupSessionsByAge([today1], now);
    expect(onlyToday.map((e) => (e.kind === "header" ? e.label : e.id))).toEqual([
      "Today",
      "today-1",
    ]);
    expect(groupSessionsByAge([], now)).toEqual([]);
  });

  it("mounts GradualBlur on SessionsPage only when active is true", () => {
    act(() =>
      root.render(
        <SessionsPage projectId="p1" active onOpen={vi.fn()} />,
      ),
    );
    expect(host.querySelector('[data-testid="gradual-blur"]')).not.toBeNull();

    act(() =>
      root.render(
        <SessionsPage projectId="p1" active={false} onOpen={vi.fn()} />,
      ),
    );
    expect(host.querySelector('[data-testid="gradual-blur"]')).toBeNull();
  });
});

describe("SessionFilterMenu Needs you filter", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("filters waiting sessions and leads with blocked child agents under Needs you", () => {
    const idle = baseSession({ id: "idle" });
    const working = baseSession({ id: "working", busy: true });
    const waiting = baseSession({ id: "waiting", waiting: "question" });
    const blockedLead = baseSession({
      id: "lead",
      orchestration: {
        enabled: true,
        live: true,
        agents: [],
        runningCount: 0,
        blockedCount: 1,
        failedCount: 0,
      },
    });
    const all = [idle, working, waiting, blockedLead];

    expect(filterSessions(all, NO_FILTER).map((s) => s.id)).toEqual([
      "idle",
      "working",
      "waiting",
      "lead",
    ]);
    expect(
      filterSessions(all, { status: "needsYou", harness: null }).map((s) => s.id),
    ).toEqual(["waiting", "lead"]);
    expect(
      filterSessions(all, { status: "working", harness: null }).map((s) => s.id),
    ).toEqual(["working", "waiting", "lead"]);
  });

  it("exposes Needs you in both Android ChoiceMenu and iOS SwiftUI Menu", () => {
    const onChange = vi.fn<(next: SessionFilter) => void>();
    runtime.os = "android";
    act(() =>
      root.render(
        <SessionFilterMenu
          value={NO_FILTER}
          onChange={onChange}
          harnesses={["claude"]}
        />,
      ),
    );
    const trigger = host.querySelector("button[aria-label='Filter sessions']") as HTMLButtonElement;
    act(() => trigger.click());
    const needsYouAndroid = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Needs you",
    )!;
    act(() => needsYouAndroid.click());
    expect(onChange).toHaveBeenCalledWith({ status: "needsYou", harness: null });

    onChange.mockClear();
    runtime.os = "ios";
    act(() =>
      root.render(
        <SessionFilterMenu
          value={NO_FILTER}
          onChange={onChange}
          harnesses={["claude"]}
        />,
      ),
    );
    expect(host.textContent).toContain("Needs you");
    const iosSelect = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "iOS Needs you",
    )!;
    act(() => iosSelect.click());
    expect(onChange).toHaveBeenCalledWith({ status: "needsYou", harness: null });
  });

  it("labels the status reset choice All chats when isChats is true and All sessions otherwise", () => {
    const onChange = vi.fn<(next: SessionFilter) => void>();

    // Android Chats menu
    runtime.os = "android";
    act(() =>
      root.render(
        <SessionFilterMenu
          value={{ status: "working", harness: null }}
          onChange={onChange}
          harnesses={["claude"]}
          isChats
        />,
      ),
    );
    const chatsTrigger = host.querySelector(
      "button[aria-label='Filter chats, on']",
    ) as HTMLButtonElement;
    expect(chatsTrigger).not.toBeNull();
    act(() => chatsTrigger.click());
    const allChatsBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "All chats",
    )!;
    expect(allChatsBtn).not.toBeUndefined();
    expect(host.textContent).not.toContain("All sessions");
    act(() => allChatsBtn.click());
    expect(onChange).toHaveBeenCalledWith({ status: "all", harness: null });

    // iOS Chats menu
    runtime.os = "ios";
    act(() =>
      root.render(
        <SessionFilterMenu
          value={NO_FILTER}
          onChange={onChange}
          harnesses={["claude"]}
          isChats
        />,
      ),
    );
    expect(host.textContent).toContain("All chats");
    expect(host.textContent).not.toContain("All sessions");

    // Regular project menu keeps "All sessions"
    act(() =>
      root.render(
        <SessionFilterMenu
          value={NO_FILTER}
          onChange={onChange}
          harnesses={["claude"]}
        />,
      ),
    );
    expect(host.textContent).toContain("All sessions");
    expect(host.textContent).not.toContain("All chats");
  });
});
