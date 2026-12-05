import { act, forwardRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sheetScreenLayout } from "@/features/files/codeScreen";
import { EffortScrubber } from "@/features/models/EffortScrubber";
import { ModelList } from "@/features/models/ModelPicker";
import { QuickModelTray } from "@/features/models/QuickModelTray";
import {
  useForgetChoiceOnLeave,
  useSessionChoice,
} from "@/features/models/sessionChoice";
import type { ModelCatalog } from "@/features/models/types";
import {
  clearAccountUsageCacheForTests,
  type AccountUsageSnapshot,
} from "@/features/models/useAccountUsage";
import { useModelCatalog } from "@/features/models/useModelCatalog";
import {
  compactResetLabel,
  interpolateMeasuredHeight,
  resolveAccountTierBadge,
  resolveMeterDisplay,
  summarizeProviderUsage,
  UsageDeck,
  type UsageProviderSlide,
} from "@/features/models/UsageDeck";
import {
  setShowRemainingUsage,
  setShowUsageBar,
} from "@/features/settings/usageBar";
import type { Project } from "@/features/workspace/types";
import { AnimationsPaused } from "@/ui/AnimationsPaused";

const mockLayoutHandlers = vi.hoisted(
  () =>
    new WeakMap<
      Element,
      (event: {
        nativeEvent: {
          layout: { x: number; y: number; width: number; height: number };
        };
      }) => void
    >(),
);
const mockAnimatedStyleFns = vi.hoisted(
  () => new WeakMap<Element, (() => Record<string, unknown>)[]>(),
);
const desktop = vi.hoisted(() => ({
  fingerprint: "model-picker-desktop",
  deviceId: "model-picker-device",
  configure: vi.fn(),
  dismissTo: vi.fn(),
  back: vi.fn(),
  listModels: vi.fn(),
  usage: vi.fn(),
  withSpring: vi.fn((value: unknown, _config?: unknown) => value),
  withRepeat: vi.fn((value: unknown) => value),
  sharedValueCreated: 0,
  lastFlatListProps: null as {
    initialNumToRender?: number;
    maxToRenderPerBatch?: number;
    windowSize?: number;
  } | null,
  windowWidth: 393,
  reducedMotion: true,
  lastAdjustableOnLayout: undefined as
    | ((event: { nativeEvent: { layout: { width: number } } }) => void)
    | undefined,
  lastPanHandlers: {} as {
    activeOffsetX?: [number, number];
    onTouchesDown?: () => void;
    onBegin?: (event: { x: number }) => void;
    onStart?: (event: { x: number }) => void;
    onUpdate?: (event: { x: number }) => void;
    onEnd?: (event: { velocityX: number }) => void;
    onFinalize?: (event?: unknown, success?: boolean) => void;
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: desktop.windowWidth, height: 852 }),
  AccessibilityInfo: {
    isReduceTransparencyEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  View: ({
    children,
    accessibilityRole,
    accessibilityElementsHidden,
    onLayout,
    style,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
    accessibilityElementsHidden?: boolean;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
    style?: unknown;
  }) => {
    if (accessibilityRole === "adjustable" && onLayout) {
      desktop.lastAdjustableOnLayout = onLayout;
    }
    const flat = Array.isArray(style)
      ? Object.assign({}, ...style.flat(Infinity).filter(Boolean))
      : style;
    const maxWidth =
      flat && typeof flat === "object" && "maxWidth" in flat
        ? String((flat as { maxWidth?: unknown }).maxWidth)
        : undefined;
    return (
      <div
        aria-hidden={accessibilityElementsHidden || undefined}
        data-max-width={maxWidth}
      >
        {children}
      </div>
    );
  },
  ScrollView: ({
    children,
    contentContainerStyle,
  }: {
    children?: ReactNode;
    contentContainerStyle?: unknown;
  }) => {
    const flat = Array.isArray(contentContainerStyle)
      ? Object.assign(
          {},
          ...contentContainerStyle.flat(Infinity).filter(Boolean),
        )
      : contentContainerStyle;
    const maxWidth =
      flat && typeof flat === "object" && "maxWidth" in flat
        ? String((flat as { maxWidth?: unknown }).maxWidth)
        : undefined;
    return <div data-scroll-max-width={maxWidth}>{children}</div>;
  },
  FlatList: <T,>({
    data,
    keyExtractor,
    renderItem,
    ListHeaderComponent,
    ListEmptyComponent,
    contentContainerStyle,
    initialNumToRender,
    maxToRenderPerBatch,
    windowSize,
  }: {
    data: readonly T[];
    keyExtractor?: (item: T, index: number) => string;
    renderItem: (info: { item: T; index: number }) => ReactNode;
    ListHeaderComponent?: ReactNode | (() => ReactNode);
    ListEmptyComponent?: ReactNode | (() => ReactNode);
    contentContainerStyle?: unknown;
    initialNumToRender?: number;
    maxToRenderPerBatch?: number;
    windowSize?: number;
  }) => {
    desktop.lastFlatListProps = {
      initialNumToRender,
      maxToRenderPerBatch,
      windowSize,
    };
    const header =
      typeof ListHeaderComponent === "function"
        ? ListHeaderComponent()
        : ListHeaderComponent;
    const empty =
      typeof ListEmptyComponent === "function"
        ? ListEmptyComponent()
        : ListEmptyComponent;
    const flat = Array.isArray(contentContainerStyle)
      ? Object.assign(
          {},
          ...contentContainerStyle.flat(Infinity).filter(Boolean),
        )
      : contentContainerStyle;
    const maxWidth =
      flat && typeof flat === "object" && "maxWidth" in flat
        ? String((flat as { maxWidth?: unknown }).maxWidth)
        : undefined;
    return (
      <div data-flatlist data-scroll-max-width={maxWidth}>
        {header}
        {data.length > 0
          ? data.map((item, index) => (
              <div key={keyExtractor ? keyExtractor(item, index) : index}>
                {renderItem({ item, index })}
              </div>
            ))
          : empty}
      </div>
    );
  },
  RefreshControl: () => null,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: forwardRef<
    HTMLInputElement,
    {
      value?: string;
      placeholder?: string;
      onChangeText?: (text: string) => void;
    }
  >(function MockTextInput({ value, placeholder, onChangeText }, ref) {
    return (
      <input
        ref={ref}
        value={value ?? ""}
        placeholder={placeholder}
        onChange={(event) => onChangeText?.(event.currentTarget.value)}
      />
    );
  }),
  Modal: ({
    visible,
    children,
  }: {
    visible: boolean;
    children?: ReactNode;
  }) => (visible ? <div data-modal>{children}</div> : null),
  Pressable: ({
    children,
    onPress,
    onPressIn,
    onPressOut,
    onLayout,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    disabled,
  }: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: (event?: { stopPropagation?: () => void }) => void;
    onPressIn?: (event?: { stopPropagation?: () => void }) => void;
    onPressOut?: () => void;
    onLayout?: (event: {
      nativeEvent: {
        layout: { x: number; y: number; width: number; height: number };
      };
    }) => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: {
      checked?: boolean;
      expanded?: boolean;
      selected?: boolean;
    };
    disabled?: boolean;
  }) => (
    <button
      ref={(el) => {
        if (el && onLayout) mockLayoutHandlers.set(el, onLayout);
      }}
      onClick={(event) => {
        onPressIn?.(event);
        onPress?.(event);
        onPressOut?.();
      }}
      disabled={disabled}
      aria-label={accessibilityLabel}
      role={accessibilityRole}
      aria-checked={accessibilityState?.checked}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
    >
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
  ActivityIndicator: () => null,
  Switch: () => null,
  StyleSheet: {
    hairlineWidth: 1,
    absoluteFill: {},
    create: <T,>(styles: T) => styles,
  },
  Alert: { alert: vi.fn() },
}));
vi.mock("expo-linear-gradient", () => ({
  LinearGradient: ({
    children,
    colors,
  }: {
    children?: ReactNode;
    colors?: readonly string[];
  }) => (
    <div data-linear-gradient={colors ? colors.join(",") : ""}>{children}</div>
  ),
}));
vi.mock("expo-blur", () => ({
  BlurView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-glass-effect", () => ({
  GlassView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  isLiquidGlassAvailable: () => false,
}));
vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Warning: "warning" },
}));
vi.mock("expo-router", () => ({
  router: { dismissTo: desktop.dismissTo, back: desktop.back },
}));
vi.mock("expo-router/react-navigation", () => ({
  useHeaderHeight: () => 56,
}));
vi.mock("@/ui/GradualBlur", () => ({
  GradualBlur: ({
    edge,
    height,
    color,
  }: {
    edge: string;
    height: number;
    color: string;
  }) => (
    <div
      data-gradual-blur={edge}
      data-blur-height={String(height)}
      data-blur-color={color}
    />
  ),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: () => null,
    setItem: vi.fn(async () => {}),
  },
}));
vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  const anim = {
    duration: () => ({ reduceMotion: () => ({}) }),
  };
  const collectStyleFns = (
    style: unknown,
    out: (() => Record<string, unknown>)[],
  ) => {
    if (!style) return;
    if (Array.isArray(style)) {
      for (const entry of style) collectStyleFns(entry, out);
      return;
    }
    if (
      typeof style === "object" &&
      "__eval" in style &&
      typeof (style as { __eval?: unknown }).__eval === "function"
    ) {
      out.push((style as { __eval: () => Record<string, unknown> }).__eval);
    }
  };
  return {
    default: {
      View: ({
        children,
        accessibilityElementsHidden,
        onLayout,
        style,
      }: {
        children?: ReactNode;
        accessibilityElementsHidden?: boolean;
        onLayout?: (event: {
          nativeEvent: {
            layout: { x: number; y: number; width: number; height: number };
          };
        }) => void;
        style?: unknown;
      }) => (
        <div
          ref={(el) => {
            if (!el) return;
            if (onLayout) mockLayoutHandlers.set(el, onLayout);
            const fns: (() => Record<string, unknown>)[] = [];
            collectStyleFns(style, fns);
            if (fns.length > 0) mockAnimatedStyleFns.set(el, fns);
          }}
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
      inOut: () => () => 0,
      in: () => () => 0,
      cubic: () => 0,
      ease: () => 0,
    },
    FadeIn: anim,
    FadeInRight: anim,
    FadeInLeft: anim,
    ReduceMotion: { System: "system" },
    interpolate: (v: number) => v,
    useAnimatedReaction: () => {},
    useAnimatedStyle: (fn: () => Record<string, unknown>) => ({ __eval: fn }),
    useReducedMotion: () => desktop.reducedMotion,
    useSharedValue: <T,>(initial: T) =>
      useState(() => {
        desktop.sharedValueCreated += 1;
        let current = initial;
        return {
          get: () => current,
          set: (next: T) => {
            current = next;
          },
        };
      })[0],
    withDelay: <T,>(_delay: number, value: T) => value,
    withRepeat: <T,>(value: T) => desktop.withRepeat(value) as T,
    withSequence: <T,>(value: T) => value,
    withSpring: <T,>(value: T, config?: unknown) =>
      desktop.withSpring(value, config) as T,
    withTiming: <T,>(value: T) => value,
  };
});
vi.mock("react-native-gesture-handler", () => {
  const chain = () => {
    const handlers: typeof desktop.lastPanHandlers = {};
    desktop.lastPanHandlers = handlers;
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
    self.onBegin = (fn: (event: { x: number }) => void) => {
      handlers.onBegin = fn;
      return self;
    };
    self.onStart = (fn: (event: { x: number }) => void) => {
      handlers.onStart = fn;
      return self;
    };
    self.onUpdate = (fn: (event: { x: number }) => void) => {
      handlers.onUpdate = fn;
      return self;
    };
    self.onEnd = (fn: (event: { velocityX: number }) => void) => {
      handlers.onEnd = fn;
      return self;
    };
    self.onFinalize = (fn: (event?: unknown, success?: boolean) => void) => {
      handlers.onFinalize = fn;
      return self;
    };
    return self;
  };
  return {
    Gesture: { Pan: chain },
    GestureDetector: ({ children }: { children?: ReactNode }) => (
      <>{children}</>
    ),
    GestureHandlerRootView: ({ children }: { children?: ReactNode }) => (
      <div data-gh-root>{children}</div>
    ),
  };
});
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
    fn(...args),
}));
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => <svg>{children}</svg>,
  Circle: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@/ui/Collapsible", () => ({
  Collapsible: ({
    open,
    children,
  }: {
    open: boolean;
    children?: ReactNode;
  }) => (open ? <div data-collapsible>{children}</div> : null),
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: {
      desktop: {
        fingerprint: desktop.fingerprint,
        deviceId: desktop.deviceId,
      },
    },
    command: desktop.usage,
  }),
}));
vi.mock("@/features/settings/defaultModel", () => ({
  useDefaultModel: () => null,
  useDefaultRuntimeMode: () => null,
}));
vi.mock("@/features/settings/SettingsUI", () => ({
  SettingsPage: ({ children }: { children?: ReactNode }) => (
    <section>{children}</section>
  ),
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => {
  const colors = {
    background: "#07080A",
    drawer: "#0C0D10",
    content: "#EBEBEB",
    inkStrong: "#F4F5F7",
    muted: "#A1A6B2",
    faint: "#737782",
    accent: "#F4F5F7",
    caution: "#F5A524",
    deletions: "#FF6467",
    signalGreen: "#18E642",
    signalCrimson: "#FF5454",
    thermalUltra: "#B78BFA",
    silverPlate: [
      "#F7F8FA",
      "#D9DDE3",
      "#B8BFC9",
      "#E5E8EE",
      "#C4CBD5",
    ] as const,
    fileRef: "#c4b5fd",
    stroke: "rgba(235, 235, 235, 0.08)",
    hairline: "rgba(235, 235, 235, 0.06)",
    surface: "#121318",
    surfaceRaised: "#1A1C22",
    sheet: "#121318",
    fill: "rgba(235, 235, 235, 0.06)",
    selection: "rgba(235, 235, 235, 0.10)",
    inverse: "#07080A",
  };
  return {
    useColors: () => colors,
    useScheme: () => "dark",
    withAlpha: (color: string) => color,
    contentAlpha: (_scheme: string, alpha: number) =>
      `rgba(235, 235, 235, ${alpha})`,
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    radii: {
      pill: 999,
      card: 20,
      ledge: 14,
      row: 12,
      chip: 8,
      sheet: 28,
      panel: 30,
    },
    themedStyles: (create: (value: typeof colors) => object) => () =>
      create(colors),
  };
});
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    projects: [project],
    sessions: [{ id: "existing", runtimeMode: "full-access" }],
    configureSession: desktop.configure,
    listModels: desktop.listModels,
  }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const project = { id: "project", defaultRuntimeMode: "supervised" } as Project;
const catalog: ModelCatalog = {
  harnesses: [
    { id: "codex", label: "Codex" },
    { id: "claude", label: "Claude Code" },
  ],
  models: [
    {
      id: "codex:gpt",
      harness: "codex",
      name: "GPT",
      settings: [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          kind: "select",
          value: "medium",
          options: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
            { value: "xhigh", label: "Extra High" },
          ],
        },
        {
          id: "serviceTier",
          label: "Fast mode",
          kind: "select",
          value: "default",
          options: [
            { value: "default", label: "Standard" },
            { value: "fast", label: "Fast" },
          ],
        },
      ],
    },
    {
      id: "claude:sonnet",
      harness: "claude",
      name: "Sonnet",
      settings: [
        {
          id: "effort",
          label: "Effort",
          kind: "select",
          value: "high",
          options: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
            { value: "max", label: "Max" },
          ],
        },
      ],
    },
  ],
  runtimeModes: [],
  current: {
    harness: "codex",
    model: "codex:gpt",
    modelSettings: {},
    runtimeMode: "full-access",
    providerAccountId: "account-work",
  },
  accounts: [
    { id: "default", provider: "codex", label: "Personal" },
    { id: "account-work", provider: "codex", label: "Work" },
    { id: "default", provider: "claude", label: "Claude personal" },
  ],
  selectedAccounts: { codex: "default", claude: "default" },
};

