import { act, createRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GlassBlurTarget, LiquidView } from "@/ui/LiquidView";
import type { View } from "react-native";

const runtime = vi.hoisted(() => ({
  os: "android" as "android" | "ios",
  scheme: "dark" as "dark" | "light",
  liquidGlass: false,
  reducedMotion: false,
  reduceTransparency: false,
  reduceTransparencyListener: null as ((enabled: boolean) => void) | null,
  isReduceTransparencyEnabled: vi.fn(),
  addEventListener: vi.fn(),
  removeListener: vi.fn(),
  blur: null as {
    blurTarget?: unknown;
    blurMethod?: string;
    intensity?: number;
    tint?: string;
    style?: unknown[];
  } | null,
  glass: null as {
    tintColor?: string;
    isInteractive?: boolean;
    glassEffectStyle?: unknown;
  } | null,
  gradient: null as {
    colors?: readonly string[];
    locations?: readonly number[];
    start?: { x: number; y: number };
    end?: { x: number; y: number };
  } | null,
  pressableProps: null as {
    onPressIn?: () => void;
    onPressOut?: () => void;
    onPress?: () => void;
  } | null,
  viewStyles: [] as unknown[],
  withSpring: vi.fn((toValue: number, config?: unknown) => ({ toValue, config })),
  withTiming: vi.fn((toValue: number, config?: unknown) => ({ toValue, config })),
}));

vi.mock("expo-blur", () => ({
  BlurView: (
    props: NonNullable<typeof runtime.blur> & { children?: ReactNode },
  ) => {
    runtime.blur = props;
    return <div data-testid="blur">{props.children}</div>;
  },
}));
vi.mock("expo-glass-effect", () => ({
  isLiquidGlassAvailable: () => runtime.liquidGlass,
  GlassView: (
    props: NonNullable<typeof runtime.glass> & { children?: ReactNode },
  ) => {
    runtime.glass = props;
    return <div data-testid="glass">{props.children}</div>;
  },
}));
vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("expo-linear-gradient", () => ({
  LinearGradient: (
    props: NonNullable<typeof runtime.gradient> & { children?: ReactNode },
  ) => {
    runtime.gradient = props;
    return <div data-testid="gradient">{props.children}</div>;
  },
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: {
    isReduceTransparencyEnabled: () => {
      runtime.isReduceTransparencyEnabled();
      return Promise.resolve(runtime.reduceTransparency);
    },
    addEventListener: (event: string, listener: (enabled: boolean) => void) => {
      runtime.addEventListener(event, listener);
      runtime.reduceTransparencyListener = listener;
      return { remove: runtime.removeListener };
    },
  },
  Platform: {
    get OS() {
      return runtime.os;
    },
  },
  StyleSheet: { hairlineWidth: 1 },
  View: ({ children, style }: { children?: ReactNode; style?: unknown }) => {
    runtime.viewStyles.push(style);
    return <div data-testid="opaque-view">{children}</div>;
  },
  Pressable: (props: {
    children?: ReactNode;
    onPressIn?: () => void;
    onPressOut?: () => void;
    onPress?: () => void;
  }) => {
    runtime.pressableProps = props;
    return <div data-testid="pressable">{props.children}</div>;
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  },
  Easing: { in: vi.fn(), out: vi.fn(), cubic: vi.fn() },
  ReduceMotion: { System: "system" },
  useReducedMotion: () => runtime.reducedMotion,
  useSharedValue: (value: number) => ({
    value,
    get: () => value,
    set: vi.fn(),
  }),
  useAnimatedStyle: () => ({}),
  withSpring: (...args: [number, unknown]) => runtime.withSpring(...args),
  withTiming: (...args: [number, unknown]) => runtime.withTiming(...args),
}));
vi.mock("@/ui/theme", () => ({
  useScheme: () => runtime.scheme,
  withAlpha: (color: string, alpha: number) => `${color}:${alpha}`,
  themedStyles: (fn: (colors: { surface: string }) => object) => () =>
    fn({ surface: "surface" }),
}));

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  runtime.os = "android";
  runtime.scheme = "dark";
  runtime.liquidGlass = false;
  runtime.reducedMotion = false;
  runtime.reduceTransparency = false;
  runtime.reduceTransparencyListener = null;
  runtime.isReduceTransparencyEnabled.mockClear();
  runtime.addEventListener.mockClear();
  runtime.removeListener.mockClear();
  runtime.blur = null;
  runtime.glass = null;
  runtime.gradient = null;
  runtime.pressableProps = null;
  runtime.viewStyles = [];
  runtime.withSpring.mockClear();
  runtime.withTiming.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => act(() => root.unmount()));

