import { act, StrictMode, useState, type ReactNode } from "react";
import { forwardRef, use } from "react";
import { GlassBlurTarget } from "@/ui/LiquidView";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  FloatingTelemetryPill,
  type TelemetryUsageSlide,
} from "@/features/models/FloatingTelemetryPill";
import {
  SessionFrame,
  SessionContent,
  SessionScreen,
  useSessionLayout,
  useKeyboardLift,
} from "@/features/sessions/SessionScreen";
const layout = vi.hoisted(() => ({
  OS: "ios",
  windowHeight: 1000,
  focused: true,
  sidebarExpanded: false,
  anyUnread: false,
  frameRenderCount: 0,
  lastLiquidPressedScale: undefined as number | undefined,
  frameHandler: undefined as undefined | ((event: { endCoordinates: { screenY: number; height: number } }) => void),
  keyboardHandler: undefined as undefined | {
    onStart: (event: { height: number; progress: number; target?: number }) => void;
    onEnd: (event: { height: number; progress: number }) => void;
  },
  onTargetLayout: undefined as undefined | (() => void),
  onBelowLayout: undefined as undefined | ((event: { nativeEvent: { layout: { height: number } } }) => void),
  onComposerLayout: undefined as undefined | ((event: { nativeEvent: { layout: { height: number } } }) => void),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItem: async () => {} },
}));
vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Warning: "warning" },
}));
vi.mock("react-native-gesture-handler", () => ({
  Gesture: {
    Pan: () => {
      const self: Record<string, unknown> = {};
      for (const method of [
        "enabled",
        "activeOffsetX",
        "failOffsetY",
        "onTouchesDown",
        "onStart",
        "onUpdate",
        "onEnd",
        "onFinalize",
      ]) {
        self[method] = () => self;
      }
      return self;
    },
  },
  GestureDetector: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => <svg>{children}</svg>,
  Circle: () => <circle />,
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
    fn(...args),
}));
vi.mock("@/ui/OrbitalRing", () => ({ OrbitalRing: () => null }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: null, command: vi.fn() }),
}));
vi.mock("expo-blur", () => ({
  BlurTargetView: forwardRef<HTMLDivElement, { children?: ReactNode; onLayout?: () => void }>(
    function MockBlurTargetView({ children, onLayout }, ref) {
      layout.onTargetLayout = onLayout;
      return <div ref={ref} data-blur-target>{children}</div>;
    },
  ),
}));

