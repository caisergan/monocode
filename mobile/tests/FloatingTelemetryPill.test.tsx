import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { SharedValue } from "react-native-reanimated";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FloatingTelemetryPill,
  type BlockedTelemetryItem,
  type TelemetryUsageSlide,
} from "@/features/models/FloatingTelemetryPill";
import { clearAccountUsageCacheForTests } from "@/features/models/useAccountUsage";
import {
  setShowRemainingUsage,
  setShowUsageBar,
} from "@/features/settings/usageBar";

const mocks = vi.hoisted(() => ({
  keyboardVisible: false,
  command: vi.fn(),
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  withSpring: vi.fn((value: unknown, _config?: unknown) => value),
  lastPanHandlers: {} as {
    activeOffsetX?: [number, number];
    onTouchesDown?: () => void;
    onStart?: () => void;
    onUpdate?: (event: { translationX: number }) => void;
    onEnd?: (event: { translationX: number; velocityX: number }) => void;
    onFinalize?: (event?: unknown, success?: boolean) => void;
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: {
    isReduceTransparencyEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  View: ({
    children,
    pointerEvents,
    accessibilityElementsHidden,
  }: {
    children?: ReactNode;
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
  }) => (
    <div
      data-pointer-events={pointerEvents}
      aria-hidden={accessibilityElementsHidden || undefined}
    >
      {children}
    </div>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityRole,
    disabled,
  }: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    disabled?: boolean;
  }) => (
    <button
      onClick={onPress}
      disabled={disabled}
      aria-label={accessibilityLabel}
      role={accessibilityRole}
    >
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
  StyleSheet: {
    hairlineWidth: 1,
    absoluteFill: {},
    create: <T,>(styles: T) => styles,
  },
}));

vi.mock("expo-haptics", () => ({
  selectionAsync: mocks.selectionAsync,
  impactAsync: mocks.impactAsync,
  notificationAsync: mocks.notificationAsync,
  ImpactFeedbackStyle: { Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Warning: "warning" },
}));

vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: () => null,
    setItem: vi.fn(async () => {}),
  },
}));

vi.mock("expo-linear-gradient", () => ({
  LinearGradient: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("expo-blur", () => ({
  BlurView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("expo-glass-effect", () => ({
  GlassView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  isLiquidGlassAvailable: () => false,
}));

vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: (selector: (state: { isVisible: boolean }) => boolean) =>
    selector({ isVisible: mocks.keyboardVisible }),
}));

vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  return {
    default: {
      View: ({
        children,
        pointerEvents,
        accessibilityElementsHidden,
      }: {
        children?: ReactNode;
        pointerEvents?: string;
        accessibilityElementsHidden?: boolean;
      }) => (
        <div
          data-pointer-events={pointerEvents}
          aria-hidden={accessibilityElementsHidden || undefined}
        >
          {children}
        </div>
      ),
    },
    cancelAnimation: () => {},
    Easing: {
      bezier: () => () => 0,
      linear: () => 0,
      in: () => () => 0,
      cubic: () => 0,
    },
    ReduceMotion: { System: "system" },
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    useSharedValue: <T,>(initial: T) =>
      useState(() => {
        let current = initial;
        return {
          get: () => current,
          set: (next: T) => {
            current = next;
          },
        };
      })[0],
    withRepeat: <T,>(value: T) => value,
    withSpring: <T,>(value: T, config?: unknown) =>
      mocks.withSpring(value, config) as T,
    withTiming: <T,>(value: T) => value,
  };
});

vi.mock("react-native-gesture-handler", () => ({
  Gesture: {
    Pan: () => {
      const handlers: typeof mocks.lastPanHandlers = {};
      mocks.lastPanHandlers = handlers;
      const self: Record<string, unknown> = {};
      self.enabled = () => self;
      self.activeOffsetX = (range: [number, number]) => {
        handlers.activeOffsetX = range;
        return self;
      };
      self.failOffsetY = () => self;
      self.onTouchesDown = (fn: () => void) => {
        handlers.onTouchesDown = fn;
        return self;
      };
      self.onStart = (fn: () => void) => {
        handlers.onStart = fn;
        return self;
      };
      self.onUpdate = (fn: (event: { translationX: number }) => void) => {
        handlers.onUpdate = fn;
        return self;
      };
      self.onEnd = (
        fn: (event: { translationX: number; velocityX: number }) => void,
      ) => {
        handlers.onEnd = fn;
        return self;
      };
      self.onFinalize = (fn: (event?: unknown, success?: boolean) => void) => {
        handlers.onFinalize = fn;
        return self;
      };
      return self;
    },
  },
  GestureDetector: ({ children }: { children?: ReactNode }) => <>{children}</>,
  GestureHandlerRootView: ({ children }: { children?: ReactNode }) => (
    <div data-gh-root>{children}</div>
  ),
}));

vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
    fn(...args),
}));

