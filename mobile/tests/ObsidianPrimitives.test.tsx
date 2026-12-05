import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  scheme: "dark" as "dark" | "light",
  reducedMotion: false,
  kvStore: new Map<string, string>(),
  withRepeat: vi.fn((animation: unknown, reps?: number, reverse?: boolean) => ({
    animation,
    reps,
    reverse,
  })),
  withTiming: vi.fn((toValue: number, config?: unknown) => ({ toValue, config })),
  cancelAnimation: vi.fn(),
  hugeiconsProps: null as {
    icon?: unknown;
    size?: number;
    color?: unknown;
    strokeWidth?: number;
  } | null,
  svgCircles: [] as Record<string, unknown>[],
  svgPaths: [] as Record<string, unknown>[],
  gradientProps: [] as Record<string, unknown>[],
  maskedViewCount: 0,
  textLayouts: [] as ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void)[],
}));

vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => runtime.kvStore.get(key) ?? null,
    setItem: (key: string, value: string) => {
      runtime.kvStore.set(key, value);
      return Promise.resolve();
    },
  },
}));
vi.mock("expo-blur", () => ({
  BlurView: ({ children }: { children?: ReactNode }) => (
    <div data-testid="blur-view">{children}</div>
  ),
}));
vi.mock("@react-native-masked-view/masked-view", () => ({
  default: ({ children }: { children?: ReactNode }) => {
    runtime.maskedViewCount += 1;
    return <div data-testid="masked-view">{children}</div>;
  },
}));
vi.mock("expo-linear-gradient", () => ({
  LinearGradient: (props: Record<string, unknown> & { children?: ReactNode }) => {
    runtime.gradientProps.push(props);
    return <div data-testid="linear-gradient">{props.children}</div>;
  },
}));
vi.mock("@hugeicons/react-native", () => ({
  HugeiconsIcon: (props: NonNullable<typeof runtime.hugeiconsProps>) => {
    runtime.hugeiconsProps = props;
    return <span data-testid="hugeicons" />;
  },
}));
vi.mock("react-native-svg", () => ({
  default: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => (
    <svg data-testid="svg" width={props.width as number} height={props.height as number}>
      {children}
    </svg>
  ),
  Circle: (props: Record<string, unknown>) => {
    runtime.svgCircles.push(props);
    return <circle data-testid="svg-circle" />;
  },
  Path: (props: Record<string, unknown>) => {
    runtime.svgPaths.push(props);
    return <path data-testid="svg-path" d={props.d as string} />;
  },
}));
vi.mock("react-native", () => ({
  Appearance: { setColorScheme: vi.fn() },
  Platform: {
    OS: "ios",
    select: (map: Record<string, unknown>) => map.ios ?? map.default,
  },
  useColorScheme: () => runtime.scheme,
  StyleSheet: {
    hairlineWidth: 1,
    absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
    create: <T,>(styles: T) => styles,
    flatten: (style: unknown) => {
      if (!style) return {};
      if (Array.isArray(style)) {
        return Object.assign({}, ...style.filter(Boolean));
      }
      return style;
    },
  },
  View: ({
    children,
    onLayout,
    style,
  }: {
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
    style?: unknown;
  }) => {
    if (onLayout) runtime.textLayouts.push(onLayout);
    return (
      <div data-testid="view" data-style={JSON.stringify(style)}>
        {children}
      </div>
    );
  },
  Text: ({ children, style }: { children?: ReactNode; style?: unknown }) => (
    <span data-testid="text" data-style={JSON.stringify(style)}>
      {children}
    </span>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => (
      <div data-testid="animated-view">{children}</div>
    ),
  },
  Easing: { linear: "linear" },
  useReducedMotion: () => runtime.reducedMotion,
  useSharedValue: (value: number) => ({
    value,
    get: () => value,
    set: vi.fn(),
  }),
  useAnimatedStyle: () => ({}),
  withRepeat: (...args: [unknown, number?, boolean?]) => runtime.withRepeat(...args),
  withTiming: (...args: [number, unknown?]) => runtime.withTiming(...args),
  cancelAnimation: (...args: [unknown]) => runtime.cancelAnimation(...args),
}));