vi.mock("react-native", () => {
  const View = ({ children, onLayout, style, testID }: {
    children?: ReactNode;
    onLayout?: typeof layout.onBelowLayout;
    style?: unknown;
    testID?: string;
  }) => {
    if (onLayout && Array.isArray(style) && style.some((entry) => entry?.minHeight === 22)) {
      layout.onBelowLayout = onLayout;
    } else if (onLayout && !style) {
      layout.onComposerLayout = onLayout;
    }
    const flatStyle = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style && typeof style === "object"
        ? style
        : undefined;
    return <div data-testid={testID} style={flatStyle as React.CSSProperties | undefined}>{children}</div>;
  };
  return {
    Platform: { get OS() { return layout.OS; } },
    findNodeHandle: () => 42,
    Dimensions: { get: () => ({ height: layout.windowHeight }) },
    Keyboard: { addListener: (_name: string, handler: typeof layout.frameHandler) => {
      layout.frameHandler = handler;
      return { remove: () => { layout.frameHandler = undefined; } };
    } },
    View,
    Text: View,
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
    }: {
      children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
      onPress?: () => void;
      accessibilityLabel?: string;
    }) => (
      <button onClick={onPress} aria-label={accessibilityLabel}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    StyleSheet: {
      hairlineWidth: 1,
      absoluteFill: {},
      create: (styles: unknown) => styles,
    },
    useColorScheme: () => "dark",
  };
});
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardGestureArea: ({ children }: { children?: ReactNode }) => (
    <div data-keyboard-gesture-area>{children}</div>
  ),
  useKeyboardHandler: (handler: typeof layout.keyboardHandler) => { layout.keyboardHandler = handler; },
  useKeyboardState: () => false,
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  cancelAnimation: () => {},
  Easing: { out: () => {}, cubic: () => {}, bezier: () => () => 0 },
  ReduceMotion: { System: "system" },
  interpolate: () => 0,
  useAnimatedStyle: (read: () => object) => read(),
  useReducedMotion: () => true,
  useSharedValue: (initial: number) =>
    useState(() => {
      let value = initial;
      return { get: () => value, set: (next: number) => { value = next; } };
    })[0],
  withRepeat: <T,>(value: T) => value,
  withSpring: (value: number) => value,
  withTiming: (value: number) => value,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 20, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@/ui/CircleButton", () => ({
  CircleButton: ({ icon, label, onPress }: { icon: string; label: string; onPress?: () => void }) => (
    <button data-circle-button={icon} aria-label={label} onClick={onPress} />
  ),
}));
vi.mock("@/ui/GradualBlur", () => ({
  GradualBlur: ({ edge, height }: { edge: "top" | "bottom"; height: number }) => (
    <div data-gradual-blur={edge} data-height={String(height)} />
  ),
}));
vi.mock("@/features/workspace/WorkspaceLayout", () => ({
  useSidebarExpanded: () => {
    layout.frameRenderCount += 1;
    return layout.sidebarExpanded;
  },
}));
// The drawer's pager and its loading cover reach native modules; here the
// drawer is shut and no screen switch is under way.
vi.mock("@/ui/ScenePager", () => ({
  useDrawerActions: () => ({
    open: vi.fn(),
    close: vi.fn(),
    closeThen: (change: () => void) => change(),
    allowSwipe: () => () => {},
  }),
  useDrawerSwipe: vi.fn(),
  useSceneSwapping: () => false,
  useSceneSwitching: () => false,
}));
vi.mock("@/ui/DitherLoading", () => ({ DitherLoading: () => null }));
vi.mock("@/features/workspace/UnreadDot", () => ({
  UnreadDot: () => <span data-unread-dot />,
  useAnyUnreadMono: () => layout.anyUnread,
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", async () => ({
  GlassBlurTarget: (await import("react")).createContext<unknown>(undefined),
  LiquidView: ({
    children,
    pressedScale,
  }: {
    children?: ReactNode;
    pressedScale?: number;
  }) => {
    layout.lastLiquidPressedScale = pressedScale;
    return <div>{children}</div>;
  },
  GlassPresence: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@/ui/SceneFade", () => ({
  SceneFadeView: ({ children }: { children: unknown }) => children,
  useHeaderPush: () => ({}),
  useSceneKey: () => "/",
  hasNativeHeader: () => false,
  isModalRoute: () => false,
  HEADER_PUSH_TOTAL: 350,
  GLASS_PUSH_DURATION: 0.36,
  PUSH_DONE_AFTER: 630,
}));
vi.mock("expo-router", () => ({
  usePathname: () => "/",
  useIsFocused: () => layout.focused,
  useGlobalSearchParams: () => ({}),
  router: { push: () => {} },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("__DEV__", false);

describe("persistent session frame", () => {
  it("samples Android page content without including the composer in its blur target", () => {
    layout.OS = "android";
    let target: unknown;
    let pageTarget: unknown;
    function Page() {
      pageTarget = use(GlassBlurTarget);
      return <span>Transcript</span>;
    }
    function Composer() {
      target = use(GlassBlurTarget);
      return <span data-composer>Composer</span>;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(
        <SessionFrame>
          <SessionFrame nativeHeaderHeight={80}>
            <SessionScreen composer={<Composer />}>
              <span data-header>Header declarations</span>
              <SessionContent><Page /></SessionContent>
            </SessionScreen>
          </SessionFrame>
        </SessionFrame>,
      ));
      const background = container.querySelector("[data-blur-target]")!;
      // The navigator's outer frame must not become a second recording target.
      expect(container.querySelectorAll("[data-blur-target]")).toHaveLength(1);
      expect(target).toBeUndefined();
      act(() => layout.onTargetLayout!());
      expect(background.textContent).toContain("Transcript");
      expect(background.querySelector("[data-composer]")).toBeNull();
      expect(background.querySelector("[data-header]")).toBeNull();
      expect((target as { current: unknown }).current).toBe(background);
      expect(pageTarget).toBeUndefined();
    } finally {
      act(() => root.unmount());
      layout.OS = "ios";
    }
  });
  it("reserves the full Android workspace line height below the native header", () => {
    layout.OS = "android";
    function Screen() {
      const { top, pageTop } = useSessionLayout();
      return (
        <SessionScreen below={<span>Workspace and changes</span>}>
          <output>{`${top}:${pageTop}`}</output>
        </SessionScreen>
      );
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<SessionFrame nativeHeaderHeight={80}><Screen /></SessionFrame>));
      expect(layout.onBelowLayout).toBeDefined();
      act(() => layout.onBelowLayout!({ nativeEvent: { layout: { height: 38 } } }));
      expect(container.textContent).toContain("Workspace and changes");
      expect(container.querySelector("output")?.textContent).toBe("156:128");
      // Larger font metrics must also move both content insets down.
      act(() => layout.onBelowLayout!({ nativeEvent: { layout: { height: 50 } } }));
      expect(container.querySelector("output")?.textContent).toBe("168:140");
    } finally {
      act(() => root.unmount());
      layout.OS = "ios";
      layout.onBelowLayout = undefined;
    }
  });

  it("opens a screen reading its own insets and updates its header without a render loop", () => {
    let renders = 0;
    function Screen({ title, compose }: { title: string; compose: boolean }) {
      renders += 1;
      const { top, bottom } = useSessionLayout();
      return (
        <SessionScreen
          title={title}
          action={{ icon: "list", label: "Sessions", onPress: () => {} }}
          composer={compose ? <span>Composer</span> : undefined}
        >
          <output>{`${top}:${bottom}`}</output>
        </SessionScreen>
      );
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (title: string, compose: boolean) => act(() => root.render(
      <StrictMode>
        <SessionFrame><Screen title={title} compose={compose} /></SessionFrame>
      </StrictMode>,
    ));
    try {
      render("Settings", false);
      expect(container.textContent).toContain("Settings");
      expect(container.querySelector("output")?.textContent).toBe("108:12");
      render("Project", true);
      expect(container.textContent).toContain("Project");
      expect(container.textContent).toContain("Composer");
      expect(container.querySelector("output")?.textContent).toBe("108:28");
      render("Settings", false);
      expect(container.textContent).toContain("Settings");
      expect(container.textContent).not.toContain("Composer");
      expect(container.querySelector("output")?.textContent).toBe("108:12");
      expect(renders).toBeLessThan(20);
    } finally {
      act(() => root.unmount());
    }
  });

  it("mounts Layer 4 telemetry slot with +44pt resting clearance and matching keyboard offset, leaving callers without telemetry unchanged", () => {
    function Screen({ withTelemetry }: { withTelemetry: boolean }) {
      const { bottom, dockBottom, bareBottom, keyboardOffset } = useSessionLayout();
      return (
        <SessionScreen
          composer={<span>Composer</span>}
          telemetry={withTelemetry ? <span data-pill>Codex 97%</span> : undefined}
        >
          <output>{`${bottom}:${dockBottom}:${bareBottom}:${keyboardOffset}`}</output>
        </SessionScreen>
      );
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (withTelemetry: boolean) =>
      act(() =>
        root.render(
          <SessionFrame>
            <Screen withTelemetry={withTelemetry} />
          </SessionFrame>,
        ),
      );
    try {
      // Without telemetry: base insets (12 bottom, 28 contentBottom, 52 bareBottom, 4 keyboardOffset).
      render(false);
      expect(container.querySelector('[data-testid="session-telemetry-slot"]')).toBeNull();
      expect(container.querySelector("output")?.textContent).toBe("28:12:52:4");

      // With telemetry: +44pt resting clearance across bottom, dockBottom, bareBottom, and keyboardOffset.
      render(true);
      const slot = container.querySelector<HTMLElement>('[data-testid="session-telemetry-slot"]');
      expect(slot).not.toBeNull();
      expect(slot?.textContent).toContain("Codex 97%");
      expect(slot?.style.paddingBottom).toBe("8px");
      expect(container.querySelector("output")?.textContent).toBe("72:56:96:48");

      // Removing telemetry restores base clearance immediately.
      render(false);
      expect(container.querySelector('[data-testid="session-telemetry-slot"]')).toBeNull();
      expect(container.querySelector("output")?.textContent).toBe("28:12:52:4");
    } finally {
      act(() => root.unmount());
    }
  });

  it("passes the Android page blur target to the Layer 4 telemetry slot without placing it inside BlurTargetView", () => {
    layout.OS = "android";
    let telemetryTarget: unknown;
    function TelemetryProbe() {
      telemetryTarget = use(GlassBlurTarget);
      return <span data-telemetry-probe>Usage</span>;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <SessionFrame nativeHeaderHeight={80}>
            <SessionScreen composer={<span>Composer</span>} telemetry={<TelemetryProbe />}>
              <SessionContent><span>PageBody</span></SessionContent>
            </SessionScreen>
          </SessionFrame>,
        ),
      );
      const background = container.querySelector("[data-blur-target]")!;
      expect(background.querySelector("[data-telemetry-probe]")).toBeNull();
      act(() => layout.onTargetLayout!());
      expect((telemetryTarget as { current: unknown }).current).toBe(background);
    } finally {
      act(() => root.unmount());
      layout.OS = "ios";
    }
  });

  it("omits +44pt TELEMETRY_CLEARANCE when telemetryVisible is false while keeping the telemetry slot mounted", () => {
    function Screen({ telemetryVisible }: { telemetryVisible?: boolean }) {
      const { bottom, dockBottom, bareBottom, keyboardOffset } = useSessionLayout();
      return (
        <SessionScreen
          composer={<span>Composer</span>}
          telemetry={<span data-pill>Probe</span>}
          telemetryVisible={telemetryVisible}
        >
          <output>{`${bottom}:${dockBottom}:${bareBottom}:${keyboardOffset}`}</output>
        </SessionScreen>
      );
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (telemetryVisible?: boolean) =>
      act(() =>
        root.render(
          <SessionFrame>
            <Screen telemetryVisible={telemetryVisible} />
          </SessionFrame>,
        ),
      );
    try {
      // telemetryVisible={false}: slot stays mounted so probes run, zero +44pt phantom gap.
      render(false);
      expect(container.querySelector('[data-testid="session-telemetry-slot"]')).not.toBeNull();
      expect(container.querySelector("output")?.textContent).toBe("28:12:52:4");

      // telemetryVisible={true}: applies +44pt resting clearance.
      render(true);
      expect(container.querySelector('[data-testid="session-telemetry-slot"]')).not.toBeNull();
      expect(container.querySelector("output")?.textContent).toBe("72:56:96:48");
    } finally {
      act(() => root.unmount());
    }
  });

  it("omits the non-native sidebar CircleButton and UnreadDot when iPad sidebar is expanded and uses default pill press compression", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = () =>
      act(() =>
        root.render(
          <SessionFrame>
            <SessionScreen
              pill={{ label: "Luna", onPress: () => {} }}
            >
              <span>Body</span>
            </SessionScreen>
          </SessionFrame>,
        ),
      );
    try {
      layout.sidebarExpanded = false;
      layout.anyUnread = true;
      layout.lastLiquidPressedScale = 999;
      render();
      expect(container.querySelector('[data-circle-button="sidebar"]')).not.toBeNull();
      expect(container.querySelector("[data-unread-dot]")).not.toBeNull();
      // HeaderTitle pill must not pass pressedScale=1.04 (uses LiquidView Obsidian default 0.97).
      expect(layout.lastLiquidPressedScale).toBeUndefined();

      layout.sidebarExpanded = true;
      render();
      expect(container.querySelector('[data-circle-button="sidebar"]')).toBeNull();
      expect(container.querySelector("[data-unread-dot]")).toBeNull();
    } finally {
      layout.sidebarExpanded = false;
      layout.anyUnread = false;
      act(() => root.unmount());
    }
  });
  it("gates the bottom GradualBlur when covered or without a composer", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      // No composer: bottom GradualBlur must not mount.
      act(() =>
        root.render(
          <SessionFrame>
            <SessionScreen title="Settings">
              <span>Body</span>
            </SessionScreen>
          </SessionFrame>,
        ),
      );
      expect(container.querySelector('[data-gradual-blur="bottom"]')).toBeNull();
      expect(container.querySelector('[data-gradual-blur="top"]')).not.toBeNull();

      // With composer and not covered: bottom GradualBlur mounts.
      act(() =>
        root.render(
          <SessionFrame>
            <SessionScreen title="Chat" composer={<span>Composer</span>}>
              <span>Body</span>
            </SessionScreen>
          </SessionFrame>,
        ),
      );
      expect(container.querySelector('[data-gradual-blur="bottom"]')).not.toBeNull();

      // Covered (standAside): neither top nor bottom GradualBlur mounts.
      act(() =>
        root.render(
          <SessionFrame standAside>
            <SessionScreen title="Chat" composer={<span>Composer</span>}>
              <span>Body</span>
            </SessionScreen>
          </SessionFrame>,
        ),
      );
      expect(container.querySelector('[data-gradual-blur="bottom"]')).toBeNull();
      expect(container.querySelector('[data-gradual-blur="top"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("avoids nested KeyboardGestureArea on nativeHeaderHeight frames unless explicitly enabled", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      // Outer frame provides KeyboardGestureArea once; inner native-header frame uses plain View.
      act(() =>
        root.render(
          <SessionFrame>
            <SessionFrame nativeHeaderHeight={80}>
              <span>Pushed screen</span>
            </SessionFrame>
          </SessionFrame>,
        ),
      );
      expect(container.querySelectorAll("[data-keyboard-gesture-area]")).toHaveLength(1);

      // Standalone native-header frame omits KeyboardGestureArea by default.
      act(() =>
        root.render(
          <SessionFrame nativeHeaderHeight={80}>
            <span>Pushed screen</span>
          </SessionFrame>,
        ),
      );
      expect(container.querySelectorAll("[data-keyboard-gesture-area]")).toHaveLength(0);

      // Native modal sheet opts in explicitly via keyboardGestureArea={true}.
      act(() =>
        root.render(
          <SessionFrame nativeHeaderHeight={80} keyboardGestureArea={true}>
            <span>Modal sheet</span>
          </SessionFrame>,
        ),
      );
      expect(container.querySelectorAll("[data-keyboard-gesture-area]")).toHaveLength(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it("bails out of SessionFrame re-renders on shallow-equal setChrome publications", () => {
    const stableComposer = <span>Composer</span>;
    let updateScreen!: (next: { title: string; tick: number }) => void;
    function Screen() {
      const [state, setState] = useState({ title: "Chat", tick: 0 });
      updateScreen = setState;
      return (
        <SessionScreen title={state.title} composer={stableComposer}>
          <span>{state.tick}</span>
        </SessionScreen>
      );
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      layout.focused = true;
      act(() =>
        root.render(
          <SessionFrame>
            <Screen />
          </SessionFrame>,
        ),
      );
      const rendersAfterMount = layout.frameRenderCount;

      // Simulate losing and regaining focus so SessionScreen's useLayoutEffect re-publishes identical chrome.
      layout.focused = false;
      act(() => updateScreen({ title: "Chat", tick: 1 }));
      layout.focused = true;
      act(() => updateScreen({ title: "Chat", tick: 2 }));
      expect(layout.frameRenderCount).toBe(rendersAfterMount);

      // Changing a Chrome field does trigger a SessionFrame update.
      act(() => updateScreen({ title: "Renamed", tick: 3 }));
      expect(layout.frameRenderCount).toBeGreaterThan(rendersAfterMount);
      expect(container.textContent).toContain("Renamed");
    } finally {
      layout.focused = true;
      act(() => root.unmount());
    }
  });

  it("retains +44pt TELEMETRY_CLEARANCE across in-place project switches when real FloatingTelemetryPill stays visible", () => {
    const slidesByProject: Record<string, TelemetryUsageSlide[]> = {
      "proj-a": [
        {
          providerId: "codex",
          label: "Codex",
          percent: 94,
          tone: "ready",
          resetLabel: "6d left",
        },
      ],
      "~": [
        {
          providerId: "claude",
          label: "Claude",
          percent: 78,
          tone: "ready",
          resetLabel: "4h left",
        },
      ],
      "proj-empty": [],
    };

    function SwitchableProjectHost({ projectId }: { projectId: string }) {
      const [telemetryVisible, setTelemetryVisible] = useState(false);
      const { bottom, dockBottom, bareBottom, keyboardOffset } = useSessionLayout();
      return (
        <SessionScreen
          composer={<span>Composer</span>}
          telemetryVisible={telemetryVisible}
          telemetry={
            <FloatingTelemetryPill
              key={projectId}
              projectId={projectId}
              activeProvider="codex"
              slides={slidesByProject[projectId]}
              onVisibleChange={setTelemetryVisible}
            />
          }
        >
          <output>{`${bottom}:${dockBottom}:${bareBottom}:${keyboardOffset}`}</output>
        </SessionScreen>
      );
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    const renderProject = (projectId: string) =>
      act(() =>
        root.render(
          <StrictMode>
            <SessionFrame>
              <SwitchableProjectHost projectId={projectId} />
            </SessionFrame>
          </StrictMode>,
        ),
      );

    try {
      // Project A mounts with visible telemetry pill -> +44pt clearance (dockBottom = 56).
      renderProject("proj-a");
      expect(container.textContent).toContain("Codex");
      expect(container.querySelector("output")?.textContent).toBe("72:56:96:48");

      // In-place switch to Chats (~) with warm visible pill -> retains +44pt clearance.
      renderProject("~");
      expect(container.textContent).toContain("Claude");
      expect(container.querySelector("output")?.textContent).toBe("72:56:96:48");

      // In-place switch to a project without slides -> drops clearance cleanly (dockBottom = 12).
      renderProject("proj-empty");
      expect(container.querySelector("output")?.textContent).toBe("28:12:52:4");

      // In-place switch while unfocused (e.g. /projects sheet) then refocus -> restores +44pt.
      layout.focused = false;
      renderProject("proj-a");
      layout.focused = true;
      renderProject("proj-a");
      expect(container.textContent).toContain("Codex");
      expect(container.querySelector("output")?.textContent).toBe("72:56:96:48");
    } finally {
      layout.focused = true;
      act(() => root.unmount());
    }
  });

  it("grows the bottom GradualBlur height dynamically by composerGrowth when the composer area expands", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    layout.onComposerLayout = undefined;
    try {
      act(() =>
        root.render(
          <SessionFrame>
            <SessionScreen composer={<span>Composer + Ledge</span>}>
              <span>Transcript</span>
            </SessionScreen>
          </SessionFrame>,
        ),
      );
      expect(layout.onComposerLayout).toBeDefined();
      const bottomBlurHeight = () =>
        Number(
          container
            .querySelector('[data-gradual-blur="bottom"]')
            ?.getAttribute("data-height"),
        );

      // Resting composer measurement: 60 (composerHeight) + 0 (growth) + 12 (composerBottom) + 16 (FADE) = 88.
      act(() =>
        layout.onComposerLayout!({ nativeEvent: { layout: { height: 60 } } }),
      );
      expect(bottomBlurHeight()).toBe(88);

      // Composer + ledge/card expands to 144 (+84 growth): 60 + 84 + 12 + 16 = 172.
      act(() =>
        layout.onComposerLayout!({ nativeEvent: { layout: { height: 144 } } }),
      );
      expect(bottomBlurHeight()).toBe(172);

      // Collapsing back to resting height shrinks the bottom blur height cleanly.
      act(() =>
        layout.onComposerLayout!({ nativeEvent: { layout: { height: 60 } } }),
      );
      expect(bottomBlurHeight()).toBe(88);
    } finally {
      layout.onComposerLayout = undefined;
      act(() => root.unmount());
    }
  });
});

it("keeps the composer above the settled iOS keyboard through rotation and stale animation completions", () => {
  layout.OS = "ios";
  layout.windowHeight = 1000;
  const container = document.createElement("div");
  const root = createRoot(container);
  function Probe() {
    const style = useKeyboardLift(0) as unknown as { transform: { translateY: number }[] };
    return <span data-lift={style.transform[0].translateY} />;
  }
  const render = () => act(() => root.render(<Probe />));
  const lift = () => container.querySelector("[data-lift]")!.getAttribute("data-lift");
  try {
    render();
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 600, height: 400 } }));
    render();
    expect(lift()).toBe("-400");
    layout.windowHeight = 600;
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 400, height: 200 } }));
    act(() => layout.keyboardHandler!.onEnd({ height: 0, progress: 0 }));
    render();
    expect(lift()).toBe("-200");
    // A real dismissal still wins, even if an old show animation ends later.
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 600, height: 200 } }));
    act(() => layout.keyboardHandler!.onEnd({ height: 400, progress: 1 }));
    render();
    expect(lift()).toBe("0");
  } finally {
    act(() => root.unmount());
  }
});

