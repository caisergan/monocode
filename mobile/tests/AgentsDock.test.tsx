import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AgentsDock,
  mergeAgentsWithRequests,
  settledOutcomes,
  type AgentsDockProps,
} from "@/features/sessions/AgentsDock";
import type {
  AgentEntry,
  AgentRequest,
  OrchestrationInfo,
} from "@/features/workspace/types";

const mocks = vi.hoisted(() => ({
  connected: true,
  keyboardVisible: false,
  reducedMotion: false,
  approve: vi.fn(async (..._args: unknown[]) => {}),
  answerQuestion: vi.fn(async (..._args: unknown[]) => {}),
  stopAgent: vi.fn(async (_leadId: string, _name: string) => {}),
  closeAgent: vi.fn(async (_leadId: string, _name: string) => {}),
  alert: vi.fn(),
  dismissKeyboard: vi.fn(),
  impactAsync: vi.fn(async () => {}),
  selectionAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
}));

vi.mock("react-native", () => {
  const View = ({
    children,
    style,
  }: {
    children?: ReactNode;
    style?: unknown;
  }) => {
    const flat = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : (style as Record<string, unknown> | undefined) ?? {};
    return (
      <div
        data-opacity={flat.opacity !== undefined ? String(flat.opacity) : undefined}
        data-z={flat.zIndex !== undefined ? String(flat.zIndex) : undefined}
      >
        {children}
      </div>
    );
  };
  return {
    Platform: { OS: "ios", select: (o: { ios?: unknown }) => o.ios },
    View,
    ScrollView: View,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    ActivityIndicator: () => <span data-spinner>loading</span>,
    Modal: ({
      children,
      visible,
    }: {
      children?: ReactNode;
      visible?: boolean;
    }) => (visible ? <div data-modal>{children}</div> : null),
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
    Keyboard: { dismiss: mocks.dismissKeyboard },
    Alert: { alert: mocks.alert },
    StyleSheet: {
      absoluteFill: {},
      hairlineWidth: 1,
      create: (styles: Record<string, unknown>) => styles,
    },
    useWindowDimensions: () => ({ width: 402, height: 874 }),
  };
});

vi.mock("react-native-gesture-handler", () => {
  const makeChain = () => {
    const chain: Record<string, (...args: unknown[]) => unknown> = {};
    for (const method of [
      "activeOffsetY",
      "onStart",
      "onUpdate",
      "onEnd",
    ]) {
      chain[method] = () => chain;
    }
    return chain;
  };
  return {
    GestureHandlerRootView: ({ children }: { children?: ReactNode }) => (
      <div data-gh-root>{children}</div>
    ),
    GestureDetector: ({ children }: { children?: ReactNode }) => (
      <>{children}</>
    ),
    Gesture: {
      Pan: () => makeChain(),
      Native: () => makeChain(),
      Simultaneous: (...gestures: unknown[]) => gestures,
    },
  };
});

vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: (selector: (state: { isVisible: boolean }) => boolean) =>
    selector({ isVisible: mocks.keyboardVisible }),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
    fn(...args),
}));

vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  );
  return {
    default: { View, ScrollView },
    Easing: {
      bezier: () => (v: number) => v,
      inOut: () => (v: number) => v,
      sin: (v: number) => v,
    },
    Extrapolation: { CLAMP: "clamp" },
    ReduceMotion: { System: "system" },
    interpolate: (v: number) => v,
    cancelAnimation: () => {},
    useReducedMotion: () => mocks.reducedMotion,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => {
      try {
        return fn();
      } catch {
        return {};
      }
    },
    useAnimatedScrollHandler: () => () => {},
    useSharedValue: (initial: unknown) =>
      useState(() => {
        let current = initial;
        return {
          get: () => current,
          set: (next: unknown) => {
            current = next;
          },
        };
      })[0],
    withSpring: (
      to: number,
      _config?: unknown,
      callback?: (finished: boolean) => void,
    ) => {
      callback?.(true);
      return to;
    },
    withTiming: (
      to: number,
      _config?: unknown,
      callback?: (finished: boolean) => void,
    ) => {
      callback?.(true);
      return to;
    },
    withSequence: (v: number) => v,
    withRepeat: (v: number) => v,
  };
});

