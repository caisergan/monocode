import { act, useEffect, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SegmentedSwitch } from "@/ui/SegmentedSwitch.android";

const animation = vi.hoisted(() => ({ reaction: undefined as undefined | (() => void) }));
vi.mock("react-native-reanimated", () => ({
  useReducedMotion: () => false,
  useAnimatedReaction: (read: () => number | null, react: (next: number | null, previous: number | null) => void) => {
    useEffect(() => {
      let previous: number | null = null;
      animation.reaction = () => { const next = read(); react(next, previous); previous = next; };
      animation.reaction();
    });
  },
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: (next: number | null) => void, next: number | null) => fn(next) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("react-native", () => ({
  View: ({ children, testID, style }: { children?: ReactNode; testID?: string; style?: unknown }) => (
    <div
      data-testid={testID}
      style={(Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style) as CSSProperties}
    >
      {children}
    </div>
  ),
  Text: ({ children, style }: { children?: ReactNode; style?: unknown }) => (
    <span style={(Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style) as CSSProperties}>
      {children}
    </span>
  ),
  Pressable: ({ children, onPress, accessibilityRole, accessibilityLabel, accessibilityState, style }: {
    children?: ReactNode;
    onPress: () => void;
    accessibilityRole?: string;
    accessibilityLabel: string;
    accessibilityState: { selected: boolean };
    style?: unknown;
  }) => (
    <button
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState.selected}
      style={(Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style) as CSSProperties}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ children, innerStyle }: { children: ReactNode; innerStyle?: unknown }) => (
    <div data-testid="liquid-track" style={innerStyle as CSSProperties}>{children}</div>
  ),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#EBEBEB",
    thumb: "rgba(255, 255, 255, 0.12)",
    caution: "#F5A524",
  };
  return {
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    useScheme: () => "dark",
    useColors: () => colors,
    contentAlpha: (_scheme: string, alpha: number) => `rgba(235, 235, 235, ${alpha})`,
    withAlpha: (hex: string, alpha: number) => `rgba(${hex},${alpha})`,
    themedStyles: (create: (c: typeof colors) => object) => () => create(colors),
  };
});

it("keeps the selected label visible without layout events, across switches and remounts", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  const segments = [
    { value: "new", label: "New", icon: <i data-icon="compose" /> },
    { value: "sessions", label: "Sessions", icon: <i data-icon="list" /> },
  ];
  const render = (value: string, key = "first") => act(() => root.render(
    <SegmentedSwitch key={key} segments={segments} value={value} onChange={onChange} />,
  ));
  try {
    // No onLayout events or animated progress updates are delivered.
    render("new");
    expect(container.textContent).toBe("New");
    expect(container.querySelectorAll("[data-icon]")).toHaveLength(2);
    const buttons = container.querySelectorAll("button");
    act(() => buttons[0].click());
    expect(onChange).not.toHaveBeenCalled();
    act(() => buttons[1].click());
    expect(onChange).toHaveBeenCalledWith("sessions");
    render("sessions");
    expect(container.textContent).toBe("Sessions");
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe("Sessions");
    render("new", "remounted");
    expect(container.textContent).toBe("New");
  } finally {
    act(() => root.unmount());
  }
});

it("updates selected labels during a swipe before the pager commits value", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let position = 0;
  const progress = { get: () => position } as import("react-native-reanimated").SharedValue<number>;
  const segments = [
    { value: "new", label: "New", icon: <i /> },
    { value: "sessions", label: "Sessions", icon: <i /> },
  ];
  try {
    act(() => root.render(<SegmentedSwitch segments={segments} value="new" progress={progress} onChange={() => {}} />));
    expect(container.textContent).toBe("New");
    act(() => { position = 0.6; animation.reaction?.(); });
    expect(container.textContent).toBe("Sessions");
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe("Sessions");
    act(() => { position = -2; animation.reaction?.(); });
    expect(container.textContent).toBe("New");
    act(() => root.render(<SegmentedSwitch segments={segments} value="sessions" onChange={() => {}} />));
    expect(container.textContent).toBe("Sessions");
  } finally { act(() => root.unmount()); }
});

it("renders iconOnly mode with compact badges, 38pt track, and full accessibility labels on Android", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  const segments = [
    { value: "chat", label: "New", icon: <i data-icon="compose" /> },
    {
      value: "sessions",
      label: "Sessions",
      icon: <i data-icon="list" />,
      badge: 1,
      badgeUrgent: true,
      accessibilityLabel: "Sessions, 1 needs attention",
    },
    {
      value: "changes",
      label: "Changes",
      icon: <i data-icon="fileDiff" />,
      badge: 4,
      accessibilityLabel: "Changes, 4 files",
    },
  ];
  try {
    act(() =>
      root.render(
        <SegmentedSwitch
          iconOnly
          segments={segments}
          value="chat"
          onChange={onChange}
        />,
      ),
    );
    const track = container.querySelector<HTMLElement>('[data-testid="liquid-track"]')!;
    expect(track.style.height).toBe("38px");
    // No visible text labels in iconOnly mode — only badge counts "1" and "4".
    expect(container.textContent).toBe("14");
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs).toHaveLength(3);
    expect(tabs[0].getAttribute("aria-label")).toBe("New");
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].getAttribute("aria-label")).toBe("Sessions, 1 needs attention");
    expect(tabs[2].getAttribute("aria-label")).toBe("Changes, 4 files");
    expect(container.querySelector('[data-testid="segment-badge-urgent"]')?.textContent).toBe("1");
    expect(container.querySelector('[data-testid="segment-badge"]')?.textContent).toBe("4");
    act(() => tabs[2].click());
    expect(onChange).toHaveBeenCalledWith("changes");
  } finally {
    act(() => root.unmount());
  }
});
