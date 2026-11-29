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
import { sameRow } from "@/features/sessions/SessionsPage";
import type { SessionSummary } from "@/features/workspace/types";

const runtime = vi.hoisted(() => ({ os: "android" as "android" | "ios" }));

vi.mock("react-native", () => ({
  Platform: { get OS() { return runtime.os; } },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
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
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState?.selected}
      onClick={onPress}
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
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#fff",
    muted: "#888",
    faint: "#555",
    accent: "#4c9ef5",
    caution: "#fbbf24",
    deletions: "#f87171",
    fill: "#222",
    selection: "#333",
    stroke: "#444",
    sheet: "#181818",
    surfaceRaised: "#2a2a2a",
    background: "#131313",
  };
  return {
    radii: { card: 22, row: 12, pill: 999 },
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

  it("shows lead orchestration badges, triggers onOpenAgents, and shows parent context on child agents", () => {
    const onOpenAgents = vi.fn();
    const lead = baseSession({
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
          onPress={vi.fn()}
          onOpenAgents={onOpenAgents}
        />,
      ),
    );
    expect(host.textContent).toContain("2 agents");
    expect(host.textContent).toContain("1 needs you");
    const openAgentsBtn = [...host.querySelectorAll("button")].find((el) =>
      el.getAttribute("aria-label")?.startsWith("Open agents"),
    )!;
    act(() => openAgentsBtn.click());
    expect(onOpenAgents).toHaveBeenCalledOnce();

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
});