vi.mock("expo-haptics", () => ({
  impactAsync: mocks.impactAsync,
  selectionAsync: mocks.selectionAsync,
  notificationAsync: mocks.notificationAsync,
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning" },
}));

vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ connected: mocks.connected }),
}));

vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    approve: mocks.approve,
    answerQuestion: mocks.answerQuestion,
    stopAgent: mocks.stopAgent,
    closeAgent: mocks.closeAgent,
  }),
}));

vi.mock("@/ui/LiquidView", async () => {
  const { createContext, useEffect, useState } = await import("react");
  return {
    GlassPresence: createContext(null),
    LiquidView: ({
      children,
      onPress,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
    }) =>
      onPress ? (
        <button aria-label={accessibilityLabel} onClick={onPress}>
          {children}
        </button>
      ) : (
        <div data-liquid>{children}</div>
      ),
    usePopStyle: () => ({}),
    useGlassEntrance: (shown: boolean, duration: number) => {
      const [mounted, setMounted] = useState(shown);
      if (shown && !mounted) setMounted(true);
      useEffect(() => {
        if (shown) return;
        const timer = setTimeout(() => setMounted(false), duration);
        return () => clearTimeout(timer);
      }, [shown, duration]);
      return {
        mounted,
        visible: shown,
        presence: { shown, duration: duration / 1000 },
      };
    },
  };
});

vi.mock("@/ui/Collapsible", () => ({
  Collapsible: ({
    open,
    children,
  }: {
    open: boolean;
    children: ReactNode;
  }) => (open ? <div data-collapsible>{children}</div> : null),
}));

vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <span data-icon={name} data-color={color} />
  ),
}));

vi.mock("@/ui/OrbitalRing", () => ({
  OrbitalRing: ({
    size,
    tone,
    active,
  }: {
    size?: number;
    tone?: string;
    active?: boolean;
  }) => (
    <span
      data-orbital-ring
      data-size={size}
      data-tone={tone}
      data-active={String(active)}
    />
  ),
}));

vi.mock("@/ui/SceneFade", () => ({ GLASS_MIN_OPACITY: 0.03 }));

vi.mock("@/ui/theme", () => {
  const colors = new Proxy({} as Record<string, string>, {
    get: (_target, prop) => String(prop),
  });
  return {
    radii: { card: 20, row: 12, pill: 999, panel: 30 },
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    useColors: () => colors,
    themedStyles: (build: (c: typeof colors) => object) => () => build(colors),
    withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
  };
});

vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: ({ harness }: { harness: string }) => (
    <span data-logo={harness} />
  ),
}));