vi.mock("react-native-svg", () => {
  const Svg = ({ children }: { children?: ReactNode }) => <svg>{children}</svg>;
  return {
    default: Svg,
    Svg,
    Path: () => <path />,
    Circle: ({ stroke }: { stroke?: string }) => (
      <circle data-stroke={stroke} />
    ),
  };
});

vi.mock("@/ui/Icon", () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));

vi.mock("@/ui/OrbitalRing", () => ({
  OrbitalRing: ({ tone }: { tone?: string }) => (
    <span data-orbital-ring={tone ?? "working"} />
  ),
}));

vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: {
      desktop: {
        fingerprint: "pill-desktop",
        deviceId: "pill-device",
        machine: false,
      },
    },
    command: mocks.command,
  }),
}));

vi.mock("@/ui/theme", () => {
  const colors = {
    background: "#07080A",
    content: "#EBEBEB",
    inkStrong: "#F4F5F7",
    muted: "#A1A6B2",
    faint: "#737782",
    accent: "#F4F5F7",
    caution: "#F5A524",
    deletions: "#FF6467",
    signalGreen: "#18E642",
    signalCrimson: "#FF5454",
    surface: "#121318",
    stroke: "rgba(235, 235, 235, 0.08)",
    inverse: "#07080A",
  };
  return {
    useColors: () => colors,
    useScheme: () => "dark",
    withAlpha: (color: string) => color,
    contentAlpha: (_scheme: string, alpha: number) =>
      `rgba(235, 235, 235, ${alpha})`,
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    radii: { pill: 999, card: 20, row: 12 },
    themedStyles: (create: (value: typeof colors) => object) => () =>
      create(colors),
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_SLIDES: TelemetryUsageSlide[] = [
  {
    providerId: "codex",
    label: "Codex",
    percent: 97,
    usedPercent: 3,
    tone: "ready",
    resetLabel: "6d left",
    mode: "remaining",
  },
  {
    providerId: "claude",
    label: "Claude",
    percent: 72,
    usedPercent: 28,
    tone: "ready",
    resetLabel: "4h left",
    mode: "remaining",
  },
  {
    providerId: "antigravity",
    label: "Antigravity",
    percent: 16,
    usedPercent: 84,
    tone: "low",
    resetLabel: "12h left",
    mode: "remaining",
  },
];

describe("FloatingTelemetryPill (Layer 4)", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    clearAccountUsageCacheForTests();
    mocks.keyboardVisible = false;
    mocks.lastPanHandlers = {};
    mocks.command.mockResolvedValue({ accounts: {} });
    setShowUsageBar(true);
    setShowRemainingUsage(false);
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => act(() => root.unmount()));

  it("prioritizes Priority 1 amber triage even when showUsageBar is disabled", () => {
    setShowUsageBar(false);
    const blocked: BlockedTelemetryItem[] = [
      { id: "b1", name: "builder-agent", kind: "approval" },
      { id: "b2", name: "test-runner", kind: "question" },
    ];
    const onPressBlocked = vi.fn();

    act(() => {
      root.render(
        <FloatingTelemetryPill
          blockedItems={blocked}
          slides={SAMPLE_SLIDES}
          onPressBlocked={onPressBlocked}
        />,
      );
    });

    expect(
      container.querySelector('[data-orbital-ring="caution"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain(
      "2 Needs You · builder-agent · Review ↗",
    );

    const btn = container.querySelector("button")!;
    act(() => btn.click());
    expect(onPressBlocked).toHaveBeenCalledWith(blocked[0]);
    expect(mocks.notificationAsync).toHaveBeenCalledWith("warning");
  });

  it("shows offline reconnecting state and calls onPressOffline when tapped", () => {
    const onPressOffline = vi.fn();
    act(() => {
      root.render(
        <FloatingTelemetryPill
          offline
          hostName="MacBook Pro"
          slides={SAMPLE_SLIDES}
          onPressOffline={onPressOffline}
        />,
      );
    });

    expect(container.textContent).toContain("Reconnecting to MacBook Pro...");
    expect(
      container.querySelector('[data-orbital-ring="caution"]'),
    ).not.toBeNull();

    const btn = container.querySelector("button")!;
    act(() => btn.click());
    expect(onPressOffline).toHaveBeenCalledOnce();
  });

  it("renders Priority 2 active run slide alongside swipeable provider usage slides", () => {
    const onPressActiveRuns = vi.fn();
    const onOpenUsageDeck = vi.fn();

    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          showActiveRunSlide
          activeRunsCount={2}
          activeRunLabel="Codex"
          slides={SAMPLE_SLIDES}
          onPressActiveRuns={onPressActiveRuns}
          onOpenUsageDeck={onOpenUsageDeck}
        />,
      );
    });

    expect(
      container.querySelector('[data-orbital-ring="working"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("2 running · Codex · Tap to inspect");

    const mainBtn = container.querySelector(
      'button[aria-label="2 running · Codex · Tap to inspect"]',
    ) as HTMLButtonElement;
    act(() => mainBtn.click());
    expect(onPressActiveRuns).toHaveBeenCalledOnce();

    // Swiping left cycles to the next slide (Codex usage) with selection haptic.
    act(() => {
      mocks.lastPanHandlers.onEnd?.({ translationX: -50, velocityX: -300 });
    });
    expect(mocks.selectionAsync).toHaveBeenCalled();
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("97%");
    expect(container.textContent).toContain("6d left");
  });

  it("follows activeProvider, cycles providers on swipe/tap, and portals 1-tap to ModelPicker", () => {
    const onOpenUsageDeck = vi.fn();

    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="claude"
          slides={SAMPLE_SLIDES}
          onOpenUsageDeck={onOpenUsageDeck}
        />,
      );
    });

    expect(container.textContent).toContain("Claude");
    expect(container.textContent).toContain("72%");
    expect(container.textContent).toContain("4h left");
    expect(
      container.querySelector('circle[data-stroke="#18E642"]'),
    ).not.toBeNull();

    // Tapping opens UsageDeck focused on Claude.
    const mainBtn = container.querySelector(
      'button[aria-label="Claude · 72% · 4h left"]',
    ) as HTMLButtonElement;
    act(() => mainBtn.click());
    expect(onOpenUsageDeck).toHaveBeenCalledWith("claude");

    // Cycle button advances to Antigravity (low amber tone).
    const cycleBtn = container.querySelector(
      'button[aria-label="Next telemetry provider"]',
    ) as HTMLButtonElement;
    act(() => cycleBtn.click());
    expect(container.textContent).toContain("Antigravity");
    expect(container.textContent).toContain("16%");
    expect(
      container.querySelector('circle[data-stroke="#F5A524"]'),
    ).not.toBeNull();

    // Tapping now portals to Antigravity.
    const agyBtn = container.querySelector(
      'button[aria-label="Antigravity · 16% · 12h left"]',
    ) as HTMLButtonElement;
    act(() => agyBtn.click());
    expect(onOpenUsageDeck).toHaveBeenLastCalledWith("antigravity");

    // Changing activeProvider snaps back to the newly focused provider (`usage_follows_tab`).
    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
          onOpenUsageDeck={onOpenUsageDeck}
        />,
      );
    });
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("97%");
  });

  it("auto-tucks with pointerEvents=none when the keyboard is visible", () => {
    mocks.keyboardVisible = true;
    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
        />,
      );
    });

    const hiddenWrap = container.querySelector(
      '[data-pointer-events="none"][aria-hidden="true"]',
    );
    expect(hiddenWrap).not.toBeNull();
  });

  it("renders null cleanly when usage bar is disabled and no triage/active run is present", () => {
    setShowUsageBar(false);
    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
        />,
      );
    });
    expect(container.innerHTML).toBe("");

    // Also renders null when showUsageBar is enabled but zero slides are loaded.
    act(() => {
      setShowUsageBar(true);
      root.render(<FloatingTelemetryPill slides={[]} />);
    });
    expect(container.innerHTML).toBe("");
  });

  it("fetches only activeProvider eagerly on mount and loads secondary providers lazily on cycle or activation", async () => {
    mocks.command.mockImplementation(
      async (_op: string, params: { provider?: string }) => ({
        accounts: {
          default: {
            status: { tone: "ready", label: "Ready", detail: null },
            updatedAt: 1,
            stale: false,
            meters: [
              {
                title: "5h",
                usedPercent: params.provider === "claude" ? 28 : 3,
                percent: params.provider === "claude" ? 28 : 3,
                label:
                  params.provider === "claude" ? "28% used" : "3% used",
                reset:
                  params.provider === "claude"
                    ? "Resets in 4h"
                    : "Resets in 6d",
              },
            ],
          },
        },
      }),
    );

    setShowRemainingUsage(true);
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-1"
          activeProvider="codex"
          providers={["codex", "claude"]}
        />,
      );
      await Promise.resolve();
    });

    // Only the active provider ("codex") is fetched on mount; "claude" is deferred.
    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-1",
      provider: "codex",
    });
    expect(mocks.command).not.toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-1",
      provider: "claude",
    });
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("97%");
    expect(container.textContent).toContain("6d left");

    // Cycling the pill lazily fetches "claude" and switches to its live snapshot.
    const cycleBtn = container.querySelector(
      'button[aria-label="Next telemetry provider"]',
    ) as HTMLButtonElement | null;
    expect(cycleBtn).not.toBeNull();
    await act(async () => {
      cycleBtn!.click();
      await Promise.resolve();
    });

    expect(mocks.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-1",
      provider: "claude",
    });
    expect(container.textContent).toContain("Claude");
    expect(container.textContent).toContain("72%");
    expect(container.textContent).toContain("4h left");

    // Switching projects resets lazy expansion; changing activeProvider fetches only the new active provider.
    mocks.command.mockClear();
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-2"
          activeProvider="codex"
          providers={["codex", "claude", "antigravity"]}
        />,
      );
      await Promise.resolve();
    });
    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-2",
      provider: "codex",
    });

    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-2"
          activeProvider="claude"
          providers={["codex", "claude", "antigravity"]}
        />,
      );
      await Promise.resolve();
    });
    expect(mocks.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-2",
      provider: "claude",
    });
    expect(mocks.command).not.toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-2",
      provider: "antigravity",
    });
  });

  it("resolves the selected non-default account snapshot via selectedAccounts", async () => {
    mocks.command.mockResolvedValue({
      accounts: {
        default: {
          status: { tone: "ready", label: "Ready", detail: null },
          updatedAt: 1,
          stale: false,
          meters: [
            {
              title: "5h",
              usedPercent: 10,
              percent: 10,
              label: "10% used",
              reset: "Resets in 6d",
            },
          ],
        },
        "account-work": {
          status: { tone: "low", label: "Running low", detail: null },
          updatedAt: 1,
          stale: false,
          meters: [
            {
              title: "5h",
              usedPercent: 85,
              percent: 85,
              label: "85% used",
              reset: "Resets in 2h",
            },
          ],
        },
      },
    });

    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-1"
          activeProvider="codex"
          providers={["codex"]}
          selectedAccounts={{ codex: "account-work" }}
        />,
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("85%");
    expect(container.textContent).toContain("2h left");
    expect(
      container.querySelector('circle[data-stroke="#F5A524"]'),
    ).not.toBeNull();
  });

  it("fires zero accounts.usage RPCs and hides cleanly when usageSupported is false", async () => {
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-1"
          activeProvider="codex"
          providers={["codex", "claude"]}
          usageSupported={false}
        />,
      );
      await Promise.resolve();
    });

    expect(mocks.command).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe("");

    // Also verifies it does not fall back to [activeProvider] when providers is omitted.
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-1"
          activeProvider="codex"
          usageSupported={false}
        />,
      );
      await Promise.resolve();
    });

    expect(mocks.command).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe("");
  });

  it("reports dynamic visibility transitions via onVisibleChange and resets on unmount", () => {
    const onVisibleChange = vi.fn();

    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
          onVisibleChange={onVisibleChange}
        />,
      );
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(true);

    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={[]}
          onVisibleChange={onVisibleChange}
        />,
      );
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(false);

    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
          hidden
          onVisibleChange={onVisibleChange}
        />,
      );
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(false);

    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
          hidden={false}
          onVisibleChange={onVisibleChange}
        />,
      );
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(true);

    act(() => {
      root.unmount();
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(false);
    // Recreate root so afterEach unmount stays clean.
    root = createRoot(container);
  });

  it("coordinates pagerBlocked on onTouchesDown/onFinalize and avoids overwriting onEnd spring", () => {
    let blocked = false;
    const pagerBlocked = {
      get: () => blocked,
      set: (next: boolean) => {
        blocked = next;
      },
    } as unknown as SharedValue<boolean>;

    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
          pagerBlocked={pagerBlocked}
        />,
      );
    });

    // Horizontal activation threshold must stay strictly below ScenePager's 5px SWIPE_MIN_OFFSET.
    expect(mocks.lastPanHandlers.activeOffsetX).toEqual([-4, 4]);

    // Non-drag tap: blocks on touchesDown, unblocks on finalize without triggering spring.
    mocks.withSpring.mockClear();
    act(() => {
      mocks.lastPanHandlers.onTouchesDown?.();
    });
    expect(blocked).toBe(true);

    act(() => {
      mocks.lastPanHandlers.onFinalize?.({}, false);
    });
    expect(blocked).toBe(false);
    expect(mocks.withSpring).not.toHaveBeenCalled();

    // Successful swipe: onEnd starts spring; onFinalize(_, true) unblocks without overwriting it.
    mocks.withSpring.mockClear();
    mocks.withSpring.mockImplementationOnce(() => -17.5);
    act(() => {
      mocks.lastPanHandlers.onTouchesDown?.();
      mocks.lastPanHandlers.onStart?.();
      mocks.lastPanHandlers.onUpdate?.({ translationX: -30 });
      mocks.lastPanHandlers.onEnd?.({ translationX: -30, velocityX: -200 });
    });
    expect(mocks.withSpring).toHaveBeenCalledTimes(1);

    act(() => {
      mocks.lastPanHandlers.onFinalize?.({}, true);
    });
    expect(blocked).toBe(false);
    expect(mocks.withSpring).toHaveBeenCalledTimes(1);

    // Cancelled mid-drag: onFinalize(_, false) springs dragOffsetX back to 0 and unblocks.
    mocks.withSpring.mockClear();
    act(() => {
      mocks.lastPanHandlers.onTouchesDown?.();
      mocks.lastPanHandlers.onStart?.();
      mocks.lastPanHandlers.onUpdate?.({ translationX: -25 });
      mocks.lastPanHandlers.onFinalize?.({}, false);
    });
    expect(blocked).toBe(false);
    expect(mocks.withSpring).toHaveBeenCalledTimes(1);
    expect(mocks.withSpring).toHaveBeenCalledWith(0, expect.any(Object));
  });

  it("places portal ↗ strictly inside the main portal button and uses chevronRight on the cycle control", () => {
    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={SAMPLE_SLIDES}
        />,
      );
    });

    const mainBtn = container.querySelector(
      'button[aria-label="Codex · 97% · 6d left"]',
    ) as HTMLButtonElement | null;
    const cycleBtn = container.querySelector(
      'button[aria-label="Next telemetry provider"]',
    ) as HTMLButtonElement | null;

    expect(mainBtn).not.toBeNull();
    expect(cycleBtn).not.toBeNull();
    expect(mainBtn?.textContent).toContain("↗");
    expect(cycleBtn?.textContent).not.toContain("↗");
    expect(
      cycleBtn?.querySelector('[data-icon="chevronRight"]'),
    ).not.toBeNull();

    // Single-slide mode also keeps ↗ inside the main portal button.
    act(() => {
      root.render(
        <FloatingTelemetryPill
          activeProvider="codex"
          slides={[SAMPLE_SLIDES[0]]}
        />,
      );
    });

    const soloMainBtn = container.querySelector(
      'button[aria-label="Codex · 97% · 6d left"]',
    ) as HTMLButtonElement | null;
    expect(soloMainBtn?.textContent).toContain("↗");
    expect(
      container.querySelector('button[aria-label="Next telemetry provider"]'),
    ).toBeNull();
  });
  it("drops settled empty activeProvider without pushing a ghost checking slide and falls back to cached provider", async () => {
    mocks.command.mockImplementation(
      async (_op: string, params: { provider?: string }) => {
        if (params.provider === "claude") {
          return {
            accounts: {
              default: {
                status: { tone: "ready", label: "Ready", detail: null },
                updatedAt: 1,
                stale: false,
                meters: [
                  {
                    title: "5h",
                    usedPercent: 28,
                    percent: 28,
                    label: "28% used",
                    reset: "Resets in 4h",
                  },
                ],
              },
            },
          };
        }
        return { accounts: {} };
      },
    );

    setShowRemainingUsage(true);
    // 1. Mount with activeProvider="claude" so Claude usage is cached while expandedProviders stays false.
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-ghost"
          activeProvider="claude"
          providers={["codex", "claude"]}
        />,
      );
      await Promise.resolve();
    });

    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Claude");
    expect(container.textContent).toContain("72%");

    // 2. Switch activeProvider to "codex", which settles with empty accounts while !expandedProviders.
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-ghost"
          activeProvider="codex"
          providers={["codex", "claude"]}
        />,
      );
      await Promise.resolve();
    });

    expect(mocks.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-ghost",
      provider: "codex",
    });
    // Codex must NOT appear as a ghost checking/blank-ring slide; pill falls back cleanly to Claude.
    expect(container.textContent).not.toContain("Codex");
    expect(container.textContent).toContain("Claude");
    expect(container.textContent).toContain("72%");
    expect(
      container.querySelector('button[aria-label="Next telemetry provider"]'),
    ).toBeNull();
  });

  it("auto-expands to secondary providers on cold cache when primary settles empty or errors, while keeping fast path on success", async () => {
    const claudeUsage = {
      accounts: {
        default: {
          status: { tone: "ready", label: "Ready", detail: null },
          updatedAt: 1,
          stale: false,
          meters: [
            {
              title: "5h",
              usedPercent: 28,
              percent: 28,
              label: "28% used",
              reset: "Resets in 4h",
            },
          ],
        },
      },
    };
    const codexUsage = {
      accounts: {
        default: {
          status: { tone: "ready", label: "Ready", detail: null },
          updatedAt: 1,
          stale: false,
          meters: [
            {
              title: "5h",
              usedPercent: 3,
              percent: 3,
              label: "3% used",
              reset: "Resets in 6d",
            },
          ],
        },
      },
    };

    setShowRemainingUsage(true);

    // 1. Cold cache where primary ("codex") resolves empty -> auto-fallback probes "claude" and renders it.
    mocks.command.mockImplementation(
      async (_op: string, params: { provider?: string }) =>
        params.provider === "claude" ? claudeUsage : { accounts: {} },
    );

    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-fallback-empty"
          activeProvider="codex"
          providers={["codex", "claude"]}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.command).toHaveBeenCalledTimes(2);
    expect(mocks.command).toHaveBeenNthCalledWith(1, "accounts.usage", {
      projectId: "proj-fallback-empty",
      provider: "codex",
    });
    expect(mocks.command).toHaveBeenNthCalledWith(2, "accounts.usage", {
      projectId: "proj-fallback-empty",
      provider: "claude",
    });
    expect(container.textContent).toContain("Claude");
    expect(container.textContent).toContain("72%");
    expect(container.textContent).toContain("4h left");

    // 2. Cold cache where primary ("codex") rejects with error -> auto-fallback probes "claude" and renders it.
    clearAccountUsageCacheForTests();
    mocks.command.mockReset();
    mocks.command.mockImplementation(
      async (_op: string, params: { provider?: string }) => {
        if (params.provider === "codex") {
          throw new Error("codex probe failed");
        }
        return claudeUsage;
      },
    );

    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-fallback-error"
          activeProvider="codex"
          providers={["codex", "claude"]}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.command).toHaveBeenCalledTimes(2);
    expect(mocks.command).toHaveBeenNthCalledWith(1, "accounts.usage", {
      projectId: "proj-fallback-error",
      provider: "codex",
    });
    expect(mocks.command).toHaveBeenNthCalledWith(2, "accounts.usage", {
      projectId: "proj-fallback-error",
      provider: "claude",
    });
    expect(container.textContent).toContain("Claude");
    expect(container.textContent).toContain("72%");

    // 3. Cold cache where ALL providers settle empty -> hides cleanly with no retry loop.
    clearAccountUsageCacheForTests();
    mocks.command.mockReset();
    mocks.command.mockResolvedValue({ accounts: {} });

    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-all-empty"
          activeProvider="codex"
          providers={["codex", "claude"]}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.command).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).toBe("");

    // 4. Cold cache where primary ("codex") succeeds -> secondary ("claude") stays deferred until cycle/swipe.
    clearAccountUsageCacheForTests();
    mocks.command.mockReset();
    mocks.command.mockImplementation(
      async (_op: string, params: { provider?: string }) =>
        params.provider === "claude" ? claudeUsage : codexUsage,
    );

    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-fast-path"
          activeProvider="codex"
          providers={["codex", "claude"]}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "proj-fast-path",
      provider: "codex",
    });
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("97%");
  });

  it("re-fires onVisibleChange(true) when projectId changes across warm usageCache hits or persistent blockedItems", async () => {
    const onVisibleChange = vi.fn();
    mocks.command.mockResolvedValue({
      accounts: {
        default: {
          status: { tone: "ready", label: "Ready", detail: null },
          updatedAt: 1,
          stale: false,
          meters: [
            {
              title: "5h",
              usedPercent: 12,
              percent: 12,
              label: "12% used",
              reset: "Resets in 5h",
            },
          ],
        },
      },
    });

    // Warm the cache for proj-a and proj-b.
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-a"
          activeProvider="codex"
          providers={["codex"]}
          onVisibleChange={onVisibleChange}
        />,
      );
      await Promise.resolve();
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(true);

    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-b"
          activeProvider="codex"
          providers={["codex"]}
          onVisibleChange={onVisibleChange}
        />,
      );
      await Promise.resolve();
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(true);

    // Switch back to proj-a with a warm cache hit (isVisible stays true -> true) without remounting.
    onVisibleChange.mockClear();
    await act(async () => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-a"
          activeProvider="codex"
          providers={["codex"]}
          onVisibleChange={onVisibleChange}
        />,
      );
      await Promise.resolve();
    });
    expect(onVisibleChange).toHaveBeenCalledWith(true);
    expect(container.textContent).toContain("Codex");

    // Also re-fires when blockedItems persist across a projectId switch with usage bar disabled.
    const blocked: BlockedTelemetryItem[] = [
      { id: "b1", name: "builder-agent", kind: "approval" },
    ];
    act(() => {
      setShowUsageBar(false);
      root.render(
        <FloatingTelemetryPill
          projectId="proj-a"
          blockedItems={blocked}
          onVisibleChange={onVisibleChange}
        />,
      );
    });
    onVisibleChange.mockClear();
    act(() => {
      root.render(
        <FloatingTelemetryPill
          projectId="proj-b"
          blockedItems={blocked}
          onVisibleChange={onVisibleChange}
        />,
      );
    });
    expect(onVisibleChange).toHaveBeenCalledWith(true);
    expect(container.textContent).toContain("1 Needs You · builder-agent · Review ↗");
  });

  it("settles on onVisibleChange(true) under React StrictMode double-effects", () => {
    const onVisibleChange = vi.fn();
    act(() => {
      root.render(
        <StrictMode>
          <FloatingTelemetryPill
            projectId="proj-strict"
            activeProvider="codex"
            slides={SAMPLE_SLIDES}
            onVisibleChange={onVisibleChange}
          />
        </StrictMode>,
      );
    });
    expect(onVisibleChange).toHaveBeenLastCalledWith(true);
  });
});