import { AsciiField } from "@/features/background/AsciiField";
import { useDiffTheme } from "@/features/changes/diffTheme";
import {
  setAsciiMonochrome,
  useAsciiMonochrome,
} from "@/features/settings/appearance";
import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { GradualBlur } from "@/ui/GradualBlur";
import { Icon } from "@/ui/Icon";
import { OrbitalRing } from "@/ui/OrbitalRing";
import { Shimmer } from "@/ui/Shimmer";
import {
  contentAlpha,
  mix,
  paletteFor,
  palettes,
  radii,
  TABULAR_NUMS,
  THEMES,
  type ThemeName,
} from "@/ui/theme";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  runtime.scheme = "dark";
  runtime.reducedMotion = false;
  runtime.kvStore.clear();
  runtime.withRepeat.mockClear();
  runtime.withTiming.mockClear();
  runtime.cancelAnimation.mockClear();
  runtime.hugeiconsProps = null;
  runtime.svgCircles = [];
  runtime.svgPaths = [];
  runtime.gradientProps = [];
  runtime.maskedViewCount = 0;
  runtime.textLayouts = [];
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
});

describe("theme.ts Obsidian Dark & Alabaster Light tokens", () => {
  it("exposes exact Obsidian Dark and Alabaster Light surfaces, signals, and content-ink ramp", () => {
    expect(THEMES.mono.label).toBe("Obsidian");

    expect(palettes.dark).toMatchObject({
      background: "#07080A",
      drawer: "#0C0D10",
      sheet: "#121318",
      surface: "#121318",
      surfaceRaised: "#1A1C22",
      nativePlane: "#141414",
      content: "#EBEBEB",
      inkStrong: "#F4F5F7",
      muted: "#A1A6B2",
      faint: "#737782",
      inverse: "#07080A",
      inverseSurface: "#F4F5F7",
      accent: "#F4F5F7",
      additions: "#00D492",
      deletions: "#FF6467",
      caution: "#F5A524",
      stroke: "rgba(235, 235, 235, 0.08)",
      hairline: "rgba(235, 235, 235, 0.06)",
      selection: "rgba(235, 235, 235, 0.10)",
      fill: "rgba(235, 235, 235, 0.06)",
      thumb: "rgba(255, 255, 255, 0.12)",
      rail: mix("#07080A", "#EBEBEB", 0.14),
      inkFill14: mix("#07080A", "#EBEBEB", 0.14),
      bubble: "rgba(235, 235, 235, 0.10)",
      listCard: "#121318",
      listDivider: "rgba(235, 235, 235, 0.06)",
      signalGreen: "#18E642",
      signalGreenGlow: "rgba(24, 230, 66, 0.28)",
      signalCrimson: "#FF5454",
      thermalUltra: "#B78BFA",
      orchTint: "#F6CFFF",
      orchFg: "rgba(246, 207, 255, 0.92)",
      orchFill: "rgba(246, 207, 255, 0.11)",
      orchBorder: "rgba(246, 207, 255, 0.28)",
      inkFill03: "rgba(235, 235, 235, 0.03)",
      inkFill04: "rgba(235, 235, 235, 0.04)",
      inkFill06: "rgba(235, 235, 235, 0.06)",
      inkFill10: "rgba(235, 235, 235, 0.10)",
      inkFill20: "rgba(235, 235, 235, 0.20)",
      silverPlate: ["#F7F8FA", "#D9DDE3", "#B8BFC9", "#E5E8EE", "#C4CBD5"],
    });

    expect(palettes.light).toMatchObject({
      background: "#F6F7F9",
      drawer: "#EFF1F5",
      sheet: "#FFFFFF",
      surface: "#FFFFFF",
      surfaceRaised: "#EAECEF",
      nativePlane: "#FAFAFB",
      content: "#0E1015",
      inkStrong: "#0E1015",
      muted: "#4B515E",
      faint: "#767D8C",
      inverse: "#FAFAFC",
      inverseSurface: "#0E1015",
      accent: "#0E1015",
      additions: "#047857",
      deletions: "#BE123C",
      caution: "#C27600",
      rail: mix("#F6F7F9", "#0E1015", 0.14),
      bubble: "rgba(14, 16, 21, 0.10)",
      inkFill14: mix("#F6F7F9", "#0E1015", 0.14),
      signalGreen: "#08A82F",
      signalGreenGlow: "rgba(8, 168, 47, 0.18)",
      signalCrimson: "#D92638",
      thermalUltra: "#7C3AED",
      orchTint: "#9333EA",
      orchFg: "#9333EA",
      orchFill: "rgba(147, 51, 234, 0.10)",
      orchBorder: "rgba(147, 51, 234, 0.25)",
      inkFill03: "#FFFFFF",
    });

    expect(contentAlpha("dark", 0.06)).toBe("rgba(235, 235, 235, 0.06)");
    expect(contentAlpha("light", 0.1)).toBe("rgba(14, 16, 21, 0.1)");
    expect(TABULAR_NUMS).toEqual({ fontVariant: ["tabular-nums"] });
    expect(radii).toEqual({
      pill: 999,
      card: 20,
      ledge: 14,
      row: 12,
      chip: 8,
      sheet: 28,
      panel: 30,
    });
  });

  it("preserves all additive Palette keys across every tinted theme", () => {
    const names: ThemeName[] = ["mono", "ocean", "grove", "ember", "iris", "rose"];
    for (const name of names) {
      for (const scheme of ["dark", "light"] as const) {
        const p = paletteFor(scheme, name, "theme");
        expect(p.nativePlane).toBeTruthy();
        expect(p.signalGreen).toBeTruthy();
        expect(p.orchFg).toBeTruthy();
        expect(p.inkFill03).toBeTruthy();
        expect(p.inkFill14).toMatch(/^#[0-9a-f]{6}$/i);
        expect(p.rail).toBe(p.inkFill14);
        expect(p.silverPlate).toHaveLength(5);
      }
    }
  });
});

describe("diffTheme.ts MonoCode Native parity", () => {
  it("aligns dark foregrounds to #00D492 / #FF6467 and keeps light colors intact", () => {
    let captured: ReturnType<typeof useDiffTheme> | null = null;
    function Probe() {
      captured = useDiffTheme();
      return null;
    }

    runtime.scheme = "dark";
    act(() => root.render(<Probe />));
    expect(captured).toEqual({
      status: {
        modified: "#FBBF24",
        added: "#00D492",
        deleted: "#FF6467",
        untracked: "#38BDF8",
      },
      add: {
        row: "rgba(16, 185, 129, 0.15)",
        gutter: "rgba(16, 185, 129, 0.25)",
        fg: "#00D492",
      },
      del: {
        row: "rgba(244, 63, 94, 0.15)",
        gutter: "rgba(244, 63, 94, 0.25)",
        fg: "#FF6467",
      },
    });

    runtime.scheme = "light";
    act(() => root.render(<Probe />));
    expect(captured!.add.fg).toBe("#047857");
    expect(captured!.del.fg).toBe("#be123c");
  });
});

describe("Shimmer.tsx dual-layer 2.8s sweep and reduced motion", () => {
  it("runs a 2.8s linear repeating sweep with visible 54% fallback base ink", () => {
    act(() => root.render(<Shimmer style={{ fontSize: 13 }}>Working...</Shimmer>));
    expect(runtime.maskedViewCount).toBe(1);
    expect(runtime.withTiming).toHaveBeenCalledWith(1, {
      duration: 2800,
      easing: "linear",
    });
    expect(runtime.withRepeat).toHaveBeenCalledWith(expect.anything(), -1, false);
    const views = Array.from(container.querySelectorAll('[data-testid="view"]'));
    expect(
      views.some((node) =>
        (node.getAttribute("data-style") ?? "").includes("rgba(235, 235, 235, 0.54)"),
      ),
    ).toBe(true);
  });

  it("renders static text with zero animation loop when reduced motion is enabled", () => {
    runtime.reducedMotion = true;
    act(() =>
      root.render(
        <Shimmer style={{ fontSize: 13, color: "#A1A6B2" }}>Working...</Shimmer>,
      ),
    );
    expect(runtime.maskedViewCount).toBe(0);
    expect(runtime.withRepeat).not.toHaveBeenCalled();
    expect(container.textContent).toBe("Working...");
  });

  it("renders static text with zero MaskedView and cancels animations when AnimationsPaused is true", () => {
    act(() =>
      root.render(
        <AnimationsPaused value={true}>
          <Shimmer style={{ fontSize: 13 }}>Working...</Shimmer>
        </AnimationsPaused>,
      ),
    );
    expect(runtime.maskedViewCount).toBe(0);
    expect(runtime.withRepeat).not.toHaveBeenCalled();
    expect(container.textContent).toBe("Working...");
    expect(
      container.querySelector('[data-testid="text"]')?.getAttribute("data-style") ?? "",
    ).toContain("rgba(235, 235, 235, 0.54)");

    // Active shimmer cancels its animation and drops MaskedView when paused flips false -> true.
    act(() =>
      root.render(
        <AnimationsPaused value={false}>
          <Shimmer style={{ fontSize: 13 }}>Working...</Shimmer>
        </AnimationsPaused>,
      ),
    );
    expect(runtime.maskedViewCount).toBe(1);
    expect(runtime.withRepeat).toHaveBeenCalledTimes(1);
    runtime.cancelAnimation.mockClear();

    act(() =>
      root.render(
        <AnimationsPaused value={true}>
          <Shimmer style={{ fontSize: 13 }}>Working...</Shimmer>
        </AnimationsPaused>,
      ),
    );
    expect(runtime.cancelAnimation).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="masked-view"]')).toBeNull();
    expect(container.textContent).toBe("Working...");
  });
});