vi.mock("@/features/sessions/TerminalSpinner", () => ({
  TerminalSpinner: () => <span data-terminal-spinner>⠋</span>,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const makeAgent = (
  name: string,
  status: AgentEntry["status"],
  extra: Partial<AgentEntry> = {},
): AgentEntry => ({
  sessionId: `sess-${name}`,
  name,
  title: `Task for ${name}`,
  harness: "claude",
  modelName: "Opus 4.6",
  status,
  ...extra,
});

const makeOrch = (
  agents: AgentEntry[],
  extra: Partial<OrchestrationInfo> = {},
): OrchestrationInfo => ({
  enabled: true,
  live: agents.some(
    (a) => a.status === "running" || a.status === "queued" || a.status === "blocked",
  ),
  driver: "host",
  agents,
  runningCount: agents.filter((a) => a.status === "running").length,
  blockedCount: agents.filter((a) => a.status === "blocked" || !!a.waiting).length,
  failedCount: agents.filter((a) => a.status === "failed").length,
  ...extra,
});

describe("AgentsDock", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const renderDock = (props: Partial<AgentsDockProps> = {}) => {
    const fullProps: AgentsDockProps = {
      leadId: "lead-1",
      orchestration: makeOrch([]),
      requests: [],
      open: false,
      onOpenChange: vi.fn(),
      onOpenAgent: vi.fn(),
      ...props,
    };
    act(() => root.render(<AgentsDock {...fullProps} />));
    return fullProps;
  };

  const findButton = (match: string) =>
    [...host.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === match || b.textContent === match,
    );

  const findButtonContaining = (substring: string) =>
    [...host.querySelectorAll("button")].find(
      (b) =>
        b.getAttribute("aria-label")?.includes(substring) ||
        b.textContent?.includes(substring),
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connected = true;
    mocks.keyboardVisible = false;
    mocks.reducedMotion = false;
    mocks.approve.mockResolvedValue(undefined);
    mocks.answerQuestion.mockResolvedValue(undefined);
    mocks.stopAgent.mockResolvedValue(undefined);
    mocks.closeAgent.mockResolvedValue(undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("renders null when folded with no live agents", () => {
    renderDock({
      orchestration: makeOrch([
        makeAgent("done-1", "completed"),
        makeAgent("old-1", "closed", { outcome: "completed" }),
      ]),
      open: false,
    });
    expect(host.innerHTML).toBe("");
  });

  it("orders folded deck by priority (Needs you before Working), renders up to 2 peeking cards, and opens on tap", () => {
    const onOpenChange = vi.fn();
    const orch = makeOrch([
      makeAgent("worker-1", "running"),
      makeAgent("worker-2", "queued"),
      makeAgent("ask-1", "blocked", { waiting: "question" }),
      makeAgent("appr-1", "blocked", { waiting: "approval" }),
    ]);
    const requests: AgentRequest[] = [
      {
        sessionId: "sess-appr-1",
        name: "appr-1",
        title: "Run tests",
        kind: "approval",
        approval: {
          requestId: 101,
          title: "Run pytest",
          detail: "pytest -q",
          kind: "shell",
          canRemember: true,
        },
      },
    ];

    renderDock({ orchestration: orch, requests, open: false, onOpenChange });

    // Top card is the highest priority: approval before question before running before queued.
    expect(host.textContent).toContain("appr-1");
    expect(host.textContent).toContain("Needs approval · Run pytest");
    expect(host.textContent).toContain("+3");
    // Exactly 2 peeking cards behind the top card (opacity 0.65 and 0.38).
    expect(host.querySelector('[data-opacity="0.65"]')).not.toBeNull();
    expect(host.querySelector('[data-opacity="0.38"]')).not.toBeNull();

    act(() => findButtonContaining("Open agents panel")!.click());
    expect(mocks.dismissKeyboard).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("collapses folded deck to compact coexistence strip when hasLeadBlockingCard is true", () => {
    const onOpenChange = vi.fn();
    const orch = makeOrch([
      makeAgent("appr-1", "blocked", { waiting: "approval" }),
      makeAgent("work-1", "running"),
      makeAgent("work-2", "running"),
    ]);

    renderDock({
      orchestration: orch,
      hasLeadBlockingCard: true,
      open: false,
      onOpenChange,
    });

    expect(host.textContent).toContain("1 agent needs you · 2 working");
    expect(host.querySelector('[data-opacity="0.65"]')).toBeNull();

    act(() => findButtonContaining("Open agents panel")!.click());
    expect(onOpenChange).toHaveBeenCalledWith(true);

    // Working-only coexistence label
    renderDock({
      orchestration: makeOrch([
        makeAgent("work-1", "running"),
        makeAgent("work-2", "running"),
      ]),
      hasLeadBlockingCard: true,
      open: false,
      onOpenChange,
    });
    expect(host.textContent).toContain("2 agents working");
  });

  it("shows slim urgent pill while keyboard is up if an agent needs you, and hides deck when only working", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();

    // Start folded with only working agent, then raise keyboard -> hides smoothly
    mocks.keyboardVisible = false;
    renderDock({
      orchestration: makeOrch([makeAgent("work-1", "running")]),
      open: false,
      onOpenChange,
    });
    expect(host.textContent).toContain("work-1");

    mocks.keyboardVisible = true;
    renderDock({
      orchestration: makeOrch([makeAgent("work-1", "running")]),
      open: false,
      onOpenChange,
    });
    act(() => vi.advanceTimersByTime(300));
    expect(host.innerHTML).toBe("");

    // Needs you + keyboard up -> slim urgent pill
    renderDock({
      orchestration: makeOrch([
        makeAgent("appr-1", "blocked", { waiting: "approval" }),
        makeAgent("work-1", "running"),
      ]),
      open: false,
      onOpenChange,
    });
    expect(host.textContent).toContain("1 needs you · appr-1");
    expect(host.textContent).toContain("Review");

    act(() => findButtonContaining("1 needs you · appr-1")!.click());
    expect(mocks.dismissKeyboard).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("performs 2-beat Settled Handoff when live agents finish while folded, then exits cleanly", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();

    // Beat 0: 2 working agents
    renderDock({
      orchestration: makeOrch([
        makeAgent("a", "running"),
        makeAgent("b", "running"),
      ]),
      open: false,
      onOpenChange,
    });
    expect(host.textContent).toContain("a");

    // Beat 1: both complete -> morphs into calm Settled pill
    renderDock({
      orchestration: makeOrch([
        makeAgent("a", "completed"),
        makeAgent("b", "completed"),
      ]),
      open: false,
      onOpenChange,
    });
    expect(host.textContent).toContain("All 2 agents done");
    expect(mocks.notificationAsync).toHaveBeenCalledWith("success");

    // Still present during hold (~1800ms)
    act(() => vi.advanceTimersByTime(1700));
    expect(host.textContent).toContain("All 2 agents done");

    // Beat 2: exits cleanly after hold + exit duration
    act(() => vi.advanceTimersByTime(400));
    expect(host.innerHTML).toBe("");

    // Also verifies failed summary format on transition
    renderDock({
      orchestration: makeOrch([
        makeAgent("c", "running"),
        makeAgent("d", "running"),
      ]),
      open: false,
      onOpenChange,
    });
    renderDock({
      orchestration: makeOrch([
        makeAgent("c", "completed"),
        makeAgent("d", "failed"),
      ]),
      open: false,
      onOpenChange,
    });
    expect(host.textContent).toContain("2 agents settled · 1 failed");
  });

  it("sums up only this round's agents, counting ones that finished while others still worked", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    // An earlier round left two agents done and still open.
    const earlier = [makeAgent("old-1", "completed"), makeAgent("old-2", "failed")];
    renderDock({
      orchestration: makeOrch([
        ...earlier,
        makeAgent("x", "running"),
        makeAgent("y", "running"),
        makeAgent("z", "running"),
      ]),
      onOpenChange,
    });
    // x finishes first, while y and z still work.
    renderDock({
      orchestration: makeOrch([
        ...earlier,
        makeAgent("x", "completed"),
        makeAgent("y", "running"),
        makeAgent("z", "running"),
      ]),
      onOpenChange,
    });
    renderDock({
      orchestration: makeOrch([
        ...earlier,
        makeAgent("x", "completed"),
        makeAgent("y", "completed"),
        makeAgent("z", "stopped"),
      ]),
      onOpenChange,
    });
    // Three this round, none failed: old-2's failure isn't this round's.
    expect(host.textContent).toContain("All 3 agents done");
    expect(host.textContent).not.toContain("failed");
  });

  it("draws a request-only agent with the provider its request names", () => {
    expect(
      mergeAgentsWithRequests(
        [],
        [
          {
            sessionId: "sess-agy",
            name: "scout",
            title: "Scout",
            harness: "antigravity",
            kind: "approval",
            approval: { requestId: 1, title: "Run tests" },
          },
          {
            sessionId: "sess-old",
            name: "legacy",
            title: "Legacy",
            kind: "question",
          },
        ],
      ).map((agent) => [agent.name, agent.harness]),
    ).toEqual([
      ["scout", "antigravity"],
      ["legacy", "claude"],
    ]);
  });

  it("reads how a round ended from the roster, closed agents by their outcome", () => {
    const round = [
      makeAgent("a", "running"),
      makeAgent("b", "running"),
      makeAgent("c", "running"),
    ];
    expect(
      settledOutcomes(round, [
        makeAgent("a", "failed"),
        makeAgent("b", "closed", { outcome: "stopped" }),
        makeAgent("c", "completed"),
      ]),
    ).toEqual({ count: 3, failed: 1, stopped: 1 });
  });

  it("renders expanded panel sections (NEEDS YOU, WORKING, DONE, collapsible Past agents) and empty state", () => {
    const onOpenChange = vi.fn();
    const onOpenAgent = vi.fn();
    const orch = makeOrch([
      makeAgent("appr-1", "blocked", { waiting: "approval" }),
      makeAgent("work-1", "running"),
      makeAgent("done-1", "completed"),
      makeAgent("fail-1", "failed"),
      makeAgent("past-1", "closed", {
        outcome: "completed",
        title: "Archived lint sweep",
      }),
      makeAgent("past-deleted", "closed", {
        sessionId: undefined,
        outcome: "stopped",
        title: "Removed branch",
      }),
    ]);

    renderDock({
      orchestration: orch,
      open: true,
      onOpenChange,
      onOpenAgent,
    });

    expect(host.querySelector("[data-modal]")).not.toBeNull();
    expect(host.textContent).toContain("Agents");
    expect(host.textContent).toContain("1 needs you · 1 working · 2 done");
    expect(host.textContent).toContain("NEEDS YOU");
    expect(host.textContent).toContain("WORKING");
    expect(host.textContent).toContain("DONE");
    expect(host.textContent).toContain("2 past agents");
    // Past agents collapsed initially
    expect(host.textContent).not.toContain("Archived lint sweep");

    // Expand past agents accordion
    act(() => findButton("2 past agents")!.click());
    expect(host.textContent).toContain("Archived lint sweep");
    expect(host.textContent).toContain("Removed branch");

    // Tapping an archived agent with sessionId closes panel & opens thread
    act(() => findButton("past-1, Done, Archived lint sweep")!.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenAgent).toHaveBeenCalledWith("sess-past-1");

    // Collapse button and scrim backdrop both close panel
    onOpenChange.mockClear();
    act(() => findButton("Collapse agents panel")!.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);

    onOpenChange.mockClear();
    act(() => findButton("Close agents panel")!.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Empty orchestrator state
    renderDock({
      orchestration: makeOrch([]),
      open: true,
      onOpenChange,
      onOpenAgent,
    });
    expect(host.textContent).toContain(
      "Orchestrator active — no agents spawned yet.",
    );
  });

  it("handles inline approvals (Deny, Allow for session gated on canRemember, Allow), desktop fallback, and offline guard", async () => {
    const onOpenAgent = vi.fn();
    const orch = makeOrch([
      makeAgent("appr-rem", "blocked", { waiting: "approval" }),
      makeAgent("appr-basic", "blocked", { waiting: "approval" }),
      makeAgent("desk-only", "blocked", { waiting: "approval" }),
    ], { driver: "desktop" });
    const requests: AgentRequest[] = [
      {
        sessionId: "sess-appr-rem",
        name: "appr-rem",
        title: "Run migration",
        kind: "approval",
        approval: {
          requestId: 11,
          title: "Run shell command",
          detail: "npx prisma migrate deploy",
          kind: "shell",
          canRemember: true,
        },
      },
      {
        sessionId: "sess-appr-basic",
        name: "appr-basic",
        title: "Edit file",
        kind: "approval",
        approval: {
          requestId: 12,
          title: "Write config",
          kind: "edit",
          canRemember: false,
        },
      },
    ];

    renderDock({ orchestration: orch, requests, open: true, onOpenAgent });

    expect(host.textContent).toContain("npx prisma migrate deploy");
    expect(host.textContent).toContain("Waiting on desktop");

    // Only one "Allow for session" button (for appr-rem where canRemember === true)
    const rememberButtons = [...host.querySelectorAll("button")].filter(
      (b) => b.textContent === "Allow for session",
    );
    expect(rememberButtons).toHaveLength(1);

    // Per-request acting state: deciding appr-rem does NOT lock appr-basic
    let resolveFirst!: () => void;
    mocks.approve.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    act(() => rememberButtons[0].click());
    expect(mocks.approve).toHaveBeenCalledWith("sess-appr-rem", 11, "session");
    const allowButtonsDuringFlight = [...host.querySelectorAll("button")].filter(
      (b) => b.textContent === "Allow",
    );
    // appr-rem's Allow button is disabled while its Allow for session is in flight;
    // appr-basic's Allow button remains enabled!
    expect(allowButtonsDuringFlight[0].disabled).toBe(true);
    expect(allowButtonsDuringFlight[1].disabled).toBe(false);
    await act(async () => {
      resolveFirst();
    });

    // Clicking Deny on second approval sends "deny" to appr-basic's sessionId
    const denyButtons = [...host.querySelectorAll("button")].filter(
      (b) => b.textContent === "Deny",
    );
    expect(denyButtons).toHaveLength(2);
    await act(async () => denyButtons[1].click());
    expect(mocks.approve).toHaveBeenCalledWith("sess-appr-basic", 12, "deny");

    // Clicking Allow on first approval sends "allow"
    const allowButtons = [...host.querySelectorAll("button")].filter(
      (b) => b.textContent === "Allow",
    );
    await act(async () => allowButtons[0].click());
    expect(mocks.approve).toHaveBeenCalledWith("sess-appr-rem", 11, "allow");

    // Open chat fallback for desktop-only blocked agent
    act(() => findButton("Open chat")!.click());
    expect(onOpenAgent).toHaveBeenCalledWith("sess-desk-only");

    // Offline guard disables all inline approval buttons and shows Reconnect to answer
    mocks.connected = false;
    renderDock({ orchestration: orch, requests, open: true, onOpenAgent });
    expect(host.textContent).toContain("Reconnect to answer");
    for (const btn of [...host.querySelectorAll("button")].filter((b) =>
      ["Allow", "Deny", "Allow for session"].includes(b.textContent ?? ""),
    )) {
      expect(btn.disabled).toBe(true);
    }
  });

  it("supports inline question quick answer, Skip, and Answer opening chat", async () => {
    const onOpenAgent = vi.fn();
    const orch = makeOrch([
      makeAgent("schema", "blocked", { waiting: "question" }),
    ]);
    const requests: AgentRequest[] = [
      {
        sessionId: "sess-schema",
        name: "schema",
        title: "Rollout policy",
        kind: "question",
        question: {
          requestId: 77,
          title: "Rollout policy",
          questions: [
            {
              id: "policy",
              prompt: "Keep legacy tokens?",
              multiSelect: false,
              allowCustom: false,
              options: [
                { id: "dual", label: "Dual-read 24h" },
                { id: "hard", label: "Hard cutover" },
              ],
            },
          ],
        },
      },
    ];

    renderDock({ orchestration: orch, requests, open: true, onOpenAgent });

    expect(host.textContent).toContain("Keep legacy tokens?");
    await act(async () => findButton("Dual-read 24h")!.click());
    expect(mocks.answerQuestion).toHaveBeenCalledWith("sess-schema", 77, {
      kind: "answered",
      answers: { policy: ["dual"] },
    });

    await act(async () => findButton("Skip")!.click());
    expect(mocks.answerQuestion).toHaveBeenCalledWith("sess-schema", 77, {
      kind: "skipped",
    });

    act(() => findButton("Answer")!.click());
    expect(onOpenAgent).toHaveBeenCalledWith("sess-schema");
  });

  it("uses per-row stoppingIds so running, queued, and blocked agents stop independently without locking siblings", async () => {
    const resolvers: Record<string, () => void> = {};
    mocks.stopAgent.mockImplementation(
      (_leadId: string, name: string) =>
        new Promise<void>((resolve) => {
          resolvers[name] = resolve;
        }),
    );

    const orch = makeOrch([
      makeAgent("run-a", "running"),
      makeAgent("queue-b", "queued"),
      makeAgent("block-c", "blocked", { waiting: "approval" }),
      makeAgent("done-d", "completed"),
    ]);

    renderDock({ orchestration: orch, open: true });

    const stopRun = findButton("Stop run-a")!;
    const stopQueue = findButton("Stop queue-b")!;
    const stopBlock = findButton("Stop block-c")!;
    expect(stopRun).toBeTruthy();
    expect(stopQueue).toBeTruthy();
    expect(stopBlock).toBeTruthy();

    // Start stopping run-a — ONLY run-a becomes disabled; queue-b and block-c stay enabled!
    act(() => stopRun.click());
    expect(mocks.stopAgent).toHaveBeenCalledWith("lead-1", "run-a");
    expect(findButton("Stop run-a")!.disabled).toBe(true);
    expect(findButton("Stop queue-b")!.disabled).toBe(false);
    expect(findButton("Stop block-c")!.disabled).toBe(false);

    // Independently stop queued and blocked agents while run-a is still stopping
    act(() => findButton("Stop queue-b")!.click());
    expect(mocks.stopAgent).toHaveBeenCalledWith("lead-1", "queue-b");
    expect(findButton("Stop queue-b")!.disabled).toBe(true);
    expect(findButton("Stop block-c")!.disabled).toBe(false);

    act(() => findButton("Stop block-c")!.click());
    expect(mocks.stopAgent).toHaveBeenCalledWith("lead-1", "block-c");
    expect(findButton("Stop block-c")!.disabled).toBe(true);

    // Resolve run-a -> run-a re-enables while queue-b stays stopping
    await act(async () => {
      resolvers["run-a"]();
    });
    expect(findButton("Stop run-a")!.disabled).toBe(false);
    expect(findButton("Stop queue-b")!.disabled).toBe(true);

    // Resolve remaining stops
    await act(async () => {
      resolvers["queue-b"]();
      resolvers["block-c"]();
    });

    // Close settled agent independently
    await act(async () => findButton("Close done-d")!.click());
    expect(mocks.closeAgent).toHaveBeenCalledWith("lead-1", "done-d");
  });

  it("displays the correct driver footer label for host, desktop, and offline drivers", () => {
    renderDock({
      orchestration: makeOrch([], { driver: "host" }),
      open: true,
    });
    expect(host.textContent).toContain("Autonomous on host");

    renderDock({
      orchestration: makeOrch([], { driver: "desktop" }),
      open: true,
    });
    expect(host.textContent).toContain("Driven by desktop");

    renderDock({
      orchestration: makeOrch([], { driver: "offline" }),
      open: true,
    });
    expect(host.textContent).toContain("Host offline");
  });

  it("hides folded deck, coexistence strip, and urgent pill when hideDeckTrigger is true while preserving AgentsPanelModal and settled handoff", () => {
    vi.useFakeTimers();

    // Folded with running + blocked agents -> hidden when ComposerLedge owns the triggers
    renderDock({
      orchestration: makeOrch([
        makeAgent("appr-1", "blocked", { waiting: "approval" }),
        makeAgent("work-1", "running"),
      ]),
      hideDeckTrigger: true,
      open: false,
    });
    expect(host.innerHTML).toBe("");

    // Coexistence strip also suppressed when hideDeckTrigger is true
    renderDock({
      orchestration: makeOrch([makeAgent("work-1", "running")]),
      hasLeadBlockingCard: true,
      hideDeckTrigger: true,
      open: false,
    });
    expect(host.innerHTML).toBe("");

    // Keyboard-up urgent pill also suppressed when hideDeckTrigger is true
    mocks.keyboardVisible = true;
    renderDock({
      orchestration: makeOrch([
        makeAgent("appr-1", "blocked", { waiting: "approval" }),
      ]),
      hideDeckTrigger: true,
      open: false,
    });
    expect(host.innerHTML).toBe("");

    // Settled handoff pill still triggers on a fresh round when an agent completes while folded
    act(() => root.unmount());
    root = createRoot(host);
    mocks.keyboardVisible = false;
    renderDock({
      orchestration: makeOrch([makeAgent("w1", "running")]),
      hideDeckTrigger: true,
      open: false,
    });
    renderDock({
      orchestration: makeOrch([makeAgent("w1", "completed")]),
      hideDeckTrigger: true,
      open: false,
    });
    expect(host.textContent).toContain("1 agent done");

    // Floating AgentsPanelModal still opens normally when open={true}
    renderDock({
      orchestration: makeOrch([makeAgent("w1", "running")]),
      hideDeckTrigger: true,
      open: true,
    });
    expect(host.querySelector("[data-modal]")).not.toBeNull();
    expect(host.textContent).toContain("Agents");
  });

  it("uses share icon with orchFg tint in panel header, OrbitalRing on working avatars, and ticks 1Hz elapsed clock when startedAt is present", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const startedAt = Date.now() - 74_000; // 1m 14s ago

    renderDock({
      orchestration: makeOrch([
        makeAgent("clocked", "running", { startedAt }),
        makeAgent("legacy", "running"),
      ]),
      open: true,
    });

    const shareIcons = host.querySelectorAll('[data-icon="share"]');
    expect(shareIcons.length).toBeGreaterThan(0);
    expect(shareIcons[0].getAttribute("data-color")).toBe("orchFg");

    const rings = host.querySelectorAll('[data-orbital-ring]');
    expect(rings).toHaveLength(2);
    expect(rings[0].getAttribute("data-tone")).toBe("working");
    expect(rings[0].getAttribute("data-size")).toBe("36");

    expect(host.textContent).toContain("1m 14s");
    act(() => vi.advanceTimersByTime(1000));
    expect(host.textContent).toContain("1m 15s");
  });
});
