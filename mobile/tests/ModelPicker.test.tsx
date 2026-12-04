import { act, forwardRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import {
  summarizeProviderUsage,
  type UsageProviderSlide,
} from "@/features/models/UsageDeck";
import { setShowUsageBar } from "@/features/settings/usageBar";
import type { Project } from "@/features/workspace/types";

const desktop = vi.hoisted(() => ({
  fingerprint: "model-picker-desktop",
  deviceId: "model-picker-device",
  configure: vi.fn(),
  dismissTo: vi.fn(),
  back: vi.fn(),
  listModels: vi.fn(),
  usage: vi.fn(),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({
    children,
    accessibilityElementsHidden,
  }: {
    children?: ReactNode;
    accessibilityElementsHidden?: boolean;
  }) => (
    <div aria-hidden={accessibilityElementsHidden || undefined}>{children}</div>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FlatList: <T,>({
    data,
    keyExtractor,
    renderItem,
    ListHeaderComponent,
    ListEmptyComponent,
  }: {
    data: readonly T[];
    keyExtractor?: (item: T, index: number) => string;
    renderItem: (info: { item: T; index: number }) => ReactNode;
    ListHeaderComponent?: ReactNode | (() => ReactNode);
    ListEmptyComponent?: ReactNode | (() => ReactNode);
  }) => {
    const header =
      typeof ListHeaderComponent === "function"
        ? ListHeaderComponent()
        : ListHeaderComponent;
    const empty =
      typeof ListEmptyComponent === "function"
        ? ListEmptyComponent()
        : ListEmptyComponent;
    return (
      <div data-flatlist>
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
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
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
      onClick={onPress}
      disabled={disabled}
      aria-label={accessibilityLabel}
      role={accessibilityRole}
      aria-checked={accessibilityState?.checked}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
    >
      {children}
    </button>
  ),
  ActivityIndicator: () => null,
  Switch: () => null,
  StyleSheet: { hairlineWidth: 1, absoluteFill: {} },
  Alert: { alert: vi.fn() },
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
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: () => null,
    setItem: vi.fn(async () => {}),
  },
}));
vi.mock("react-native-reanimated", () => {
  const anim = {
    duration: () => ({ reduceMotion: () => ({}) }),
  };
  return {
    default: {
      View: ({
        children,
        accessibilityElementsHidden,
      }: {
        children?: ReactNode;
        accessibilityElementsHidden?: boolean;
      }) => (
        <div aria-hidden={accessibilityElementsHidden || undefined}>
          {children}
        </div>
      ),
    },
    Easing: {
      bezier: () => () => 0,
      linear: () => 0,
      inOut: () => () => 0,
      ease: () => 0,
    },
    FadeIn: anim,
    FadeInRight: anim,
    FadeInLeft: anim,
    ReduceMotion: { System: "system" },
    interpolate: (v: number) => v,
    useAnimatedReaction: () => {},
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    useSharedValue: <T,>(initial: T) => {
      let current = initial;
      return {
        get: () => current,
        set: (next: T) => {
          current = next;
        },
      };
    },
    withRepeat: <T,>(value: T) => value,
    withSequence: <T,>(value: T) => value,
    withSpring: <T,>(value: T) => value,
    withTiming: <T,>(value: T) => value,
  };
});
vi.mock("react-native-gesture-handler", () => {
  const chain = () => {
    const self: Record<string, unknown> = {};
    for (const method of [
      "enabled",
      "activeOffsetX",
      "failOffsetY",
      "onBegin",
      "onStart",
      "onUpdate",
      "onEnd",
      "onFinalize",
    ]) {
      self[method] = () => self;
    }
    return self;
  };
  return {
    Gesture: { Pan: chain },
    GestureDetector: ({ children }: { children?: ReactNode }) => (
      <>{children}</>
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
    content: "white",
    muted: "gray",
    faint: "dimgray",
    accent: "blue",
    caution: "amber",
    deletions: "red",
    fileRef: "violet",
    stroke: "gray",
    surface: "black",
    surfaceRaised: "charcoal",
    sheet: "black",
    fill: "darkgray",
    selection: "navy",
    inverse: "black",
  };
  return {
    useColors: () => colors,
    useScheme: () => "dark",
    withAlpha: (color: string) => color,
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
    setShowUsageBar(true);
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
    expect(container.querySelector('[aria-label="Find a model"]')).not.toBeNull();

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
    expect(container.textContent).toContain("No models from this provider yet.");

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
});