describe("GradualBlur.tsx GPU pass budget", () => {
  it("defaults to 2 offscreen MaskedView + BlurView steps while allowing custom steps", () => {
    act(() =>
      root.render(<GradualBlur edge="bottom" height={60} color="#07080A" />),
    );
    expect(container.querySelectorAll('[data-testid="masked-view"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="blur-view"]')).toHaveLength(2);

    act(() =>
      root.render(<GradualBlur edge="top" height={60} color="#07080A" steps={3} />),
    );
    expect(container.querySelectorAll('[data-testid="masked-view"]')).toHaveLength(3);
  });
});

describe("OrbitalRing.tsx non-blinking orbital arc sweep", () => {
  it("renders working 2.8s emerald and caution 3.2s amber rotating arcs", () => {
    act(() => root.render(<OrbitalRing size={40} strokeWidth={2} tone="working" />));
    expect(runtime.svgCircles).toHaveLength(2);
    expect(runtime.svgCircles[0].stroke).toBe("rgba(24, 230, 66, 0.22)");
    expect(runtime.svgCircles[1].stroke).toBe("#18E642");
    expect(runtime.svgCircles[1].strokeLinecap).toBe("round");
    expect(runtime.withTiming).toHaveBeenCalledWith(360, {
      duration: 2800,
      easing: "linear",
    });
    expect(runtime.withRepeat).toHaveBeenCalledTimes(1);

    runtime.svgCircles = [];
    runtime.withTiming.mockClear();
    runtime.withRepeat.mockClear();

    act(() => root.render(<OrbitalRing size={40} strokeWidth={2} tone="caution" />));
    expect(runtime.svgCircles).toHaveLength(2);
    expect(runtime.svgCircles[0].stroke).toBe("rgba(245, 165, 36, 0.26)");
    expect(runtime.svgCircles[1].stroke).toBe("#F5A524");
    expect(runtime.withTiming).toHaveBeenCalledWith(360, {
      duration: 3200,
      easing: "linear",
    });
  });

  it("renders only the crisp static base ring when inactive or under reduced motion", () => {
    act(() => root.render(<OrbitalRing active={false} />));
    expect(runtime.svgCircles).toHaveLength(1);
    expect(runtime.withRepeat).not.toHaveBeenCalled();

    runtime.svgCircles = [];
    runtime.reducedMotion = true;
    act(() => root.render(<OrbitalRing active />));
    expect(runtime.svgCircles).toHaveLength(1);
    expect(runtime.withRepeat).not.toHaveBeenCalled();
  });
});

