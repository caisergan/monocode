import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ChangesShelfCard,
  ChangesShelfPill,
  computeDiffSquares,
} from "@/features/sessions/ChangesShelf";
import {
  ComposerLedge,
  formatElapsedClock,
  type ActiveLedge,
  type ComposerLedgeProps,
} from "@/features/sessions/ComposerLedge";
import {
  ContextMeterPill,
  ContextMeterPopover,
  contextMeterTone,
  contextUsageRatio,
  formatCacheExpiry,
  formatCompactTokens,
} from "@/features/sessions/ContextMeterPopover";
import type {
  AgentEntry,
  AgentRequest,
  CacheHitInfo,
  ChangedFile,
  ContextUsage,
  OrchestrationInfo,
  SessionReview,
} from "@/features/workspace/types";

const mocks = vi.hoisted(() => ({
  windowWidth: 390,
  windowHeight: 844,
  keyboardVisible: false,
  keyboardHeight: 0,
  reducedMotion: false,
  scheme: "dark" as "dark" | "light",
  routerPush: vi.fn(),
  keepDiff: vi.fn((file: ChangedFile) => `diff-${file.relative}`),
  impactAsync: vi.fn(async () => {}),
  selectionAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
  cancelAnimation: vi.fn(),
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
      : ((style as Record<string, unknown> | undefined) ?? {});
    return (
      <div
        data-bg={flat.backgroundColor ? String(flat.backgroundColor) : undefined}
        data-height={flat.height ? String(flat.height) : undefined}
        data-bottom={flat.bottom !== undefined ? String(flat.bottom) : undefined}
      >
        {children}
      </div>
    );
  };
  return {
    Platform: { OS: "ios", select: (o: { ios?: unknown }) => o.ios },
    Modal: ({
      visible,
      transparent,
      children,
    }: {
      visible?: boolean;
      transparent?: boolean;
      children?: ReactNode;
    }) =>
      visible ? (
        <section role="dialog" data-transparent={String(Boolean(transparent))}>
          {children}
        </section>
      ) : null,
    View,
    ScrollView: View,
    Text: ({ children, style }: { children?: ReactNode; style?: unknown }) => {
      const flat = Array.isArray(style)
        ? Object.assign({}, ...style.filter(Boolean))
        : ((style as Record<string, unknown> | undefined) ?? {});
      return (
        <span data-color={flat.color ? String(flat.color) : undefined}>
          {children}
        </span>
      );
    },
    Pressable: ({
      children,
      onPress,
      disabled,
      accessibilityLabel,
      accessibilityState,
      style,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
      accessibilityState?: { expanded?: boolean };
      style?: unknown;
    }) => {
      const resolved =
        typeof style === "function" ? style({ pressed: false }) : style;
      const flat = Array.isArray(resolved)
        ? Object.assign({}, ...resolved.filter(Boolean))
        : ((resolved as Record<string, unknown> | undefined) ?? {});
      return (
        <button
          aria-label={accessibilityLabel}
          aria-expanded={accessibilityState?.expanded}
          data-width={flat.width !== undefined ? String(flat.width) : undefined}
          data-height={flat.height !== undefined ? String(flat.height) : undefined}
          disabled={disabled}
          onClick={onPress}
        >
          {children}
        </button>
      );
    },
    StyleSheet: {
      absoluteFill: {},
      hairlineWidth: 1,
      create: (styles: Record<string, unknown>) => styles,
    },
    useWindowDimensions: () => ({
      width: mocks.windowWidth,
      height: mocks.windowHeight,
    }),
  };
});

vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    default: { View },
    Easing: {
      in: () => (v: number) => v,
      out: () => (v: number) => v,
      cubic: (v: number) => v,
    },
    ReduceMotion: { System: "system" },
    cancelAnimation: (...args: unknown[]) => mocks.cancelAnimation(...args),
    useReducedMotion: () => mocks.reducedMotion,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => {
      try {
        return fn();
      } catch {
        return {};
      }
    },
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
  };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 44, right: 0, bottom: 34, left: 0 }),
}));

vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: <T,>(
    selector?: (state: { isVisible: boolean; height: number }) => T,
  ) => {
    const state = {
      isVisible: mocks.keyboardVisible,
      height: mocks.keyboardHeight,
    };
    return selector ? selector(state) : state;
  },
}));

vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
    fn(...args),
}));

vi.mock("react-native-svg", () => ({
  default: ({
    children,
    width,
  }: {
    children?: ReactNode;
    width?: number;
  }) => (
    <svg data-context-svg data-size={width !== undefined ? String(width) : undefined}>
      {children}
    </svg>
  ),
  Circle: ({
    stroke,
    strokeDashoffset,
  }: {
    stroke?: string;
    strokeDashoffset?: number;
  }) => (
    <circle
      data-stroke={stroke}
      data-offset={strokeDashoffset !== undefined ? String(strokeDashoffset) : undefined}
    />
  ),
}));