it("does not apply a previous transition's settled iOS keyboard when onEnd beats the frame event", () => {
  layout.OS = "ios";
  layout.windowHeight = 1000;
  const container = document.createElement("div");
  const root = createRoot(container);
  function Probe() {
    const style = useKeyboardLift(0) as unknown as { transform: { translateY: number }[] };
    return <span data-lift={style.transform[0].translateY} />;
  }
  const render = () => act(() => root.render(<Probe />));
  const lift = () => container.querySelector("[data-lift]")!.getAttribute("data-lift");
  try {
    render();
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 600, height: 400 } }));
    // Dismissal: onEnd lands before UIKit's settled frame.
    act(() => layout.keyboardHandler!.onStart({ height: 0, progress: 0 }));
    act(() => layout.keyboardHandler!.onEnd({ height: 0, progress: 0 }));
    render();
    expect(lift()).toBe("0");
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 1000, height: 400 } }));
    render();
    expect(lift()).toBe("0");
    // Show again: the dismissed overlap must not hold the composer down.
    act(() => layout.keyboardHandler!.onStart({ height: 0, progress: 0 }));
    act(() => layout.keyboardHandler!.onEnd({ height: 300, progress: 1 }));
    render();
    expect(lift()).toBe("-300");
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 700, height: 300 } }));
    render();
    expect(lift()).toBe("-300");
  } finally {
    act(() => root.unmount());
  }
});