it("enables Android blur against an explicit target at intensity 34 with specular rim", () => {
  const target = createRef<View>();
  act(() =>
    root.render(
      <GlassBlurTarget value={target}>
        <LiquidView>
          <span>Input</span>
        </LiquidView>
      </GlassBlurTarget>,
    ),
  );
  expect(runtime.blur?.blurTarget).toBe(target);
  expect(runtime.blur?.blurMethod).toBe("dimezisBlurViewSdk31Plus");
  expect(runtime.blur?.intensity).toBe(34);
  expect(runtime.blur?.style).toContainEqual({
    backgroundColor: "surface:0.45",
  });
  expect(runtime.gradient?.colors).toEqual([
    "rgba(255, 255, 255, 0.16)",
    "rgba(255, 255, 255, 0.03)",
    "rgba(255, 255, 255, 0.02)",
    "rgba(255, 255, 255, 0.10)",
  ]);
  expect(runtime.gradient?.locations).toEqual([0, 0.45, 0.7, 1]);
  expect(runtime.gradient?.start).toEqual({ x: 0, y: 0 });
  expect(runtime.gradient?.end).toEqual({ x: 1, y: 1 });
});

it("preserves the untargeted fallback obsidian tint and iOS blur settings", () => {
  act(() =>
    root.render(
      <LiquidView>
        <span>Input</span>
      </LiquidView>,
    ),
  );
  expect(runtime.blur?.blurMethod).toBeUndefined();
  expect(runtime.blur?.intensity).toBe(34);
  expect(runtime.blur?.style).toContainEqual({
    backgroundColor: "rgba(18, 19, 24, 0.74)",
  });
  expect(runtime.blur?.style).not.toContainEqual({
    backgroundColor: "surface:0.45",
  });

  runtime.os = "ios";
  act(() =>
    root.render(
      <GlassBlurTarget value={createRef<View>()}>
        <LiquidView>
          <span>Input</span>
        </LiquidView>
      </GlassBlurTarget>,
    ),
  );
  expect(runtime.blur?.blurMethod).toBeUndefined();
  expect(runtime.blur?.blurTarget).toBeUndefined();
});

it("applies default Obsidian/Alabaster iOS GlassView tints and honors custom tintColor", () => {
  runtime.liquidGlass = true;
  act(() =>
    root.render(
      <LiquidView>
        <span>Glass</span>
      </LiquidView>,
    ),
  );
  expect(runtime.glass?.tintColor).toBe("rgba(12, 13, 18, 0.52)");

  runtime.scheme = "light";
  act(() =>
    root.render(
      <LiquidView>
        <span>Glass Light</span>
      </LiquidView>,
    ),
  );
  expect(runtime.glass?.tintColor).toBe("rgba(255, 255, 255, 0.68)");

  act(() =>
    root.render(
      <LiquidView tintColor="rgba(245, 165, 36, 0.20)">
        <span>Custom Tint</span>
      </LiquidView>,
    ),
  );
  expect(runtime.glass?.tintColor).toBe("rgba(245, 165, 36, 0.20)");
});

it("uses critically damped pressedScale 0.97 spring and degrades cleanly under reduced motion", () => {
  act(() =>
    root.render(
      <LiquidView onPress={vi.fn()}>
        <span>Action</span>
      </LiquidView>,
    ),
  );
  act(() => runtime.pressableProps?.onPressIn?.());
  expect(runtime.withSpring).toHaveBeenCalledWith(0.97, {
    duration: 140,
    dampingRatio: 1.0,
    reduceMotion: "system",
  });
  act(() => runtime.pressableProps?.onPressOut?.());
  expect(runtime.withSpring).toHaveBeenCalledWith(1, {
    duration: 140,
    dampingRatio: 1.0,
    reduceMotion: "system",
  });

  runtime.withSpring.mockClear();
  runtime.withTiming.mockClear();
  runtime.reducedMotion = true;
  act(() =>
    root.render(
      <LiquidView onPress={vi.fn()}>
        <span>Action</span>
      </LiquidView>,
    ),
  );
  act(() => runtime.pressableProps?.onPressIn?.());
  expect(runtime.withSpring).not.toHaveBeenCalled();
  expect(runtime.withTiming).toHaveBeenCalledWith(0.78, { duration: 120 });
  act(() => runtime.pressableProps?.onPressOut?.());
  expect(runtime.withTiming).toHaveBeenCalledWith(1, { duration: 120 });
});