describe("model picker command deck and multi-provider usage", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;
  let draft: ReturnType<typeof useSessionChoice>;
  function Screen({
    sessionId,
    showHeader = false,
  }: {
    sessionId?: string;
    showHeader?: boolean;
  }) {
    draft = useSessionChoice(project, undefined);
    useForgetChoiceOnLeave(project.id, undefined);
    useForgetChoiceOnLeave(project.id, "existing");
    return (
      <ModelList
        projectId={project.id}
        sessionId={sessionId}
        query=""
        showHeader={showHeader}
        onOpenOptions={() => {}}
      />
    );
  }
  const render = (sessionId?: string, showHeader = false) =>
    act(async () => {
      root.render(<Screen sessionId={sessionId} showHeader={showHeader} />);
      await Promise.resolve();
    });
  const click = (label: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find(
        (element) =>
          !element.closest('[aria-hidden="true"]') &&
          (element.getAttribute("aria-label") === label ||
            element.textContent?.startsWith(label)),
      );
      expect(button, label).toBeDefined();
      button!.click();
    });

  beforeEach(() => {
    vi.clearAllMocks();
    clearAccountUsageCacheForTests();
    desktop.windowWidth = 393;
    desktop.reducedMotion = true;
    desktop.sharedValueCreated = 0;
    desktop.lastFlatListProps = null;
    desktop.lastAdjustableOnLayout = undefined;
    desktop.lastPanHandlers = {};
    setShowUsageBar(true);
    setShowRemainingUsage(false);
    // Favorites are kept per desktop fingerprint: a fresh one per test.
    desktop.fingerprint = `model-picker-desktop-${Math.random()}`;
    desktop.deviceId = `model-picker-device-${Math.random()}`;
    desktop.listModels.mockResolvedValue(catalog);
    desktop.usage.mockImplementation(
      async (_op: string, params: { provider?: string }) => ({
        accounts: {
          default: {
            status: { tone: "ready", label: "Ready", detail: null },
            updatedAt: 1,
            stale: false,
            meters: [
              {
                title: "5h",
                usedPercent: params.provider === "claude" ? 45 : 30,
                percent: params.provider === "claude" ? 45 : 30,
                label: params.provider === "claude" ? "45% used" : "30% used",
                reset: "Resets in 2h",
              },
            ],
          },
        },
      }),
    );
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => act(() => root.unmount()));

  it("chooses an account for a new session and keeps choices separate across providers", async () => {
    await render();
    click("Account: Personal");
    expect(
      container
        .querySelector('[role="radio"][aria-checked="true"]')
        ?.getAttribute("aria-label"),
    ).toBe("Personal");
    click("Work");
    expect(draft.accounts.codex).toBe("account-work");
    expect(draft.chosen?.pick.harness).toBe("codex");
    click("Claude Code");
    await act(async () => {
      click("Sonnet");
    });
    expect(
      container.querySelector('[aria-label="Account: Claude personal"]'),
    ).not.toBeNull();
    expect(draft.accounts.claude).toBeUndefined();
    expect(desktop.configure).not.toHaveBeenCalled();
    expect(desktop.dismissTo).not.toHaveBeenCalled();
  });

  it("opens a fresh conversation when changing an existing chat's pinned account", async () => {
    await render("existing");
    click("Account: Work");
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain(
      "Switching accounts opens a new chat.",
    );
    click("Personal");
    expect(draft.accounts.codex).toBe("default");
    expect(draft.chosen?.pick).toEqual({
      harness: "codex",
      model: "codex:gpt",
      modelSettings: {},
    });
    expect(draft.startAccess).toBe("full-access");
    expect(desktop.configure).not.toHaveBeenCalled();
    expect(desktop.dismissTo).toHaveBeenCalledWith({
      pathname: "/project/[projectId]",
      params: { projectId: "project" },
    });
  });

  it("keeps model selection usable with an older desktop", async () => {
    desktop.fingerprint = "older-desktop";
    desktop.listModels.mockResolvedValue({
      ...catalog,
      harnesses: [
        ...catalog.harnesses,
        { id: "antigravity", label: "Antigravity" },
        { id: "opencode", label: "OpenCode" },
      ],
      accounts: undefined,
      selectedAccounts: undefined,
      usage: undefined,
    });
    await render();
    expect(container.textContent).toContain("GPT");
    expect(container.querySelector('[aria-label^="Account:"]')).toBeNull();
    expect(desktop.usage).not.toHaveBeenCalled();
  });

  it("loads all usage-capable providers including claude, codex, and antigravity on a direct machine host", async () => {
    desktop.fingerprint = "direct-machine-host";
    desktop.listModels.mockResolvedValue({
      ...catalog,
      harnesses: [
        ...catalog.harnesses,
        { id: "antigravity", label: "Antigravity" },
      ],
      accounts: undefined,
      selectedAccounts: undefined,
      usage: true,
    });
    desktop.usage.mockImplementation(
      async (_op: string, params: { provider?: string }) => ({
        accounts: {
          default: {
            status: { tone: "ready", label: "Ready", detail: null },
            updatedAt: 1,
            stale: false,
            meters: [
              {
                title: "5h",
                usedPercent: params.provider === "antigravity" ? 15 : 30,
                percent: params.provider === "antigravity" ? 15 : 30,
                label:
                  params.provider === "antigravity" ? "15% used" : "30% used",
                reset: "Resets in 2h",
              },
            ],
            ...(params.provider === "antigravity"
              ? {
                  groups: [
                    {
                      name: "Gemini Models",
                      models: "Gemini 4 Neon",
                      meters: [
                        {
                          title: "5h",
                          usedPercent: 15,
                          percent: 15,
                          label: "15% used",
                          reset: "Resets in 2h",
                        },
                      ],
                    },
                  ],
                }
              : {}),
          },
        },
      }),
    );
    await render(undefined, true);
    // While the Usage Deck is closed, only the active provider (codex) is probed.
    expect(desktop.usage).toHaveBeenCalledTimes(1);
    expect(desktop.usage).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
    });

    // Opening the Usage Deck lazily fetches the remaining usage-capable providers.
    click("Account: Codex");
    await act(async () => {
      await Promise.resolve();
    });
    expect(desktop.usage).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "claude",
    });
    expect(desktop.usage).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "antigravity",
    });
    click("Antigravity usage");
    expect(container.textContent).toContain("Gemini Models");
    expect(container.textContent).toContain("15% used");
  });

  it("hides usage pill, deck, and background probes when usage bar setting is disabled", async () => {
    setShowUsageBar(false);
    await render(undefined, true);
    expect(container.querySelector('[aria-label^="Account:"]')).toBeNull();
    expect(desktop.usage).not.toHaveBeenCalled();
    expect(container.textContent).toContain("GPT");
    expect(
      container.querySelector('[aria-label="Find a model"]'),
    ).not.toBeNull();

    // Turning the setting back on restores the usage pill and starts loading usage.
    await act(async () => {
      setShowUsageBar(true);
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-label^="Account:"]')).not.toBeNull();
    expect(desktop.usage).toHaveBeenCalled();
  });

  it("shows quota percent in the collapsed pill, opens the slidable usage deck, and refreshes per provider", async () => {
    await render();
    expect(container.textContent).toContain("30%");
    click("Account: Personal");
    expect(container.textContent).toContain("30% used");
    expect(container.textContent).toContain("5h · 2h");
    await act(async () => {
      click("Refresh account usage");
    });
    expect(desktop.usage).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
      refresh: true,
    });
    expect(draft.accounts).toEqual({});
    expect(desktop.configure).not.toHaveBeenCalled();

    // Switch to Claude Code slide inside the multi-provider Usage Deck and refresh it.
    click("Claude Code usage");
    await act(async () => {
      click("Refresh account usage");
    });
    expect(desktop.usage).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "claude",
      refresh: true,
    });
    expect(container.textContent).toContain("45% used");

    // 1-tap browse jump closes the usage deck and activates the Claude provider rail tab.
    click("Browse Claude models");
    expect(container.querySelector("[data-collapsible]")).toBeNull();
    expect(container.textContent).toContain("Sonnet");
  });

  it("hides the previous desktop's profiles while a different desktop loads", async () => {
    await render();
    expect(
      container.querySelector('[aria-label="Account: Personal"]'),
    ).not.toBeNull();
    desktop.fingerprint = "different-desktop";
    desktop.listModels.mockReturnValue(new Promise(() => {}));
    await render();
    expect(container.querySelector('[aria-label^="Account:"]')).toBeNull();
  });

  it("edits effort, fast mode, and access inline without leaving the sheet", async () => {
    await render();
    click("Reasoning effort: Extra High");
    expect(draft.chosen?.pick.modelSettings.reasoningEffort).toBe("xhigh");

    click("Fast mode");
    expect(draft.chosen?.pick.modelSettings.serviceTier).toBe("fast");

    click("Access: Full access");
    expect(draft.startAccess).toBe("full-access");
  });

  it("pins favorites and surfaces them under the Saved rail tab", async () => {
    await render();
    click("Claude Code");
    click("Pin Sonnet");
    click("Saved");
    expect(container.textContent).toContain("Pinned favorites");
    expect(container.textContent).toContain("Sonnet");
  });

  it("filters models across all providers with the unified inline header search", async () => {
    await render(undefined, true);
    click("Find a model");
    const input = container.querySelector("input")!;
    expect(input).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, "sonnet");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Sonnet");
    expect(container.textContent).toContain("1 match across providers");
  });

  it("lists no models for an empty search, only how many it covers", async () => {
    await render(undefined, true);
    click("Find a model");
    expect(container.textContent).toContain(
      `Search ${catalog.models.length} models across providers.`,
    );
    expect(container.textContent).not.toContain("All providers");
    expect(container.textContent).not.toContain("match");
  });

  it("colours the quota ring by the provider's status, not other model groups", () => {
    const meter = (usedPercent: number) => ({
      title: "5h",
      usedPercent,
      percent: usedPercent,
      label: `${usedPercent}% used`,
      reset: "",
    });
    const slide = (
      snapshot: Partial<AccountUsageSnapshot>,
    ): UsageProviderSlide => ({
      id: "antigravity",
      label: "Antigravity",
      shortLabel: "Antigravity",
      accounts: [],
      selectedAccountId: "default",
      usage: {
        accounts: {
          default: {
            status: { tone: "ready", label: "Ready", detail: null },
            updatedAt: 1,
            stale: false,
            meters: [],
            ...snapshot,
          },
        },
        error: null,
        refreshing: false,
      },
    });
    // Gemini has room; the Claude group running hot doesn't turn it red.
    const agy = summarizeProviderUsage(
      slide({
        meters: [meter(30)],
        groups: [
          { name: "Gemini", meters: [meter(30)] },
          { name: "Claude", meters: [meter(95)] },
        ],
      }),
    );
    expect(agy).toMatchObject({ percent: 30, tone: "ready" });
    // At 90% used the desktop still says Running low, not Exhausted.
    expect(
      summarizeProviderUsage(
        slide({
          status: { tone: "low", label: "Running low", detail: "10% left" },
          meters: [meter(90)],
        }),
      ).tone,
    ).toBe("low");
    // When no explicit status tone is supplied, toneFromMeters aligns with resolveMeterDisplay (>=90% exhausted).
    expect(
      summarizeProviderUsage(
        slide({
          status: {
            tone: undefined as unknown as AccountUsageSnapshot["status"]["tone"],
            label: "",
            detail: null,
          },
          meters: [meter(90)],
        }),
      ).tone,
    ).toBe("exhausted");
  });

  it("switches models and effort directly from QuickModelTray", async () => {
    const onClose = vi.fn();
    const onOpenAll = vi.fn();
    function TrayHost() {
      draft = useSessionChoice(project, undefined);
      useForgetChoiceOnLeave(project.id, undefined);
      return (
        <QuickModelTray
          visible
          projectId={project.id}
          onClose={onClose}
          onOpenAll={onOpenAll}
        />
      );
    }
    await act(async () => {
      root.render(<TrayHost />);
      await Promise.resolve();
    });
    click("Reasoning effort: High");
    expect(draft.chosen?.pick.modelSettings.reasoningEffort).toBe("high");
    click("Quick switch to Sonnet");
    expect(draft.chosen?.pick.model).toBe("claude:sonnet");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("lazily mounts distant UsageDeck slides on a 7-provider catalog and reuses cached usage on reopen", async () => {
    desktop.fingerprint = "seven-provider-desktop";
    desktop.listModels.mockResolvedValue({
      ...catalog,
      harnesses: [
        { id: "codex", label: "Codex" },
        { id: "claude", label: "Claude Code" },
        { id: "antigravity", label: "Antigravity" },
        { id: "pi", label: "Pi" },
        { id: "opencode", label: "OpenCode" },
        { id: "devin", label: "Devin" },
        { id: "hermes", label: "Hermes" },
      ],
      models: [
        ...catalog.models,
        {
          id: "antigravity:gemini-3",
          harness: "antigravity",
          name: "Gemini 3",
          settings: [],
        },
        {
          id: "antigravity:claude-3",
          harness: "antigravity",
          name: "Agy Claude",
          settings: [],
        },
      ],
    });

    await render(undefined, true);
    // Initial mount fetches only active provider (codex), not all 7.
    expect(desktop.usage).toHaveBeenCalledTimes(1);
    expect(desktop.usage).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
    });
    expect(container.textContent).toContain("30%");

    // Open Usage Deck: active slide (codex @ 0) and neighbor (claude @ 1) mount;
    // distant unvisited slide (hermes @ 6) stays a lightweight placeholder.
    click("Account: Personal");
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[aria-label="Browse Claude models"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[aria-label="Browse Hermes models"]'),
    ).toBeNull();

    // Tapping Hermes mounts its slide immediately and surfaces its browse CTA.
    click("Hermes usage");
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[aria-label="Browse Hermes models"]'),
    ).not.toBeNull();

    // Closing the deck via Browse CTA and switching to Antigravity rail tab
    // renders virtualized Gemini & Third-party headings cleanly.
    click("Browse Hermes models");
    expect(container.querySelector("[data-collapsible]")).toBeNull();
    expect(container.textContent).toContain(
      "No models from this provider yet.",
    );

    click("Antigravity");
    expect(container.textContent).toContain("Gemini");
    expect(container.textContent).toContain("Third-party");
    expect(container.textContent).toContain("Gemini 3");
    expect(container.textContent).toContain("Agy Claude");

    // Unmount and remount /models: cached usage displays immediately with 0 new RPCs.
    act(() => root.unmount());
    desktop.usage.mockClear();
    container = document.createElement("div");
    root = createRoot(container);
    await render(undefined, true);
    expect(container.textContent).toContain("30%");
    expect(desktop.usage).not.toHaveBeenCalled();
  });

  it("preserves surviving tab and slide measurements across slidesSignature changes and smoothly interpolates across unmounted slides", () => {
    const makeSlide = (
      id: UsageProviderSlide["id"],
      label: string,
      shortLabel: string,
    ): UsageProviderSlide => ({
      id,
      label,
      shortLabel,
      accounts: [],
      selectedAccountId: "default",
      usage: {
        accounts: {
          default: {
            status: { tone: "ready", label: "Ready", detail: null },
            updatedAt: 1,
            stale: false,
            meters: [],
          },
        },
        error: null,
        refreshing: false,
      },
    });

    const codexSlide = makeSlide("codex", "Codex", "Codex");
    const claudeSlide = makeSlide("claude", "Claude Code", "Claude");
    const agySlide = makeSlide("antigravity", "Antigravity", "Agy");

    const fireLayout = (
      el: Element | null,
      layout: { x: number; y: number; width: number; height: number },
    ) => {
      expect(el).not.toBeNull();
      const handler = mockLayoutHandlers.get(el!);
      expect(handler).toBeDefined();
      act(() => {
        handler!({ nativeEvent: { layout } });
      });
    };

    const evalAnimatedStyles = () =>
      [...container.querySelectorAll("div")].flatMap((el) =>
        (mockAnimatedStyleFns.get(el) ?? []).map((fn) => fn()),
      );

    const renderDeck = (
      slides: UsageProviderSlide[],
      activeProviderId: UsageProviderSlide["id"],
    ) =>
      act(() => {
        root.render(
          <UsageDeck
            slides={slides}
            activeProviderId={activeProviderId}
            activeModelHarness={activeProviderId}
            existingSession={false}
            onChangeProvider={() => {}}
            onPickAccount={() => {}}
            onRefreshProvider={() => {}}
            onBrowseProviderModels={() => {}}
          />,
        );
      });

    renderDeck([codexSlide, claudeSlide], "codex");

    // Measure initial tabs and slides.
    fireLayout(container.querySelector('[aria-label="Codex usage"]'), {
      x: 2.5,
      y: 0,
      width: 80,
      height: 28,
    });
    fireLayout(container.querySelector('[aria-label="Claude Code usage"]'), {
      x: 82.5,
      y: 0,
      width: 40,
      height: 28,
    });

    // Slide pages are Animated.Views with onLayout inside the pager track.
    const slidePages = [...container.querySelectorAll("div")].filter(
      (el) =>
        mockLayoutHandlers.has(el) &&
        (el.textContent?.includes("Codex") ||
          el.textContent?.includes("Claude Code")) &&
        !el.querySelector('[role="tab"]'),
    );
    // Filter out the viewport wrapper (which contains both slides).
    const codexPage = slidePages.find(
      (el) =>
        el.textContent?.includes("Codex") &&
        !el.textContent?.includes("Claude Code"),
    );
    const claudePage = slidePages.find(
      (el) =>
        el.textContent?.includes("Claude Code") &&
        !el.textContent?.includes("Codex"),
    );
    fireLayout(codexPage ?? null, { x: 0, y: 0, width: 320, height: 220 });
    fireLayout(claudePage ?? null, { x: 0, y: 0, width: 320, height: 180 });

    let styles = evalAnimatedStyles();
    expect(styles).toContainEqual({
      opacity: 1,
      transform: [{ translateX: 2.5 }],
      width: 80,
    });
    expect(styles).toContainEqual({ height: 220 });

    // Append a new provider slide (changing slidesSignature) WITHOUT re-firing
    // onLayout on surviving codex/claude tabs or slides.
    renderDeck([codexSlide, claudeSlide, agySlide], "codex");

    styles = evalAnimatedStyles();
    // Active tab pill stays visible with preserved layout (does NOT vanish to opacity: 0).
    expect(styles).toContainEqual({
      opacity: 1,
      transform: [{ translateX: 2.5 }],
      width: 80,
    });
    // Surviving slide height is preserved.
    expect(styles).toContainEqual({ height: 220 });

    // Remove codex so claude shifts from index 1 -> index 0 without re-firing onLayout.
    renderDeck([claudeSlide, agySlide], "claude");

    styles = evalAnimatedStyles();
    expect(styles).toContainEqual({
      opacity: 1,
      transform: [{ translateX: 82.5 }],
      width: 40,
    });
    expect(styles).toContainEqual({ height: 180 });

    // Multi-slide jump across unmounted placeholder slides smoothly interpolates
    // across the nearest measured neighbors instead of dropping to empty styles.
    const sparseHeights = [200, 220, undefined, undefined, undefined, 260, 300];
    expect(interpolateMeasuredHeight(sparseHeights, 0, 7)).toBe(200);
    expect(interpolateMeasuredHeight(sparseHeights, 1, 7)).toBe(220);
    expect(interpolateMeasuredHeight(sparseHeights, 2, 7)).toBe(230);
    expect(interpolateMeasuredHeight(sparseHeights, 3, 7)).toBe(240);
    expect(interpolateMeasuredHeight(sparseHeights, 4, 7)).toBe(250);
    expect(interpolateMeasuredHeight(sparseHeights, 5, 7)).toBe(260);
    expect(interpolateMeasuredHeight(sparseHeights, 6, 7)).toBe(300);
    expect(interpolateMeasuredHeight([200, undefined, undefined], 2, 3)).toBe(
      200,
    );
    expect(interpolateMeasuredHeight([undefined, undefined, 260], 0, 3)).toBe(
      260,
    );
    expect(interpolateMeasuredHeight([undefined, undefined], 0.5, 2)).toBeNull();
  });

  it("opens UsageDeck pre-expanded and focused on initialUsageProvider from Layer 4 deep-link", async () => {
    const onClose = vi.fn();
    function PreExpandedHost() {
      draft = useSessionChoice(project, undefined);
      useForgetChoiceOnLeave(project.id, undefined);
      return (
        <ModelList
          projectId={project.id}
          sessionId={undefined}
          query=""
          showHeader
          initialUsageOpen
          initialUsageProvider="claude"
          onClose={onClose}
          onOpenOptions={() => {}}
        />
      );
    }
    await act(async () => {
      root.render(<PreExpandedHost />);
      await Promise.resolve();
    });
    expect(container.querySelector("[data-collapsible]")).not.toBeNull();
    expect(container.textContent).toContain("45% used");
    expect(
      container
        .querySelector('[role="tab"][aria-label="Claude Code usage"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    // Switching effort or Fast mode stays strictly in-place and never dismisses the sheet.
    click("Reasoning effort: Extra High");
    click("Fast mode");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders brushed-silver tier plate, stale HH:MM timestamp, and remaining % mode in UsageDeck", async () => {
    desktop.listModels.mockResolvedValue({
      ...catalog,
      accounts: [
        { id: "default", provider: "codex", label: "Personal · Pro 5x" },
        { id: "account-work", provider: "codex", label: "Work · Max 20x" },
      ],
    });
    const fixedDate = new Date(2026, 5, 1, 18, 5, 0).getTime();
    desktop.usage.mockResolvedValue({
      accounts: {
        default: {
          status: { tone: "ready", label: "Ready", detail: null },
          updatedAt: fixedDate,
          stale: true,
          meters: [
            {
              title: "5h",
              usedPercent: 30,
              percent: 30,
              label: "30% used",
              reset: "Resets in 2h",
            },
          ],
        },
      },
    });
    setShowRemainingUsage(true);
    await render(undefined, true);
    expect(container.textContent).toContain("70%");
    click("Account: Personal · Pro 5x");
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Pro 5x");
    expect(container.textContent).toContain("70% left");
    expect(container.textContent).toContain("Last known · 18:05");
    const silverPlate = container.querySelector(
      '[data-linear-gradient*="#F7F8FA"]',
    );
    expect(silverPlate).not.toBeNull();
    expect(silverPlate?.textContent).toBe("Pro 5x");
  });

  it("resolves remaining vs used percentages and plan tier metadata without double-inversion", () => {
    expect(
      resolveMeterDisplay(
        {
          title: "5h",
          usedPercent: 30,
          percent: 30,
          label: "30% used",
          reset: "Resets in 4h",
        },
        true,
      ),
    ).toEqual({
      percent: 70,
      label: "70% left",
      mode: "remaining",
      tone: "ready",
    });

    // Host already converted to remaining %: must not invert again.
    expect(
      resolveMeterDisplay(
        {
          title: "Weekly",
          usedPercent: 84,
          percent: 16,
          label: "16% left",
          reset: "Resets in 12h",
        },
        true,
      ),
    ).toEqual({
      percent: 16,
      label: "16% left",
      mode: "remaining",
      tone: "low",
    });

    expect(
      resolveMeterDisplay(
        {
          title: "5h",
          usedPercent: 95,
          percent: 95,
          label: "95% used",
          reset: "reset due",
        },
        false,
      ).tone,
    ).toBe("exhausted");

    expect(compactResetLabel("Resets in 6d")).toBe("6d");
    expect(compactResetLabel("reset due")).toBe("reset due");
    expect(compactResetLabel("5 hour window")).toBeNull();

    expect(
      resolveAccountTierBadge({
        id: "default",
        provider: "claude",
        label: "Personal · Max 20x",
      }),
    ).toBe("Max 20x");

    expect(
      resolveAccountTierBadge(
        { id: "default", provider: "codex", label: "Work" },
        {
          status: { tone: "ready", label: "Ready", detail: null },
          updatedAt: 1,
          stale: false,
          meters: [],
          ...({ plan: "Pro 5x" } as object),
        },
      ),
    ).toBe("Pro 5x");

    expect(
      resolveAccountTierBadge({
        id: "default",
        provider: "codex",
        label: "Personal",
      }),
    ).toBeNull();
  });

  it("activates whole-row thermal motion on Max effort and respects reduced motion", async () => {
    desktop.reducedMotion = false;
    await render(undefined, true);
    click("Reasoning effort: Extra High");
    // Max/XHigh renders floor, rim, wave sweep, and ignition ripple gradients when motion is enabled.
    expect(container.querySelectorAll("[data-linear-gradient]").length).toBe(4);

    // Under reduced motion, infinite wave & ignition gradients are omitted while static floor/rim stays.
    desktop.reducedMotion = true;
    await render(undefined, true);
    expect(container.querySelectorAll("[data-linear-gradient]").length).toBe(2);
  });

  it("applies responsive 520pt maxWidth constraint on iPad / wide windows", async () => {
    desktop.windowWidth = 820;
    await render(undefined, true);
    expect(
      container.querySelector('[data-max-width="520"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-scroll-max-width="520"]'),
    ).not.toBeNull();
  });

  it("never dismisses QuickModelTray when tapping effort stops or the already-active model", async () => {
    const onClose = vi.fn();
    function TrayHost() {
      draft = useSessionChoice(project, undefined);
      useForgetChoiceOnLeave(project.id, undefined);
      return (
        <QuickModelTray
          visible
          projectId={project.id}
          onClose={onClose}
          onOpenAll={() => {}}
        />
      );
    }
    await act(async () => {
      root.render(<TrayHost />);
      await Promise.resolve();
    });
    click("Reasoning effort: Extra High");
    expect(draft.chosen?.pick.modelSettings.reasoningEffort).toBe("xhigh");
    expect(onClose).not.toHaveBeenCalled();

    // Tapping the already-active model keeps the tray open.
    click("Quick switch to GPT");
    expect(onClose).not.toHaveBeenCalled();

    // Tapping outside on the guarded backdrop closes it.
    click("Close quick model switcher");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("wraps QuickModelTray Modal content in GestureHandlerRootView for Android scrubbing", async () => {
    await act(async () => {
      root.render(
        <QuickModelTray
          visible
          projectId={project.id}
          onClose={vi.fn()}
          onOpenAll={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const gestureRoot = container.querySelector("[data-modal] [data-gh-root]");
    expect(gestureRoot).not.toBeNull();
    expect(gestureRoot?.textContent).toContain("Quick switch");
  });

  it("does not mutate EffortScrubber on pan onBegin and snaps thumb cleanly on cancelled onFinalize", () => {
    const onChange = vi.fn();
    const options = [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
      { value: "max", label: "Max" },
    ];

    act(() => {
      root.render(
        <EffortScrubber
          label="Effort"
          options={options}
          value="medium"
          onChange={onChange}
        />,
      );
    });

    // 246pt total track width -> 240pt inner width -> 60pt per stop.
    act(() => {
      desktop.lastAdjustableOnLayout?.({
        nativeEvent: { layout: { width: 246 } },
      });
    });

    // No onBegin handler is registered, so vertical scroll starts & taps never mutate effort prematurely.
    expect(desktop.lastPanHandlers.onBegin).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();

    // Discrete stop tap commits cleanly via Pressable.
    click("Effort: High");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("high");

    // Horizontal pan activation (onStart / onUpdate) scrubs stops.
    onChange.mockClear();
    act(() => {
      desktop.lastPanHandlers.onStart?.({ x: 3 + 185 }); // stop 3 ("max")
    });
    expect(onChange).toHaveBeenLastCalledWith("max");

    act(() => {
      desktop.lastPanHandlers.onUpdate?.({ x: 3 + 125 }); // stop 2 ("high"), off-center
    });
    expect(onChange).toHaveBeenLastCalledWith("high");

    // Cancelled/interrupted drag (onFinalize without onEnd) springs thumb back to detent 2 * 60 = 120.
    desktop.withSpring.mockClear();
    act(() => {
      desktop.lastPanHandlers.onFinalize?.({}, false);
    });
    expect(desktop.withSpring).toHaveBeenCalledTimes(1);
    expect(desktop.withSpring).toHaveBeenCalledWith(120, expect.any(Object));

    // A non-dragging onFinalize is a no-op.
    desktop.withSpring.mockClear();
    act(() => {
      desktop.lastPanHandlers.onFinalize?.({}, false);
    });
    expect(desktop.withSpring).not.toHaveBeenCalled();
  });

  it("skips HeaderBlur in sheetScreenLayout when headerShown is false and renders it otherwise", () => {
    const Layout = sheetScreenLayout("#121318");

    act(() => {
      root.render(
        <Layout options={{ headerShown: false }}>
          <div data-content>Models</div>
        </Layout>,
      );
    });
    expect(container.querySelector("[data-content]")?.textContent).toBe("Models");
    expect(container.querySelector("[data-gradual-blur]")).toBeNull();

    act(() => {
      root.render(
        <Layout options={{ headerShown: true }}>
          <div data-content>Options</div>
        </Layout>,
      );
    });
    const shownBlur = container.querySelector('[data-gradual-blur="top"]');
    expect(shownBlur).not.toBeNull();
    expect(shownBlur?.getAttribute("data-blur-color")).toBe("#121318");

    act(() => {
      root.render(
        <Layout options={{}}>
          <div data-content>Default</div>
        </Layout>,
      );
    });
    expect(container.querySelector('[data-gradual-blur="top"]')).not.toBeNull();
  });

  it("uses lean FlatList batch props and allocates zero Reanimated shared values per ModelRow", async () => {
    const makeModels = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `codex:gpt-${idx}`,
        harness: "codex" as const,
        name: `GPT ${idx}`,
        settings: idx === 0 ? catalog.models[0].settings : [],
      }));

    desktop.fingerprint = "row-perf-small";
    desktop.listModels.mockResolvedValue({
      ...catalog,
      models: makeModels(2),
      current: { ...catalog.current, model: "codex:gpt-0" },
    });
    desktop.sharedValueCreated = 0;
    await render(undefined, true);
    const sharedValuesWith2Rows = desktop.sharedValueCreated;

    expect(desktop.lastFlatListProps).toEqual({
      initialNumToRender: 8,
      maxToRenderPerBatch: 6,
      windowSize: 3,
    });

    // Selecting and pinning a row work without per-row animated wrappers.
    click("GPT 1");
    expect(draft.chosen?.pick.model).toBe("codex:gpt-1");
    click("Pin GPT 1");
    expect(
      container
        .querySelector('[aria-label="Unpin GPT 1"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    act(() => root.unmount());
    container = document.createElement("div");
    root = createRoot(container);

    desktop.fingerprint = "row-perf-large";
    desktop.listModels.mockResolvedValue({
      ...catalog,
      models: makeModels(12),
      current: { ...catalog.current, model: "codex:gpt-0" },
    });
    desktop.sharedValueCreated = 0;
    await render(undefined, true);
    const sharedValuesWith12Rows = desktop.sharedValueCreated;

    expect(sharedValuesWith12Rows).toBe(sharedValuesWith2Rows);
  });

  it("skips thermal shimmer dots, gradients, and withRepeat loops in EffortScrubber for non-warm efforts or paused animations", () => {
    const onChange = vi.fn();
    const options = [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
      { value: "max", label: "Max" },
    ];
    desktop.reducedMotion = false;
    desktop.sharedValueCreated = 0;
    desktop.withRepeat.mockClear();

    const renderScrubber = (value: string, paused = false) =>
      act(() => {
        root.render(
          <AnimationsPaused value={paused}>
            <EffortScrubber
              label="Effort"
              options={options}
              value={value}
              onChange={onChange}
            />
          </AnimationsPaused>,
        );
      });

    // Non-warm effort ("medium") with full motion enabled: zero thermal gradients, zero withRepeat loops,
    // and only the 5 core track shared values (no thermal or per-stop pulse shared values).
    renderScrubber("medium", false);
    act(() => {
      desktop.lastAdjustableOnLayout?.({
        nativeEvent: { layout: { width: 246 } },
      });
    });
    expect(desktop.withRepeat).not.toHaveBeenCalled();
    expect(container.querySelectorAll("[data-linear-gradient]")).toHaveLength(0);
    expect(desktop.sharedValueCreated).toBe(5);

    // Switching to "high" still triggers zero infinite repeat animations.
    renderScrubber("high", false);
    expect(desktop.withRepeat).not.toHaveBeenCalled();
    expect(container.querySelectorAll("[data-linear-gradient]")).toHaveLength(0);

    // Warm effort ("max") under AnimationsPaused skips infinite withRepeat loops and animated overlays.
    renderScrubber("max", true);
    expect(desktop.withRepeat).not.toHaveBeenCalled();
    // Static floor + rim + thumb sheen only (no wave/ignition gradients or shimmer dots).
    expect(container.querySelectorAll("[data-linear-gradient]")).toHaveLength(3);

    // Unpausing warm effort activates infinite ambient wave & thumb shimmer loops.
    renderScrubber("max", false);
    expect(desktop.withRepeat).toHaveBeenCalled();
    expect(container.querySelectorAll("[data-linear-gradient]")).toHaveLength(5);
  });

  it("skips redundant re-renders in useModelCatalog when background refresh matches cached catalog, and updates when it changes", async () => {
    desktop.fingerprint = "catalog-dedupe-desktop";
    let renders = 0;
    const latest: { catalog: ModelCatalog | null } = { catalog: null };

    function CatalogProbe() {
      renders += 1;
      const { catalog: loaded } = useModelCatalog("project-dedupe");
      latest.catalog = loaded;
      return <div>{loaded ? loaded.models.length : "loading"}</div>;
    }

    // 1. Cold mount loads catalog from RPC (initial null render + resolved render).
    desktop.listModels.mockResolvedValueOnce(structuredClone(catalog));
    await act(async () => {
      root.render(<CatalogProbe />);
      await Promise.resolve();
    });
    expect(renders).toBe(2);
    expect(desktop.listModels).toHaveBeenCalledTimes(1);
    const cachedRef = latest.catalog;
    expect(cachedRef).not.toBeNull();

    // 2. Unmount and remount: cached catalog renders immediately on Frame 0,
    // RPC still fires, resolves with identical payload -> ZERO redundant re-render.
    act(() => root.unmount());
    container = document.createElement("div");
    root = createRoot(container);
    renders = 0;
    desktop.listModels.mockResolvedValueOnce(structuredClone(catalog));

    await act(async () => {
      root.render(<CatalogProbe />);
      await Promise.resolve();
    });
    expect(desktop.listModels).toHaveBeenCalledTimes(2);
    expect(renders).toBe(1);
    expect(latest.catalog).toBe(cachedRef);

    // 3. Unmount and remount when server returns an updated catalog -> updates state cleanly.
    act(() => root.unmount());
    container = document.createElement("div");
    root = createRoot(container);
    renders = 0;
    const updatedCatalog: ModelCatalog = {
      ...structuredClone(catalog),
      models: [
        ...structuredClone(catalog.models),
        {
          id: "claude:opus",
          harness: "claude",
          name: "Opus",
          settings: [],
        },
      ],
    };
    desktop.listModels.mockResolvedValueOnce(updatedCatalog);

    await act(async () => {
      root.render(<CatalogProbe />);
      await Promise.resolve();
    });
    expect(desktop.listModels).toHaveBeenCalledTimes(3);
    expect(renders).toBe(2);
    expect(latest.catalog?.models.map((m) => m.id)).toContain("claude:opus");
  });

  it("clears stale prior-key failure in useModelCatalog when another key succeeds", async () => {
    desktop.fingerprint = "catalog-stale-failure-desktop";
    const latest: { error: string | null; catalog: ModelCatalog | null } = {
      error: null,
      catalog: null,
    };

    function CatalogErrorProbe({ projectId }: { projectId: string }) {
      const result = useModelCatalog(projectId);
      latest.error = result.error;
      latest.catalog = result.catalog;
      return <div>{result.error ?? (result.catalog ? "ok" : "loading")}</div>;
    }

    // 1. project-a fails with an error.
    desktop.listModels.mockRejectedValueOnce(new Error("project-a offline"));
    await act(async () => {
      root.render(<CatalogErrorProbe projectId="project-a" />);
      await Promise.resolve();
    });
    expect(latest.error).toBe("project-a offline");

    // 2. Switch to project-b which succeeds -> clears the stale failure from project-a.
    desktop.listModels.mockResolvedValueOnce(structuredClone(catalog));
    await act(async () => {
      root.render(<CatalogErrorProbe projectId="project-b" />);
      await Promise.resolve();
    });
    expect(latest.error).toBeNull();
    expect(latest.catalog).not.toBeNull();

    // 3. Switch back to project-a while its new RPC is still pending -> must NOT flash the old error.
    let resolvePending!: (value: ModelCatalog) => void;
    desktop.listModels.mockImplementationOnce(
      () =>
        new Promise<ModelCatalog>((resolve) => {
          resolvePending = resolve;
        }),
    );
    await act(async () => {
      root.render(<CatalogErrorProbe projectId="project-a" />);
      await Promise.resolve();
    });
    expect(latest.error).toBeNull();

    await act(async () => {
      resolvePending(structuredClone(catalog));
      await Promise.resolve();
    });
    expect(latest.error).toBeNull();
    expect(latest.catalog).not.toBeNull();
  });

  it("syncs prevSelectedIndexRef during active EffortScrubber pan drag so subsequent resize snaps without springing", () => {
    desktop.reducedMotion = false;
    const options = [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
      { value: "max", label: "Max" },
    ];

    const renderValue = (value: string) =>
      act(() => {
        root.render(
          <EffortScrubber
            label="Effort"
            options={options}
            value={value}
            onChange={(next) => {
              renderValue(next);
            }}
          />,
        );
      });

    renderValue("medium");
    act(() => {
      desktop.lastAdjustableOnLayout?.({
        nativeEvent: { layout: { width: 246 } },
      });
    });

    // Pan-drag from "medium" (1) to "high" (2) and release.
    act(() => {
      desktop.lastPanHandlers.onStart?.({ x: 3 + 125 });
    });
    act(() => {
      desktop.lastPanHandlers.onEnd?.({ velocityX: 0 });
    });

    // Subsequent layout resize at the same selected stop must snap directly without calling withSpring.
    desktop.withSpring.mockClear();
    act(() => {
      desktop.lastAdjustableOnLayout?.({
        nativeEvent: { layout: { width: 326 } },
      });
    });
    expect(desktop.withSpring).not.toHaveBeenCalled();
  });
});