vi.mock("expo-haptics", () => ({
  impactAsync: mocks.impactAsync,
  selectionAsync: mocks.selectionAsync,
  notificationAsync: mocks.notificationAsync,
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning" },
}));

vi.mock("expo-router", () => ({
  router: { push: mocks.routerPush },
}));

vi.mock("@/features/changes/shownDiffs", () => ({
  keepDiff: mocks.keepDiff,
}));

vi.mock("@/features/files/FileTypeIcon", () => ({
  FileTypeIcon: ({ name }: { name: string }) => <span data-file-icon={name} />,
}));

vi.mock("@/features/sessions/TerminalSpinner", () => ({
  TerminalSpinner: () => <span data-terminal-spinner>⠋</span>,
}));

vi.mock("@/features/sessions/AgentsDock", async () => {
  const { sortAgentsByPriority } = await import("@/features/sessions/agents");
  return {
    mergeAgentsWithRequests: (
      agents: readonly AgentEntry[],
      requests: readonly AgentRequest[],
    ) => {
      const merged = agents.map((agent) => {
        if (agent.status === "closed") return agent;
        const req = requests.find(
          (r) => r.sessionId === agent.sessionId || r.name === agent.name,
        );
        if (!req || agent.waiting === req.kind) return agent;
        return { ...agent, status: "blocked" as const, waiting: req.kind };
      });
      return sortAgentsByPriority(merged);
    },
  };
});

vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <span data-icon={name} data-color={color} />
  ),
}));

vi.mock("@/ui/LiquidView", () => {
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean).map(flatten))
      : ((style as Record<string, unknown> | undefined) ?? {});
  return {
    LiquidView: ({
      children,
      tintColor,
      borderRadius,
      style,
      innerStyle,
      onPress,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      tintColor?: string;
      borderRadius?: number;
      style?: unknown;
      innerStyle?: unknown;
      onPress?: () => void;
      accessibilityLabel?: string;
    }) => {
      const flatOuter = flatten(style);
      const flatInner = flatten(innerStyle);
      const shared = {
        "data-liquid-view": "true",
        "data-tint": tintColor,
        "data-radius": borderRadius !== undefined ? String(borderRadius) : undefined,
        "data-height": flatInner.height !== undefined ? String(flatInner.height) : undefined,
        "data-bg": flatInner.backgroundColor ? String(flatInner.backgroundColor) : undefined,
        "data-shadow-opacity":
          flatOuter.shadowOpacity !== undefined ? String(flatOuter.shadowOpacity) : undefined,
      };
      if (onPress) {
        return (
          <button
            {...shared}
            aria-label={accessibilityLabel}
            onClick={onPress}
          >
            {children}
          </button>
        );
      }
      return <div {...shared}>{children}</div>;
    },
  };
});

vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#EBEBEB",
    muted: "#A1A6B2",
    faint: "#737782",
    sheet: "#121318",
    additions: "#00D492",
    deletions: "#FF6467",
    caution: "#F5A524",
    signalGreen: "#18E642",
    signalCrimson: "#FF5454",
    orchFg: "rgba(246, 207, 255, 0.92)",
    orchFill: "rgba(246, 207, 255, 0.11)",
    orchBorder: "rgba(246, 207, 255, 0.28)",
    inkFill03: "rgba(235, 235, 235, 0.03)",
    inkFill06: "rgba(235, 235, 235, 0.06)",
    inkFill10: "rgba(235, 235, 235, 0.10)",
    stroke: "rgba(235, 235, 235, 0.08)",
  };
  return {
    useColors: () => colors,
    useScheme: () => mocks.scheme,
    radii: { pill: 999, card: 20, ledge: 14, row: 12, chip: 8, sheet: 28, panel: 30 },
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    contentAlpha: (scheme: string, alpha: number) =>
      scheme === "dark"
        ? `rgba(235, 235, 235, ${alpha})`
        : `rgba(14, 16, 21, ${alpha})`,
    withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
    themedStyles: (build: (c: typeof colors) => object) => () => build(colors),
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const makeFile = (
  relative: string,
  additions: number,
  deletions: number,
): ChangedFile => ({
  relative,
  status: "modified",
  additions,
  deletions,
  lines: [{ kind: "hunk", text: "@@ -1 +1 @@", oldNumber: null, newNumber: null }],
});

const makeAgent = (
  name: string,
  status: AgentEntry["status"],
  extra: Partial<AgentEntry> = {},
): AgentEntry => ({
  sessionId: `sess-${name}`,
  name,
  title: `Task for ${name}`,
  harness: "claude",
  status,
  ...extra,
});

const makeOrch = (agents: AgentEntry[]): OrchestrationInfo => ({
  enabled: true,
  live: agents.some(
    (a) => a.status === "running" || a.status === "queued" || a.status === "blocked",
  ),
  driver: "host",
  agents,
  runningCount: agents.filter((a) => a.status === "running").length,
  blockedCount: agents.filter((a) => a.status === "blocked" || !!a.waiting).length,
  failedCount: agents.filter((a) => a.status === "failed").length,
});

describe("ChangesShelf pure helpers & UI", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.windowWidth = 390;
    mocks.windowHeight = 844;
    mocks.reducedMotion = false;
    mocks.scheme = "dark";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("computeDiffSquares always returns 5 slots and preserves minority add/del sides", () => {
    expect(computeDiffSquares(0, 0)).toEqual([
      "empty",
      "empty",
      "empty",
      "empty",
      "empty",
    ]);
    expect(computeDiffSquares(10, 0)).toEqual(["add", "add", "add", "add", "add"]);
    expect(computeDiffSquares(0, 12)).toEqual(["del", "del", "del", "del", "del"]);
    expect(computeDiffSquares(482, 37)).toEqual(["add", "add", "add", "add", "del"]);
    expect(computeDiffSquares(1, 500)).toEqual(["add", "del", "del", "del", "del"]);
    expect(computeDiffSquares(50, 50)).toHaveLength(5);
    expect(computeDiffSquares(50, 50).filter((s) => s === "add").length).toBeGreaterThanOrEqual(2);
    expect(computeDiffSquares(50, 50).filter((s) => s === "del").length).toBeGreaterThanOrEqual(2);
  });

  it("renders ChangesShelfPill with 5 squares and fires Light haptic on toggle", () => {
    const onPress = vi.fn();
    act(() =>
      root.render(
        <ChangesShelfPill
          fileCount={3}
          additions={184}
          deletions={42}
          open={false}
          onPress={onPress}
        />,
      ),
    );
    expect(host.textContent).toContain("+184");
    expect(host.textContent).toContain("-42");
    const addSquares = host.querySelectorAll('[data-bg="#00D492"]');
    const delSquares = host.querySelectorAll('[data-bg="#FF6467"]');
    expect(addSquares.length + delSquares.length).toBe(5);
    expect(addSquares.length).toBe(4);
    expect(delSquares.length).toBe(1);

    act(() => host.querySelector("button")!.click());
    expect(mocks.impactAsync).toHaveBeenCalledWith("light");
    expect(onPress).toHaveBeenCalledOnce();
  });

  it("guards Undo All with inline confirmation, triggers Keep All medium haptic, and falls back to read-only on older hosts", () => {
    const files = [
      makeFile("src/Composer.tsx", 120, 30),
      makeFile("src/ChangesShelf.tsx", 64, 12),
    ];
    const onReview = vi.fn();
    const onKeepAll = vi.fn();
    const onUndoAll = vi.fn();
    const onOpenFile = vi.fn();

    act(() =>
      root.render(
        <ChangesShelfCard
          open
          files={files}
          canKeepAll
          canUndoAll
          onReview={onReview}
          onKeepAll={onKeepAll}
          onUndoAll={onUndoAll}
          onOpenFile={onOpenFile}
        />,
      ),
    );

    const findBtn = (label: string) =>
      [...host.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === label || b.textContent === label,
      );

    expect(host.textContent).toContain("2 Files");
    expect(findBtn("Review")).toBeTruthy();
    expect(findBtn("Keep All")).toBeTruthy();
    expect(findBtn("Undo All")).toBeTruthy();

    // First tap on Undo All does NOT revert immediately — requires Confirm Undo.
    act(() => findBtn("Undo All")!.click());
    expect(mocks.notificationAsync).toHaveBeenCalledWith("warning");
    expect(onUndoAll).not.toHaveBeenCalled();
    expect(findBtn("Confirm Undo")).toBeTruthy();
    expect(findBtn("Cancel")).toBeTruthy();

    // Canceling restores the default bar without calling onUndoAll.
    act(() => findBtn("Cancel")!.click());
    expect(onUndoAll).not.toHaveBeenCalled();
    expect(findBtn("Undo All")).toBeTruthy();

    // Re-trigger and confirm actually invokes onUndoAll.
    act(() => findBtn("Undo All")!.click());
    act(() => findBtn("Confirm Undo")!.click());
    expect(onUndoAll).toHaveBeenCalledOnce();

    // Keep All triggers Medium haptic.
    act(() => findBtn("Keep All")!.click());
    expect(mocks.impactAsync).toHaveBeenCalledWith("medium");
    expect(onKeepAll).toHaveBeenCalledOnce();

    // Tapping a file calls onOpenFile.
    act(() => findBtn("src/Composer.tsx, +120 -30")!.click());
    expect(onOpenFile).toHaveBeenCalledWith(files[0]);

    // Older-host read-only fallback omits Keep All / Undo All and routes directly via keepDiff + router.push.
    act(() =>
      root.render(
        <ChangesShelfCard
          open
          files={files}
          canKeepAll={false}
          canUndoAll={false}
        />,
      ),
    );
    expect(findBtn("Keep All")).toBeUndefined();
    expect(findBtn("Undo All")).toBeUndefined();
    expect(findBtn("Review")).toBeTruthy();
    act(() => findBtn("src/ChangesShelf.tsx, +64 -12")!.click());
    expect(mocks.keepDiff).toHaveBeenCalledWith(files[1]);
    expect(mocks.routerPush).toHaveBeenCalledWith({
      pathname: "/diff",
      params: { id: "diff-src/ChangesShelf.tsx" },
    });

    // Unmounting ChangesShelfCard cancels in-flight progress animation cleanly.
    act(() => root.unmount());
    expect(mocks.cancelAnimation).toHaveBeenCalled();
    root = createRoot(host);
  });
});

