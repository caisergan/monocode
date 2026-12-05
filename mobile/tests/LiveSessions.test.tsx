import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiveSessions } from "@/features/sessions/LiveSessions";
import { WORKING_PRESENCE_MS } from "@/features/sessions/useFinishedHandoff";
import type { FinishedSession } from "@/features/sessions/activityStore";
import type { SessionSummary } from "@/features/workspace/types";

type AlertButton = { text: string; style?: string; onPress?: () => void };
const alerts = vi.hoisted(() => ({
  alert: vi.fn<(title: string, message?: string, buttons?: AlertButton[]) => void>(),
}));

const activity = vi.hoisted(() => ({
  working: [] as SessionSummary[],
  finished: [] as FinishedSession[],
  arrivals: {} as Record<string, number>,
  hidden: false,
  activate: (_index: number) => {},
  stop: vi.fn<(id: string, scope?: "turn" | "all") => Promise<void>>(() =>
    Promise.resolve(),
  ),
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: ({
    children,
    accessibilityLabel,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  Alert: { alert: alerts.alert },
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  impactAsync: vi.fn(),
  selectionAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
  ImpactFeedbackStyle: { Medium: "medium" },
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: (selector: (state: { isVisible: boolean }) => boolean) =>
    selector({ isVisible: activity.hidden }),
}));
vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  const resolveStyle = (style: unknown): Record<string, unknown> => {
    if (Array.isArray(style))
      return Object.assign({}, ...style.map(resolveStyle));
    if (style && typeof style === "object") {
      if ("read" in style && typeof style.read === "function")
        return style.read();
      return style as Record<string, unknown>;
    }
    return {};
  };
  const View = ({ children, style }: { children?: ReactNode; style?: unknown }) => (
    <div data-animated-height={resolveStyle(style).height}>{children}</div>
  );
  const Text = ({ children }: { children?: ReactNode }) => (
    <span>{children}</span>
  );
  const animation = { duration: () => animation, delay: () => animation };
  return {
    default: { View, Text },
    Easing: {
      in: () => {},
      out: () => {},
      inOut: () => {},
      cubic: () => {},
      sin: () => {},
    },
    FadeIn: animation,
    FadeOut: animation,
    FadeInDown: animation,
    FadeOutUp: animation,
    FlipInEasyY: animation,
    FlipOutEasyY: animation,
    useAnimatedStyle: (read: () => Record<string, unknown>) => ({ read }),
    useReducedMotion: () => true,
    useSharedValue: (initial: number) =>
      useState(() => {
        let value = initial;
        let timing:
          | { from: number; target: number; start: number; duration: number }
          | undefined;
        const get = () => {
          if (!timing) return value;
          const progress = Math.min(
            1,
            (Date.now() - timing.start) / timing.duration,
          );
          return timing.from + (timing.target - timing.from) * progress;
        };
        return {
          get,
          set: (next: number | { target: number; duration: number }) => {
            if (typeof next === "number") {
              value = next;
              timing = undefined;
            } else {
              timing = { from: get(), ...next, start: Date.now() };
            }
          },
        };
      })[0],
    withSpring: (value: number) => value,
    withTiming: (target: number, { duration }: { duration: number }) => ({
      target,
      duration,
    }),
    withSequence: (value: number) => value,
    withRepeat: (value: number) => value,
    withDelay: (_delay: number, value: number) => value,
    interpolate: () => 0,
    cancelAnimation: () => {},
  };
});
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <span data-icon={name} data-color={color} />
  ),
}));
vi.mock("@/ui/OrbitalRing", () => ({
  OrbitalRing: ({
    size,
    strokeWidth,
    tone,
  }: {
    size?: number;
    strokeWidth?: number;
    tone?: string;
  }) => (
    <span
      data-orbital-ring
      data-size={size}
      data-stroke={strokeWidth}
      data-tone={tone}
    />
  ),
}));
vi.mock("@/ui/Shimmer", () => ({
  Shimmer: ({ children, duration }: { children: string; duration?: number }) => (
    <span data-shimmer data-duration={duration}>
      {children}
    </span>
  ),
}));
vi.mock("@/ui/SceneFade", () => ({ GLASS_MIN_OPACITY: 0.03 }));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "white",
    muted: "gray",
    faint: "gray",
    accent: "blue",
    caution: "#F5A524",
    signalGreen: "#18E642",
    orchFg: "rgba(246, 207, 255, 0.92)",
    orchFill: "rgba(246, 207, 255, 0.11)",
    orchBorder: "rgba(246, 207, 255, 0.28)",
    inkFill06: "rgba(235, 235, 235, 0.06)",
    inkFill10: "rgba(235, 235, 235, 0.10)",
    fill: "gray",
    background: "black",
  };
  return {
    useColors: () => colors,
    withAlpha: (color: string, alpha?: number) =>
      alpha !== undefined ? `${color}/${alpha}` : color,
    radii: { pill: 999, chip: 8 },
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    themedStyles: (create: (value: typeof colors) => object) => () =>
      create(colors),
  };
});
vi.mock("@/ui/LiquidView", async () => {
  const { createContext, useState, useEffect } = await import("react");
  return {
    GlassPresence: createContext(null),
    LiquidView: ({
      children,
      onPress,
      pressedScale,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      pressedScale?: number;
      accessibilityLabel?: string;
    }) => (
      <div
        data-liquid
        data-pressed-scale={pressedScale}
        aria-label={accessibilityLabel}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) {
            onPress?.();
          }
        }}
      >
        {children}
      </div>
    ),
    usePopStyle: () => ({}),
    useGlassEntrance: (shown: boolean, duration: number) => {
      const [mounted, setMounted] = useState(shown);
      useEffect(() => {
        if (shown) {
          setMounted(true);
          return;
        }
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
vi.mock("@/ui/Ticker", () => ({
  Ticker: ({
    items,
    onActiveChange,
  }: {
    items: { key: string; text: string }[];
    onActiveChange: (index: number) => void;
  }) => {
    activity.activate = onActiveChange;
    return (
      <div data-ticker>
        {items.map((item) => (
          <span key={item.key}>{item.text}</span>
        ))}
      </div>
    );
  },
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/features/sessions/FinishedSessions", () => ({
  FinishedSessions: ({
    entries,
    hidden,
  }: {
    entries: FinishedSession[];
    hidden?: boolean;
  }) => (
    <div data-finished data-hidden={String(Boolean(hidden))}>
      {entries.map((entry) => (
        <span key={entry.session.id}>{entry.session.title}</span>
      ))}
    </div>
  ),
}));
vi.mock("@/features/sessions/activityStore", () => ({
  useSessionActivity: () => activity,
  markStoppedHere: vi.fn(),
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    sessions: activity.working,
    stop: activity.stop,
    rememberSession: vi.fn(),
  }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const session = (id: string): SessionSummary => ({
  id,
  title: id,
  projectId: "project",
  harness: "claude",
  model: "Opus",
  branch: "main",
  updatedAt: 0,
  busy: true,
});
const completed = (session: SessionSummary): FinishedSession => ({
  session: { ...session, busy: false },
  at: Date.now(),
});

describe("working-to-finished pill handoff", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;
  const render = () =>
    act(() =>
      root.render(
        <LiveSessions projectId="project" inView onOpen={() => {}} />,
      ),
    );
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  beforeEach(() => {
    vi.useFakeTimers();
    activity.working = [session("Build the app")];
    activity.finished = [];
    activity.arrivals = { "Build the app": 1 };
    activity.hidden = false;
    activity.stop.mockClear();
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("keeps the outgoing title and subtitle, then shows the finished card after it clears", () => {
    render();
    const done = completed(activity.working[0]);
    activity.working = [];
    activity.finished = [done];
    activity.arrivals = {};
    render();
    expect(container.querySelector("[data-ticker]")?.textContent).toBe(
      "Build the app",
    );
    expect(container.textContent).toContain("From desktop");
    expect(container.querySelector("[data-finished]")?.textContent).toBe("");
    advance(WORKING_PRESENCE_MS - 1);
    expect(container.querySelector("[data-ticker]")).not.toBeNull();
    expect(container.querySelector("[data-finished]")?.textContent).toBe("");
    advance(1);
    expect(container.querySelector("[data-ticker]")).toBeNull();
    expect(container.querySelector("[data-finished]")?.textContent).toBe(
      "Build the app",
    );
  });

  it("holds the last selected session and controls when several sessions finish together", () => {
    activity.working = [session("First"), session("Second")];
    activity.arrivals = {};
    render();
    act(() => activity.activate(1));
    activity.finished = activity.working.map(completed);
    activity.working = [];
    render();
    expect(container.querySelector("[data-ticker]")?.textContent).toBe(
      "FirstSecond",
    );
    expect(
      container.querySelector('[aria-label="Next working session"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("2 of 2");
    advance(WORKING_PRESENCE_MS);
    expect(container.querySelector("[data-ticker]")).toBeNull();
    expect(container.querySelector("[data-finished]")?.textContent).toBe(
      "FirstSecond",
    );
  });

  it("collapses the outgoing pill's space throughout the exit so earlier finished pills follow", () => {
    const earlier = completed(session("Earlier result"));
    activity.finished = [earlier];
    render();
    const occupiedHeight = () =>
      Number(
        container
          .querySelector("[data-animated-height]")
          ?.getAttribute("data-animated-height"),
      );
    const initialHeight = occupiedHeight();
    expect(initialHeight).toBeGreaterThan(0);
    activity.finished = [completed(activity.working[0]), earlier];
    activity.working = [];
    render();
    expect(occupiedHeight()).toBe(initialHeight);
    advance(WORKING_PRESENCE_MS / 2);
    render();
    expect(occupiedHeight()).toBeGreaterThan(0);
    expect(occupiedHeight()).toBeLessThan(initialHeight);
    expect(container.querySelector("[data-finished]")?.textContent).toBe(
      "Earlier result",
    );
    expect(container.querySelector("[data-ticker]")).not.toBeNull();
    advance(WORKING_PRESENCE_MS / 2);
    render();
    expect(occupiedHeight()).toBe(0);
    expect(container.querySelector("[data-ticker]")).toBeNull();
    expect(container.querySelector("[data-finished]")?.textContent).toBe(
      "Build the appEarlier result",
    );
  });

  it("does not defer completed cards while another session is still running", () => {
    activity.working = [session("First"), session("Second")];
    render();
    activity.finished = [completed(activity.working[0])];
    activity.working = [activity.working[1]];
    render();
    expect(container.querySelector("[data-finished]")?.textContent).toBe(
      "First",
    );
    expect(container.querySelector("[data-ticker]")?.textContent).toBe(
      "Second",
    );
  });

  it("cancels the waiting finished card if its session resumes during the exit", () => {
    render();
    const original = activity.working[0];
    activity.finished = [completed(original)];
    activity.working = [];
    render();
    advance(100);
    activity.working = [original];
    activity.finished = [];
    render();
    advance(WORKING_PRESENCE_MS * 2);
    expect(container.querySelector("[data-finished]")?.textContent).toBe("");
    expect(container.querySelector("[data-ticker]")?.textContent).toBe(
      original.title,
    );
  });

  it("keeps the exit deadline across catalog updates and discards a card that resumes", () => {
    render();
    const original = activity.working[0];
    activity.finished = [completed(original)];
    activity.working = [];
    render();
    advance(150);
    activity.finished = [...activity.finished];
    render();
    advance(WORKING_PRESENCE_MS - 150);
    expect(container.querySelector("[data-finished]")?.textContent).toBe(
      original.title,
    );
    activity.working = [original];
    activity.finished = [];
    render();
    advance(WORKING_PRESENCE_MS * 2);
    expect(container.querySelector("[data-finished]")?.textContent).toBe("");
    expect(container.querySelector("[data-ticker]")?.textContent).toBe(
      original.title,
    );
  });

  it("stops orchestrated leads with live child agents using 'all' scope and normal sessions with default scope", () => {
    // 1) Normal non-orchestrated session
    activity.working = [session("normal-1")];
    render();
    const stopNormal = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop"]',
    )!;
    act(() => stopNormal.click());
    expect(activity.stop).toHaveBeenCalledTimes(1);
    expect(activity.stop).toHaveBeenLastCalledWith("normal-1");

    // 2) Orchestrated lead with live child agents passes "all" scope
    activity.stop.mockClear();
    activity.working = [
      {
        ...session("lead-live"),
        orchestration: {
          enabled: true,
          live: true,
          agents: [
            {
              sessionId: "a1",
              name: "worker",
              title: "Worker",
              harness: "claude",
              status: "running",
            },
          ],
          runningCount: 1,
          blockedCount: 0,
          failedCount: 0,
        },
      },
    ];
    render();
    const stopLead = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop"]',
    )!;
    // It stops the agents too, so it asks first, as the session's menu does.
    alerts.alert.mockClear();
    act(() => stopLead.click());
    expect(activity.stop).not.toHaveBeenCalled();
    expect(alerts.alert).toHaveBeenCalledTimes(1);
    expect(alerts.alert.mock.calls[0][0]).toBe("Stop lead and all agents?");
    const buttons = alerts.alert.mock.calls[0][2]!;
    act(() => buttons.find((button) => button.text === "Stop")!.onPress!());
    expect(activity.stop).toHaveBeenCalledTimes(1);
    expect(activity.stop).toHaveBeenLastCalledWith("lead-live", "all");

    // 3) Orchestrated lead with no live child agents calls stop(id)
    activity.stop.mockClear();
    activity.working = [
      {
        ...session("lead-solo"),
        orchestration: {
          enabled: true,
          live: false,
          agents: [
            {
              sessionId: "a2",
              name: "done-worker",
              title: "Done",
              harness: "claude",
              status: "closed",
              outcome: "completed",
            },
          ],
          runningCount: 0,
          blockedCount: 0,
          failedCount: 0,
        },
      },
    ];
    render();
    const stopSolo = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop"]',
    )!;
    act(() => stopSolo.click());
    expect(activity.stop).toHaveBeenCalledTimes(1);
    expect(activity.stop).toHaveBeenLastCalledWith("lead-solo");
  });

  it("renders OrbitalRing, Shimmer working status, and share-icon orchestrated agent chips across NowWorking and MiniPills", () => {
    const leadWorking: SessionSummary = {
      ...session("Lead alpha"),
      orchestration: {
        enabled: true,
        live: true,
        agents: [
          {
            sessionId: "a1",
            name: "api",
            title: "Refactor",
            harness: "claude",
            status: "running",
          },
          {
            sessionId: "a2",
            name: "tests",
            title: "Specs",
            harness: "claude",
            status: "running",
          },
        ],
        runningCount: 2,
        blockedCount: 0,
        failedCount: 0,
      },
    };
    const waitingSession: SessionSummary = {
      ...session("Needs review"),
      waiting: "approval",
    };

    activity.working = [leadWorking, waitingSession];
    activity.arrivals = {};
    render();

    // NowWorking uses non-blinking OrbitalRing (44pt, working tone), tactile 0.97 press, Shimmer 2.8s, and #F6CFFF share chip.
    const pill = container.querySelector<HTMLElement>("[data-liquid]")!;
    expect(pill.getAttribute("data-pressed-scale")).toBe("0.97");
    const mainRing = container.querySelector("[data-orbital-ring]")!;
    expect(mainRing.getAttribute("data-size")).toBe("44");
    expect(mainRing.getAttribute("data-tone")).toBe("working");
    const shimmer = container.querySelector("[data-shimmer]")!;
    expect(shimmer.getAttribute("data-duration")).toBe("2.8");
    const shareIcon = container.querySelector('[data-icon="share"]')!;
    expect(shareIcon.getAttribute("data-color")).toBe("rgba(246, 207, 255, 0.92)");
    expect(container.textContent).toContain("2 agents");

    // Tapping NowWorking with 2 sessions fans out staggered MiniPills with 36pt OrbitalRings (working + caution).
    act(() => pill.click());
    const rings = [...container.querySelectorAll("[data-orbital-ring]")];
    expect(rings.map((r) => `${r.getAttribute("data-size")}:${r.getAttribute("data-tone")}`)).toEqual(
      expect.arrayContaining(["36:working", "36:caution", "44:working"]),
    );
    // Caution session switches NowWorking ring tone to caution and renders static status (no shimmer).
    act(() => activity.activate(1));
    expect(
      container.querySelector('[data-orbital-ring][data-size="44"]')?.getAttribute("data-tone"),
    ).toBe("caution");
  });

  it("hides NowWorking and FinishedSessions immediately when hidden prop is true even while keyboard is closed", () => {
    activity.working = [session("Background task")];
    activity.finished = [completed(session("Done task"))];
    activity.hidden = false;

    act(() =>
      root.render(
        <LiveSessions projectId="project" inView onOpen={() => {}} hidden={false} />,
      ),
    );
    expect(container.querySelector("[data-ticker]")?.textContent).toBe(
      "Background task",
    );
    expect(
      container.querySelector("[data-finished]")?.getAttribute("data-hidden"),
    ).toBe("false");

    // Passing hidden={true} (e.g. while optimistic session start is in flight) suppresses both immediately.
    act(() =>
      root.render(
        <LiveSessions projectId="project" inView onOpen={() => {}} hidden />,
      ),
    );
    expect(
      container.querySelector("[data-finished]")?.getAttribute("data-hidden"),
    ).toBe("true");
    advance(WORKING_PRESENCE_MS);
    expect(container.querySelector("[data-ticker]")).toBeNull();
  });
});