it("renders opaque obsidian/alabaster surface with 1px rim under reduced transparency", async () => {
  runtime.reduceTransparency = true;
  await act(async () => {
    root.render(
      <LiquidView>
        <span>Opaque</span>
      </LiquidView>,
    );
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="blur"]')).toBeNull();
  expect(container.querySelector('[data-testid="glass"]')).toBeNull();
  expect(runtime.viewStyles.at(-1)).toContainEqual({
    backgroundColor: "#121318",
    borderColor: "rgba(235, 235, 235, 0.12)",
    borderWidth: 1,
  });

  runtime.scheme = "light";
  await act(async () => {
    root.render(
      <LiquidView>
        <span>Opaque Light</span>
      </LiquidView>,
    );
    await Promise.resolve();
  });
  expect(runtime.viewStyles.at(-1)).toContainEqual({
    backgroundColor: "#FFFFFF",
    borderColor: "rgba(14, 16, 21, 0.12)",
    borderWidth: 1,
  });

  // Translucent rgba()/hsla() tintColor must NOT overwrite opaque reduced-transparency surface.
  runtime.scheme = "dark";
  await act(async () => {
    root.render(
      <LiquidView tintColor="rgba(255, 100, 103, 0.12)">
        <span>Opaque Over Translucent Tint</span>
      </LiquidView>,
    );
    await Promise.resolve();
  });
  expect(runtime.viewStyles.at(-1)).not.toContainEqual({
    backgroundColor: "rgba(255, 100, 103, 0.12)",
  });

  await act(async () => {
    root.render(
      <LiquidView tintColor="hsla(210, 50%, 50%, 0.25)">
        <span>Opaque Over HSLA Tint</span>
      </LiquidView>,
    );
    await Promise.resolve();
  });
  expect(runtime.viewStyles.at(-1)).not.toContainEqual({
    backgroundColor: "hsla(210, 50%, 50%, 0.25)",
  });

  // Opaque hex tintColor (e.g. #F4F5F7 primary CTA) IS preserved under reduced transparency.
  await act(async () => {
    root.render(
      <LiquidView tintColor="#F4F5F7">
        <span>Opaque Hex CTA</span>
      </LiquidView>,
    );
    await Promise.resolve();
  });
  expect(runtime.viewStyles.at(-1)).toContainEqual({
    backgroundColor: "#F4F5F7",
  });

  act(() => root.unmount());
  expect(runtime.removeListener).toHaveBeenCalledTimes(1);
});

it("shares a single ref-counted AccessibilityInfo subscription across multiple LiquidView instances", async () => {
  await act(async () => {
    root.render(
      <>
        <LiquidView>
          <span>One</span>
        </LiquidView>
        <LiquidView>
          <span>Two</span>
        </LiquidView>
        <LiquidView>
          <span>Three</span>
        </LiquidView>
      </>,
    );
    await Promise.resolve();
  });

  expect(runtime.isReduceTransparencyEnabled).toHaveBeenCalledTimes(1);
  expect(runtime.addEventListener).toHaveBeenCalledTimes(1);
  expect(container.querySelectorAll('[data-testid="blur"]')).toHaveLength(3);
  expect(container.querySelectorAll('[data-testid="opaque-view"]')).toHaveLength(0);

  // One event updates all mounted instances.
  act(() => runtime.reduceTransparencyListener?.(true));
  expect(container.querySelectorAll('[data-testid="blur"]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-testid="opaque-view"]')).toHaveLength(3);

  // Unmounting some instances keeps the shared listener alive.
  act(() =>
    root.render(
      <LiquidView>
        <span>One</span>
      </LiquidView>,
    ),
  );
  expect(runtime.removeListener).not.toHaveBeenCalled();

  // Toggling off still notifies the remaining instance.
  act(() => runtime.reduceTransparencyListener?.(false));
  expect(container.querySelectorAll('[data-testid="blur"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-testid="opaque-view"]')).toHaveLength(0);

  // Unmounting the final instance removes the listener once.
  act(() => root.unmount());
  expect(runtime.removeListener).toHaveBeenCalledTimes(1);
});
