import { act, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EmptySession,
  type StartingSessionPreview,
} from "@/features/sessions/EmptySession";
import type { Project } from "@/features/workspace/types";

const state = vi.hoisted(() => ({
  reducedMotion: false,
  settled: true,
  lastOrbital: null as { size?: number; strokeWidth?: number; tone?: string } | null,
  lastShimmer: null as { duration?: number; text?: string } | null,
}));

vi.mock("react-native", () => {
  const flatten = (style: unknown): CSSProperties | undefined =>
    Array.isArray(style)
      ? (Object.assign({}, ...style.filter(Boolean)) as CSSProperties)
      : style && typeof style === "object"
        ? (style as CSSProperties)
        : undefined;
  return {
    Image: () => <img alt="" />,
    ScrollView: ({ children, style }: { children?: ReactNode; style?: unknown }) => (
      <div data-scroll-view style={flatten(style)}>
        {children}
      </div>
    ),
    View: ({
      children,
      testID,
      pointerEvents,
      style,
    }: {
      children?: ReactNode;
      testID?: string;
      pointerEvents?: string;
      style?: unknown;
    }) => (
      <div
        data-testid={testID}
        data-pointer-events={pointerEvents}
        style={flatten(style)}
      >
        {children}
      </div>
    ),
    Text: ({
      children,
      numberOfLines,
      style,
    }: {
      children?: ReactNode;
      numberOfLines?: number;
      style?: unknown;
    }) => (
      <span data-lines={numberOfLines} style={flatten(style)}>
        {children}
      </span>
    ),
    StyleSheet: {
      absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
      create: (styles: unknown) => styles,
    },
  };
});

vi.mock("react-native-keyboard-controller", () => ({
  useReanimatedKeyboardAnimation: () => ({
    progress: { get: () => 0 },
  }),
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({
      children,
      testID,
      pointerEvents,
      style,
    }: {
      children?: ReactNode;
      testID?: string;
      pointerEvents?: string;
      style?: unknown;
    }) => {
      const flat = Array.isArray(style)
        ? (Object.assign({}, ...style.filter(Boolean)) as CSSProperties)
        : style && typeof style === "object"
          ? (style as CSSProperties)
          : undefined;
      return (
        <div
          data-testid={testID}
          data-pointer-events={pointerEvents}
          style={flat}
        >
          {children}
        </div>
      );
    },
  },
  Easing: {
    out: () => () => 0,
    quad: () => 0,
    cubic: () => 0,
    bezier: () => () => 0,
  },
  FadeIn: {
    duration: () => ({ easing: () => ({}) }),
  },
  useAnimatedStyle: (read: () => object) => read(),
  useReducedMotion: () => state.reducedMotion,
  useSharedValue: (initial: number) =>
    useState(() => {
      let value = initial;
      return {
        get: () => value,
        set: (next: number) => {
          value = next;
        },
      };
    })[0],
  withTiming: (value: number) => value,
}));