describe("ContextMeterPill & ContextMeterPopover", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.windowWidth = 390;
    mocks.windowHeight = 844;
    mocks.keyboardVisible = false;
    mocks.keyboardHeight = 0;
    mocks.scheme = "dark";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("formats tokens, thresholds, and expiry copy cleanly", () => {
    expect(formatCompactTokens(292_000)).toBe("292k");
    expect(formatCompactTokens(1_000_000)).toBe("1M");
    expect(formatCompactTokens(850)).toBe("850");
    expect(contextUsageRatio(null)).toBeNull();
    expect(contextUsageRatio({ used: 100, window: 0 })).toBeNull();
    expect(contextMeterTone(0.74)).toBe("neutral");
    expect(contextMeterTone(0.75)).toBe("caution");
    expect(contextMeterTone(0.9)).toBe("danger");
    expect(formatCacheExpiry(252)).toBe("Cache expires in 4m 12s");
    expect(formatCacheExpiry(45)).toBe("Cache expires in under a minute");
    expect(formatCacheExpiry(0)).toBe("Cache expired");
  });

  it("returns null cleanly on older hosts without contextUsage and respects color thresholds", () => {
    act(() =>
      root.render(
        <ContextMeterPill contextUsage={null} open={false} onPress={vi.fn()} />,
      ),
    );
    expect(host.innerHTML).toBe("");

    // Neutral (<75%)
    act(() =>
      root.render(
        <ContextMeterPill
          contextUsage={{ used: 290_000, window: 1_000_000 }}
          open={false}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("29%");
    const neutralCircles = host.querySelectorAll("circle");
    expect(neutralCircles[1].getAttribute("data-stroke")).toBe(
      "rgba(235, 235, 235, 0.45)",
    );

    // Caution (>=75%)
    act(() =>
      root.render(
        <ContextMeterPill
          contextUsage={{ used: 780_000, window: 1_000_000 }}
          open={false}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("78%");
    expect(host.querySelectorAll("circle")[1].getAttribute("data-stroke")).toBe(
      "#F5A524",
    );

    // Danger (>=90%)
    act(() =>
      root.render(
        <ContextMeterPill
          contextUsage={{ used: 920_000, window: 1_000_000 }}
          open={false}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("92%");
    expect(host.querySelectorAll("circle")[1].getAttribute("data-stroke")).toBe(
      "#FF5454",
    );
  });

  it("ticks live 1Hz Claude idle TTL countdown, displays cache hit telemetry, and pauses when closed/busy/non-Claude", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const usage: ContextUsage = { used: 292_000, window: 1_000_000 };
    const cacheHit: CacheHitInfo = {
      latestPct: 94,
      sessionPct: 68,
      expiresAt: Date.now() + 252_000, // 4m 12s
    };
    const onDismiss = vi.fn();

    act(() =>
      root.render(
        <ContextMeterPopover
          open
          contextUsage={usage}
          cacheHit={cacheHit}
          harness="claude"
          busy={false}
          onDismiss={onDismiss}
        />,
      ),
    );

    expect(host.textContent).toContain("292k / 1M · 29% context");
    expect(host.textContent).toContain("94% cache hit");
    expect(host.textContent).toContain("Latest turn · 68% this session");
    expect(host.textContent).toContain("Cache expires in 4m 12s");

    // Renders in a full-screen transparent Modal respecting safe-area bottom inset (34 + 104 = 138)
    // and tapping the full-screen backdrop dismisses it reliably.
    const modal = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(modal).not.toBeNull();
    expect(modal.getAttribute("data-transparent")).toBe("true");
    expect(host.querySelector('[data-bottom="138"]')).not.toBeNull();
    const dismissBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label="Dismiss context details"]',
    )!;
    expect(dismissBtn).not.toBeNull();
    act(() => dismissBtn.click());
    expect(onDismiss).toHaveBeenCalledOnce();

    act(() => vi.advanceTimersByTime(1000));
    expect(host.textContent).toContain("Cache expires in 4m 11s");

    // Advance into under-a-minute range
    act(() => vi.advanceTimersByTime(210_000));
    expect(host.textContent).toContain("Cache expires in under a minute");

    // Advance past expiry
    act(() => vi.advanceTimersByTime(45_000));
    expect(host.textContent).toContain("Cache expired");

    // Non-Claude or busy hides TTL line
    act(() =>
      root.render(
        <ContextMeterPopover
          open
          contextUsage={usage}
          cacheHit={cacheHit}
          harness="codex"
          busy={false}
          onDismiss={onDismiss}
        />,
      ),
    );
    expect(host.textContent).not.toContain("Cache exp");

    // Expired amber dot renders on ContextMeterPill for idle Claude past expiresAt
    act(() =>
      root.render(
        <ContextMeterPill
          contextUsage={usage}
          cacheHit={{ latestPct: 94, expiresAt: Date.now() - 1000 }}
          harness="claude"
          busy={false}
          open={false}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(
      host.querySelector('[aria-label="Context window 29% used, prompt cache expired"]'),
    ).not.toBeNull();
  });

  it("renders compact 28×28 circular iconOnly ring without percentage text while keeping accessibility, haptics, and expired dot", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const onPress = vi.fn();
    const usage: ContextUsage = { used: 420_000, window: 1_000_000 };

    act(() =>
      root.render(
        <ContextMeterPill
          iconOnly
          contextUsage={usage}
          cacheHit={{ latestPct: 90, expiresAt: Date.now() - 1000 }}
          harness="claude"
          busy={false}
          open
          onPress={onPress}
        />,
      ),
    );

    const btn = host.querySelector<HTMLButtonElement>(
      '[aria-label="Context window 42% used, prompt cache expired"]',
    )!;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(btn.getAttribute("data-width")).toBe("28");
    expect(btn.getAttribute("data-height")).toBe("28");
    expect(btn.textContent).toBe("");
    expect(btn.querySelector("[data-context-svg]")?.getAttribute("data-size")).toBe("15");
    expect(btn.querySelector('[data-bg="#F5A524/0.85"]')).not.toBeNull();

    act(() => btn.click());
    expect(mocks.impactAsync).toHaveBeenCalledWith("light");
    expect(onPress).toHaveBeenCalledOnce();
  });

  it("lifts ContextMeterPopover above the open keyboard and clamps on small screens while keeping resting clearance when closed", () => {
    const usage: ContextUsage = { used: 300_000, window: 1_000_000 };

    // Keyboard closed -> resting clearance (safe-area bottom 34 + 104 = 138).
    mocks.keyboardVisible = false;
    mocks.keyboardHeight = 0;
    mocks.windowHeight = 844;
    act(() =>
      root.render(
        <ContextMeterPopover open contextUsage={usage} onDismiss={vi.fn()} />,
      ),
    );
    expect(host.querySelector('[data-bottom="138"]')).not.toBeNull();

    // Keyboard open on standard 844pt viewport (336 + 196 = 532 > 336).
    mocks.keyboardVisible = true;
    mocks.keyboardHeight = 336;
    act(() =>
      root.render(
        <ContextMeterPopover open contextUsage={usage} onDismiss={vi.fn()} />,
      ),
    );
    const openCard = host.querySelector<HTMLElement>("[data-bottom]");
    expect(openCard).not.toBeNull();
    expect(Number(openCard!.getAttribute("data-bottom"))).toBe(532);
    expect(Number(openCard!.getAttribute("data-bottom"))).toBeGreaterThan(
      mocks.keyboardHeight,
    );

    // Small 667pt viewport clamps expanded bottom at windowHeight - 220 = 447 so card never clips off-top.
    mocks.windowHeight = 667;
    mocks.keyboardHeight = 291;
    act(() =>
      root.render(
        <ContextMeterPopover open contextUsage={usage} onDismiss={vi.fn()} />,
      ),
    );
    expect(host.querySelector('[data-bottom="447"]')).not.toBeNull();
  });
});

describe("ComposerLedge 3-item coordination, SubagentDock chips & blocking coexistence", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const renderLedge = (props: Partial<ComposerLedgeProps> = {}) => {
    act(() => root.render(<ComposerLedge {...props} />));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.windowWidth = 390;
    mocks.windowHeight = 844;
    mocks.reducedMotion = false;
    mocks.scheme = "dark";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("renders null when empty and hides ChangesShelfPill while busy", () => {
    renderLedge({});
    expect(host.innerHTML).toBe("");

    const review: SessionReview = {
      files: [makeFile("a.ts", 10, 2)],
      additions: 10,
      deletions: 2,
      canKeepAll: true,
      canUndoAll: true,
    };
    renderLedge({ review, busy: true });
    expect(host.innerHTML).toBe("");
  });

  it("enforces One Open Ledge at a Time across ChangesShelf, ContextMeter, and SubagentDock", () => {
    const onActiveLedgeChange = vi.fn();
    const onOpenAgents = vi.fn();
    const review: SessionReview = {
      files: [makeFile("src/app.ts", 40, 10)],
      additions: 40,
      deletions: 10,
      canKeepAll: true,
      canUndoAll: true,
    };
    const orch = makeOrch([makeAgent("api", "running")]);
    const contextUsage: ContextUsage = { used: 292_000, window: 1_000_000 };

    renderLedge({
      review,
      orchestration: orch,
      contextUsage,
      onActiveLedgeChange,
      onOpenAgents,
    });

    // Zero /btw anywhere and every agent chip uses exact share icon (never branch)
    expect(host.textContent).not.toContain("/btw");
    expect(host.querySelector('[data-icon="share"]')).not.toBeNull();
    expect(host.querySelector('[data-icon="branch"]')).toBeNull();

    // Open ChangesShelf
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="1 changed file: +40 -10"]')!
        .click(),
    );
    expect(onActiveLedgeChange).toHaveBeenLastCalledWith("changes");
    expect(host.textContent).toContain("1 File");

    // Opening ContextMeter automatically folds ChangesShelf
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="Context window 29% used"]')!
        .click(),
    );
    expect(onActiveLedgeChange).toHaveBeenLastCalledWith("context");
    expect(host.textContent).toContain("292k / 1M · 29% context");
    expect(host.textContent).not.toContain("1 File");

    // Tapping SubagentDock chip folds ContextMeter and opens agents panel
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label*="Agent api"]')!
        .click(),
    );
    expect(onActiveLedgeChange).toHaveBeenLastCalledWith("agents");
    expect(onOpenAgents).toHaveBeenCalledWith(orch.agents[0]);
    expect(host.textContent).not.toContain("292k / 1M · 29% context");
  });

  it("caps SubagentDock chips to 2 on <400pt and 3 on >=400pt, renders 1Hz clock vs TerminalSpinner fallback, and lingers Done for 2s", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
    expect(formatElapsedClock(42)).toBe("42s");
    expect(formatElapsedClock(74)).toBe("1m 14s");

    const agents = [
      makeAgent("blocked-a", "blocked", { waiting: "approval" }),
      makeAgent("clocked-b", "running", { startedAt: Date.now() - 74_000 }),
      makeAgent("legacy-c", "running"),
      makeAgent("failed-d", "failed"),
    ];

    // Compact width (<400pt): 2 visible chips + "+2" overflow
    mocks.windowWidth = 375;
    renderLedge({ orchestration: makeOrch(agents) });
    expect(host.textContent).toContain("blocked-a");
    expect(host.textContent).toContain("clocked-b");
    expect(host.textContent).toContain("1m 14s");
    expect(host.textContent).not.toContain("legacy-c");
    expect(host.textContent).toContain("+2");

    // Live 1Hz clock ticks to 1m 15s
    act(() => vi.advanceTimersByTime(1000));
    expect(host.textContent).toContain("1m 15s");

    // Wide phone / iPad (>=400pt): 3 visible chips + "+1" overflow, showing TerminalSpinner fallback on legacy-c
    mocks.windowWidth = 430;
    renderLedge({ orchestration: makeOrch(agents) });
    expect(host.textContent).toContain("legacy-c");
    expect(host.querySelector("[data-terminal-spinner]")).not.toBeNull();
    expect(host.textContent).toContain("+1");

    // 2s Done linger after a running agent completes before folding away cleanly
    renderLedge({ orchestration: makeOrch([makeAgent("solo", "running")]) });
    expect(host.textContent).toContain("solo");

    renderLedge({ orchestration: makeOrch([makeAgent("solo", "completed")]) });
    expect(host.textContent).toContain("solo");
    expect(host.querySelector('[data-icon="check"]')).not.toBeNull();
    expect(host.querySelector('[data-icon="share"]')).not.toBeNull();

    act(() => vi.advanceTimersByTime(1000));
    // Re-rendering with a fresh snapshot mid-linger must not cancel the 2s expiry.
    renderLedge({ orchestration: makeOrch([makeAgent("solo", "completed")]) });
    expect(host.textContent).toContain("solo");

    act(() => vi.advanceTimersByTime(900));
    expect(host.textContent).toContain("solo");

    act(() => vi.advanceTimersByTime(200));
    expect(host.innerHTML).toBe("");
  });

  it("folds non-blocking ledges and collapses SubagentDock into a 36pt coexistence strip when hasBlockingCard is true", () => {
    const onActiveLedgeChange = vi.fn<(next: ActiveLedge) => void>();
    const onOpenAgents = vi.fn();
    const review: SessionReview = {
      files: [makeFile("a.ts", 12, 3)],
      additions: 12,
      deletions: 3,
    };
    const orch = makeOrch([
      makeAgent("appr-1", "blocked", { waiting: "approval" }),
      makeAgent("work-1", "running"),
    ]);

    renderLedge({
      review,
      orchestration: orch,
      contextUsage: { used: 100_000, window: 1_000_000 },
      activeLedge: "changes",
      hasBlockingCard: true,
      onActiveLedgeChange,
      onOpenAgents,
    });

    expect(onActiveLedgeChange).toHaveBeenCalledWith("none");
    expect(host.textContent).toContain("1 agent needs you · 1 working");
    expect(host.textContent).not.toContain("+12");
    expect(host.textContent).not.toContain("10%");
    expect(host.querySelector('[data-icon="share"]')).not.toBeNull();

    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label*="Open agents panel"]')!
        .click(),
    );
    expect(onOpenAgents).toHaveBeenCalledOnce();
  });

  it("renders ComposerLedge trigger bar on a frosted LiquidView surface in dark and light themes without transparent inkFill03", () => {
    const review: SessionReview = {
      files: [makeFile("src/ComposerLedge.tsx", 9488, 0)],
      additions: 9488,
      deletions: 0,
    };
    const orch = makeOrch([
      makeAgent("mobile-c", "running"),
      makeAgent("mobile-t", "running"),
    ]);
    const contextUsage: ContextUsage = { used: 320_000, window: 1_000_000 };

    mocks.scheme = "dark";
    renderLedge({ review, orchestration: orch, contextUsage });

    const darkGlass = host.querySelector<HTMLElement>('[data-liquid-view="true"]');
    expect(darkGlass).not.toBeNull();
    expect(darkGlass!.getAttribute("data-tint")).toBe("rgba(12, 13, 18, 0.84)");
    expect(darkGlass!.getAttribute("data-radius")).toBe("18");
    expect(darkGlass!.getAttribute("data-height")).toBe("36");
    expect(darkGlass!.getAttribute("data-shadow-opacity")).toBe("0.34");
    expect(darkGlass!.getAttribute("data-bg")).toBeNull();
    expect(host.querySelector('[data-bg="rgba(235, 235, 235, 0.03)"]')).toBeNull();

    mocks.scheme = "light";
    renderLedge({ review, orchestration: orch, contextUsage });

    const lightGlass = host.querySelector<HTMLElement>('[data-liquid-view="true"]');
    expect(lightGlass).not.toBeNull();
    expect(lightGlass!.getAttribute("data-tint")).toBe("rgba(246, 247, 249, 0.88)");
    expect(lightGlass!.getAttribute("data-radius")).toBe("18");
    expect(lightGlass!.getAttribute("data-height")).toBe("36");
    expect(lightGlass!.getAttribute("data-shadow-opacity")).toBe("0.1");
    expect(host.querySelector('[data-bg="rgba(235, 235, 235, 0.03)"]')).toBeNull();
  });

  it("renders blocking-card coexistStrip on a frosted LiquidView surface and preserves button accessibility and press callback", () => {
    const onOpenAgents = vi.fn();
    const orch = makeOrch([
      makeAgent("mobile-c", "blocked", { waiting: "approval" }),
      makeAgent("mobile-t", "running"),
    ]);

    mocks.scheme = "dark";
    renderLedge({
      orchestration: orch,
      hasBlockingCard: true,
      onOpenAgents,
    });

    const darkStrip = host.querySelector<HTMLButtonElement>(
      'button[data-liquid-view="true"]',
    );
    expect(darkStrip).not.toBeNull();
    expect(darkStrip!.getAttribute("data-tint")).toBe("rgba(12, 13, 18, 0.84)");
    expect(darkStrip!.getAttribute("data-radius")).toBe("18");
    expect(darkStrip!.getAttribute("data-height")).toBe("36");
    expect(darkStrip!.getAttribute("data-bg")).toBeNull();
    expect(darkStrip!.getAttribute("aria-label")).toBe(
      "1 agent needs you · 1 working. Open agents panel",
    );
    expect(host.querySelector('[data-bg="rgba(235, 235, 235, 0.03)"]')).toBeNull();

    act(() => darkStrip!.click());
    expect(onOpenAgents).toHaveBeenCalledOnce();

    mocks.scheme = "light";
    renderLedge({
      orchestration: orch,
      hasBlockingCard: true,
      onOpenAgents,
    });

    const lightStrip = host.querySelector<HTMLButtonElement>(
      'button[data-liquid-view="true"]',
    );
    expect(lightStrip).not.toBeNull();
    expect(lightStrip!.getAttribute("data-tint")).toBe("rgba(246, 247, 249, 0.88)");
    expect(lightStrip!.getAttribute("data-shadow-opacity")).toBe("0.1");
  });

  it("hides duplicate ContextMeterPill when hideContextTrigger is true while still hosting ContextMeterPopover without an empty bar", () => {
    const onActiveLedgeChange = vi.fn<(next: ActiveLedge) => void>();
    const contextUsage: ContextUsage = { used: 292_000, window: 1_000_000 };
    const cacheHit: CacheHitInfo = { latestPct: 88, sessionPct: 62 };

    // No changes, no agents, context closed -> returns null cleanly (no empty frosted bar).
    renderLedge({
      contextUsage,
      cacheHit,
      hideContextTrigger: true,
      activeLedge: "none",
      onActiveLedgeChange,
    });
    expect(host.innerHTML).toBe("");

    // No changes, no agents, activeLedge="context" -> hosts ContextMeterPopover with NO empty frosted bar or trigger pill.
    renderLedge({
      contextUsage,
      cacheHit,
      hideContextTrigger: true,
      activeLedge: "context",
      onActiveLedgeChange,
    });
    expect(host.querySelector('[data-liquid-view="true"]')).toBeNull();
    expect(host.querySelector('[aria-label^="Context window"]')).toBeNull();
    expect(host.textContent).toContain("292k / 1M · 29% context");
    expect(host.textContent).toContain("88% cache hit");

    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="Dismiss context details"]')!
        .click(),
    );
    expect(onActiveLedgeChange).toHaveBeenCalledWith("none");

    // With changes present, frosted bar renders ChangesShelfPill only (no duplicate ContextMeterPill).
    const review: SessionReview = {
      files: [makeFile("src/app.ts", 20, 4)],
      additions: 20,
      deletions: 4,
    };
    renderLedge({
      review,
      contextUsage,
      hideContextTrigger: true,
      activeLedge: "context",
      onActiveLedgeChange,
    });
    expect(host.querySelector('[data-liquid-view="true"]')).not.toBeNull();
    expect(host.textContent).toContain("+20");
    expect(host.querySelector('[aria-label^="Context window"]')).toBeNull();
    expect(host.textContent).toContain("292k / 1M · 29% context");
  });

  it("routes SubagentChip taps with sessionId to onOpenAgentSheet while keeping overflow, sessionless queued agents, and coexistStrip on onOpenAgents", () => {
    const onActiveLedgeChange = vi.fn<(next: ActiveLedge) => void>();
    const onOpenAgents = vi.fn();
    const onOpenAgentSheet = vi.fn();
    const review: SessionReview = {
      files: [makeFile("src/app.ts", 12, 2)],
      additions: 12,
      deletions: 2,
    };
    const runningWithSession = makeAgent("api", "running");
    const queuedWithoutSession: AgentEntry = {
      name: "queued-worker",
      title: "Waiting to start",
      harness: "claude",
      status: "queued",
    };
    const overflowWorker = makeAgent("extra", "queued");
    const orch = makeOrch([runningWithSession, queuedWithoutSession, overflowWorker]);

    // Compact width (<400pt): shows 2 chips (api, queued-worker) + "+1" overflow.
    mocks.windowWidth = 375;
    renderLedge({
      review,
      orchestration: orch,
      activeLedge: "changes",
      onActiveLedgeChange,
      onOpenAgents,
      onOpenAgentSheet,
    });

    // Tapping SubagentChip with sessionId folds non-blocking ledge to "none" and calls onOpenAgentSheet.
    const apiBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label="Agent api, Working. Open agent chat"]',
    )!;
    expect(apiBtn).not.toBeNull();
    act(() => apiBtn.click());
    expect(mocks.impactAsync).toHaveBeenCalledWith("light");
    expect(onActiveLedgeChange).toHaveBeenLastCalledWith("none");
    expect(onOpenAgentSheet).toHaveBeenCalledWith(runningWithSession);
    expect(onOpenAgents).not.toHaveBeenCalled();

    // Tapping queued agent without sessionId keeps all-agents panel behavior.
    const queuedBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label="Agent queued-worker, Queued. Open agents panel"]',
    )!;
    expect(queuedBtn).not.toBeNull();
    act(() => queuedBtn.click());
    expect(onActiveLedgeChange).toHaveBeenLastCalledWith("agents");
    expect(onOpenAgents).toHaveBeenCalledWith(queuedWithoutSession);
    expect(onOpenAgentSheet).toHaveBeenCalledTimes(1);

    // Tapping "+1" overflow keeps all-agents panel behavior.
    const overflowBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label="1 more agent. Open agents panel"]',
    )!;
    expect(overflowBtn).not.toBeNull();
    act(() => overflowBtn.click());
    expect(onActiveLedgeChange).toHaveBeenLastCalledWith("agents");
    expect(onOpenAgents).toHaveBeenLastCalledWith(undefined);
    expect(onOpenAgentSheet).toHaveBeenCalledTimes(1);

    // Blocking coexistStrip still opens all-agents panel via onOpenAgents.
    renderLedge({
      orchestration: orch,
      hasBlockingCard: true,
      onActiveLedgeChange,
      onOpenAgents,
      onOpenAgentSheet,
    });
    const coexistBtn = host.querySelector<HTMLButtonElement>(
      'button[data-liquid-view="true"]',
    )!;
    act(() => coexistBtn.click());
    expect(onActiveLedgeChange).toHaveBeenLastCalledWith("agents");
    expect(onOpenAgents).toHaveBeenCalledTimes(3);
    expect(onOpenAgentSheet).toHaveBeenCalledTimes(1);
  });
});