it("ignores another input's settled keyboard frame and still corrects its owner's rotation", () => {
  layout.OS = "ios";
  layout.windowHeight = 1000;
  const container = document.createElement("div");
  const root = createRoot(container);
  // The native-view mock assigns this input tag 42.
  const owner = { current: null };
  function Probe() {
    const style = useKeyboardLift(0, owner) as unknown as { transform: { translateY: number }[] };
    return <span data-lift={style.transform[0].translateY} />;
  }
  const render = () => act(() => root.render(<Probe />));
  const lift = () => container.querySelector("[data-lift]")!.getAttribute("data-lift");
  try {
    render();
    act(() => layout.keyboardHandler!.onStart({ height: 400, progress: 1, target: 7 }));
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 600, height: 400 } }));
    act(() => layout.keyboardHandler!.onEnd({ height: 400, progress: 1 }));
    render();
    expect(lift()).toBe("0");

    act(() => layout.keyboardHandler!.onStart({ height: 400, progress: 1, target: 42 }));
    layout.windowHeight = 600;
    act(() => layout.frameHandler!({ endCoordinates: { screenY: 400, height: 200 } }));
    act(() => layout.keyboardHandler!.onEnd({ height: 400, progress: 1 }));
    render();
    expect(lift()).toBe("-200");
  } finally {
    act(() => root.unmount());
  }
});