vi.mock("@/features/background/AsciiField", () => ({
  AsciiField: ({ still }: { still?: boolean }) => (
    <div data-testid="ascii-field" data-still={String(still)} />
  ),
}));
vi.mock("@/features/background/FadingBackground", () => ({
  FadingBackground: () => <div data-testid="fading-background" />,
}));
vi.mock("@/features/mascots/PixelMascot", () => ({ PixelMascot: () => null }));
vi.mock("@/features/settings/appearance", () => ({
  useAsciiMonochrome: () => [false, () => {}] as const,
}));
vi.mock("@/ui/brand", () => ({ MONOCODE_MARK: 1 }));
vi.mock("@/ui/Icon", () => ({ Icon: ({ name }: { name: string }) => <span data-icon={name} /> }));
vi.mock("@/ui/OrbitalRing", () => ({
  OrbitalRing: (props: { size?: number; strokeWidth?: number; tone?: string }) => {
    state.lastOrbital = props;
    return <div data-testid="orbital-ring" />;
  },
}));
vi.mock("@/ui/Shimmer", () => ({
  Shimmer: ({ children, duration }: { children: string; duration?: number }) => {
    state.lastShimmer = { duration, text: children };
    return <span data-testid="shimmer-label">{children}</span>;
  },
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  COMPOSER_FADE: 16,
  useSessionLayout: () => ({
    top: 96,
    bottom: 112,
    settled: state.settled,
    extraContentPadding: { get: () => 0 },
  }),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    background: "#07080A",
    bubble: "#1E1F24",
    content: "#FFFFFF",
    muted: "#9AA0A6",
    mark: "#FFFFFF",
  };
  return {
    useColors: () => colors,
    themedStyles: (create: (value: typeof colors) => object) => () =>
      create(colors),
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = {
  id: "proj-1",
  name: "Monocode",
  path: "/repo",
  machine: "desktop",
  branch: "main",
  color: "blue",
  additions: 0,
  deletions: 0,
};

describe("EmptySession optimistic starting preview", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const render = (starting: StartingSessionPreview | null = null) =>
    act(() =>
      root.render(
        <EmptySession
          project={project}
          starting={starting}
          accessory={<div data-testid="live-sessions">Live</div>}
        />,
      ),
    );

  beforeEach(() => {
    state.reducedMotion = false;
    state.settled = true;
    state.lastOrbital = null;
    state.lastShimmer = null;
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => act(() => root.unmount()));

  it("renders the optimistic user bubble, attachment count, OrbitalRing, and Shimmer while keeping the ambient background mounted", () => {
    render(null);
    expect(container.querySelector('[data-testid="ascii-field"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="empty-starting-preview"]')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="live-sessions"]')
        ?.parentElement?.getAttribute("data-pointer-events"),
    ).toBe("box-none");

    // Short single-line message without attachments -> pill-round 21px radius.
    render({
      text: "Fix the login bug",
      attachmentsCount: 0,
      label: "Starting session…",
    });
    expect(container.querySelector('[data-testid="ascii-field"]')).not.toBeNull();
    const preview = container.querySelector<HTMLElement>(
      '[data-testid="empty-starting-preview"]',
    );
    expect(preview).not.toBeNull();
    expect(preview?.style.paddingTop).toBe("96px");
    expect(preview?.style.paddingBottom).toBe("112px");
    expect(preview?.textContent).toContain("Fix the login bug");
    expect(preview?.textContent).not.toContain("attachment");
    expect(container.querySelector('[data-testid="orbital-ring"]')).not.toBeNull();
    expect(state.lastOrbital).toEqual({
      size: 16,
      strokeWidth: 1.6,
      tone: "working",
    });
    expect(state.lastShimmer).toEqual({
      duration: 2.4,
      text: "Starting session…",
    });
    // Accessory disables pointer events while starting is active.
    expect(
      container
        .querySelector('[data-testid="live-sessions"]')
        ?.parentElement?.getAttribute("data-pointer-events"),
    ).toBe("none");

    // Message with attachments renders attachment count and 14px bubble radius.
    render(null);
    render({
      text: "Check these screenshots",
      attachmentsCount: 2,
      label: "Creating worktree…",
    });
    const previewWithAttachments = container.querySelector<HTMLElement>(
      '[data-testid="empty-starting-preview"]',
    )!;
    expect(previewWithAttachments.textContent).toContain("2 attachments");
    expect(previewWithAttachments.textContent).toContain("Check these screenshots");
    expect(container.querySelector('[data-testid="shimmer-label"]')?.textContent).toBe(
      "Creating worktree…",
    );
    const bubble = previewWithAttachments.querySelector<HTMLElement>(
      "span",
    )?.parentElement;
    expect(bubble?.style.borderRadius).toBe("14px");

    // Singular attachment count renders "1 attachment".
    render(null);
    render({
      text: "",
      attachmentsCount: 1,
      label: "Starting chat…",
    });
    expect(
      container.querySelector('[data-testid="empty-starting-preview"]')?.textContent,
    ).toContain("1 attachment");
  });

  it("keeps accessory and starting preview at opacity 0 while layout is unsettled", () => {
    // Unsettled with no starting preview: heroDissolve is 0, yet lift must still hold opacity at 0.
    state.settled = false;
    render(null);
    expect(
      container.querySelector<HTMLElement>('[data-testid="live-sessions"]')
        ?.parentElement?.style.opacity,
    ).toBe("0");

    // Once settled, accessory lifts to opacity 1 cleanly.
    state.settled = true;
    render(null);
    expect(
      container.querySelector<HTMLElement>('[data-testid="live-sessions"]')
        ?.parentElement?.style.opacity,
    ).toBe("1");

    // Unsettled with starting preview: even after enter reaches 1, previewStyle must hold opacity at 0.
    const starting: StartingSessionPreview = {
      text: "Booting",
      attachmentsCount: 0,
      label: "Starting session…",
    };
    state.settled = false;
    render(starting);
    // Re-render after effect sets enter shared value to 1.
    render(starting);
    expect(
      container.querySelector<HTMLElement>('[data-testid="empty-starting-preview"]')
        ?.style.opacity,
    ).toBe("0");

    // Settling reveals the starting preview cleanly.
    state.settled = true;
    render(starting);
    expect(
      container.querySelector<HTMLElement>('[data-testid="empty-starting-preview"]')
        ?.style.opacity,
    ).toBe("1");
  });
});