describe("Icon.tsx custom MonoCode Native SVGs", () => {
  it("renders sidebar with left vertical bar at x=8.5 and fileDiff with exact GPUI paths", () => {
    act(() => root.render(<Icon name="sidebar" size={18} color="#F4F5F7" />));
    expect(runtime.svgPaths.map((p) => p.d)).toContain("M8.5 8L8.5 16");
    expect(runtime.svgPaths.map((p) => p.d)).not.toContain("M16 8L16 16");

    runtime.svgPaths = [];
    act(() => root.render(<Icon name="fileDiff" size={18} color="#F4F5F7" />));
    expect(runtime.svgPaths).toHaveLength(3);
    expect(runtime.svgPaths[0].d).toBe("M5.9925 12V18M9 14.9925L3 14.9925");
    expect(runtime.svgPaths[1].d).toBe("M3 22H9");

    act(() => root.render(<Icon name="share" size={16} color="#F6CFFF" />));
    expect(runtime.hugeiconsProps?.color).toBe("#F6CFFF");
    expect(runtime.hugeiconsProps?.size).toBe(16);
  });
});

describe("AsciiField.tsx Obsidian wave backdrop", () => {
  it("renders at opacity 0.44 with Obsidian hues, bottom fade gradient, and 10fps animation", () => {
    vi.useFakeTimers();
    act(() => root.render(<AsciiField />));
    act(() => {
      runtime.textLayouts[0]?.({ nativeEvent: { layout: { width: 120, height: 240 } } });
    });

    const outerText = container.querySelector('[data-testid="text"]');
    expect(outerText?.getAttribute("data-style")).toContain('"opacity":0.44');

    const initialText = container.textContent;
    expect(initialText?.trim().length).toBeGreaterThan(0);

    const runColors = Array.from(container.querySelectorAll('[data-testid="text"]'))
      .slice(1)
      .map((el) => JSON.parse(el.getAttribute("data-style") ?? "{}").color);
    const allowedHues = new Set(["#8EB8F8", "#B794F6", "#D2A8E8", "#C8D6E8", "#74E2B8"]);
    expect(runColors.length).toBeGreaterThan(0);
    for (const c of runColors) {
      expect(allowedHues.has(c)).toBe(true);
    }

    // Smooth bottom dissolution into colors.background (#07080A) by 55% height
    expect(container.querySelectorAll('[data-testid="linear-gradient"]')).toHaveLength(1);
    const latestGradient = runtime.gradientProps.at(-1);
    expect(latestGradient?.locations).toEqual([0, 0.23, 0.41, 0.55, 1]);
    expect(latestGradient?.colors).toContain("#07080A");

    // Advances frames at 10fps when active
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.textContent).not.toBe(initialText);
  });

  it("freezes under AnimationsPaused, still, or reduced motion and supports monochrome mode", () => {
    vi.useFakeTimers();
    act(() =>
      root.render(
        <AnimationsPaused value={true}>
          <AsciiField monochrome />
        </AnimationsPaused>,
      ),
    );
    act(() => {
      runtime.textLayouts[0]?.({ nativeEvent: { layout: { width: 120, height: 240 } } });
    });
    const frozenText = container.textContent;
    const runColors = Array.from(container.querySelectorAll('[data-testid="text"]'))
      .slice(1)
      .map((el) => JSON.parse(el.getAttribute("data-style") ?? "{}").color);
    expect(runColors.every((c) => c === "#EBEBEB")).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.textContent).toBe(frozenText);
  });

  it("ignores 0x0 layouts without spinning an interval and uses Alabaster Light hues in light mode", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    act(() => root.render(<AsciiField />));
    act(() => {
      runtime.textLayouts[0]?.({ nativeEvent: { layout: { width: 0, height: 0 } } });
    });
    expect(container.querySelector('[data-testid="text"]')).toBeNull();
    expect(setIntervalSpy).not.toHaveBeenCalled();

    runtime.scheme = "light";
    act(() => root.render(<AsciiField />));
    act(() => {
      runtime.textLayouts.at(-1)?.({
        nativeEvent: { layout: { width: 120, height: 240 } },
      });
    });

    const lightHues = new Set([
      "#3B6EC8",
      "#6B4EC7",
      "#9A4EA8",
      "#4D647D",
      "#1E8F6B",
    ]);
    const runColors = Array.from(container.querySelectorAll('[data-testid="text"]'))
      .slice(1)
      .map((el) => JSON.parse(el.getAttribute("data-style") ?? "{}").color);
    expect(runColors.length).toBeGreaterThan(0);
    expect(runColors.every((c) => lightHues.has(c))).toBe(true);

    setIntervalSpy.mockRestore();
  });

  it("persists monochrome wave field preference via useAsciiMonochrome and setAsciiMonochrome", () => {
    let current = false;
    function Probe() {
      const [mono] = useAsciiMonochrome();
      current = mono;
      return <span data-testid="mono">{String(mono)}</span>;
    }

    setAsciiMonochrome(false);
    act(() => root.render(<Probe />));
    expect(current).toBe(false);

    act(() => setAsciiMonochrome(true));
    expect(current).toBe(true);
    expect(runtime.kvStore.get("asciiField.monochrome")).toBe("true");

    act(() => setAsciiMonochrome(false));
    expect(current).toBe(false);
    expect(runtime.kvStore.get("asciiField.monochrome")).toBe("false");
  });
});
