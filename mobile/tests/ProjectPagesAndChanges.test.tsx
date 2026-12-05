import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { barAction, ChangesView } from "@/features/changes/ChangesView";
import { CommitSheet } from "@/features/changes/CommitSheet";
import { DiffScreen } from "@/features/changes/DiffScreen";
import {
  CHATS_VIEWS,
  PROJECT_VIEWS,
  projectSegments,
  projectViews,
} from "@/features/workspace/projectHeader";
import {
  ProjectPages,
  ProjectSwitch,
  useProjectPages,
} from "@/features/workspace/ProjectPages";
import type { ChangedFile } from "@/features/workspace/types";
import { SegmentedSwitch } from "@/ui/SegmentedSwitch";

const mocks = vi.hoisted(() => ({
  width: 390,
  progress: 0,
  pagerPageCount: 0,
  pagerPage: 0,
  reducedMotion: false,
  withSpring: vi.fn((to: number, config?: object) => ({ to, config })),
  withTiming: vi.fn((to: number, config?: object) => ({ to, config })),
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  routerPush: vi.fn(),
  routerBack: vi.fn(),
  gitRun: vi.fn(async () => ({})),
  gitReload: vi.fn(),
  gitStatus: null as {
    branch: string;
    defaultBranch: string | null;
    remote: string | null;
    upstream: string | null;
    ahead: number;
    behind: number;
    aheadOfDefault: number;
    pr: { number: number; url: string } | null;
    canGenerate: boolean;
  } | null,
  lastCodeViewProps: null as { rows: unknown[]; palette?: string[]; wrap: boolean } | null,
  lastHeaderBlurColor: null as string | null,
}));

vi.mock("react-native", () => {
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return typeof style === "object" ? (style as Record<string, unknown>) : {};
  };
  const View = ({
    children,
    testID,
    style,
  }: {
    children?: ReactNode;
    testID?: string;
    style?: unknown;
  }) => {
    const flat = flatten(style);
    const transform = Array.isArray(flat.transform)
      ? JSON.stringify(flat.transform)
      : undefined;
    return (
      <div
        data-testid={testID}
        data-transform={transform}
        style={flat as CSSProperties}
      >
        {children}
      </div>
    );
  };
  return {
    Platform: { OS: "ios", select: (obj: Record<string, string>) => obj.ios ?? obj.default },
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn() },
    ActivityIndicator: () => <span data-testid="spinner" />,
    View,
    ScrollView: View,
    Text: ({ children, testID, style }: { children?: ReactNode; testID?: string; style?: unknown }) => (
      <span data-testid={testID} style={flatten(style) as CSSProperties}>
        {children}
      </span>
    ),
    TextInput: ({
      value,
      onChangeText,
      placeholder,
    }: {
      value?: string;
      onChangeText?: (v: string) => void;
      placeholder?: string;
    }) => (
      <input
        data-testid="commit-input"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChangeText?.(e.target.value)}
      />
    ),
    Pressable: ({
      children,
      onPress,
      accessibilityRole,
      accessibilityLabel,
      accessibilityState,
      disabled,
      testID,
      style,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityRole?: string;
      accessibilityLabel?: string;
      accessibilityState?: { selected?: boolean; checked?: boolean | "mixed"; expanded?: boolean };
      disabled?: boolean;
      testID?: string;
      style?: unknown;
    }) => {
      const resolvedStyle = typeof style === "function" ? style({ pressed: false }) : style;
      return (
        <button
          data-testid={testID}
          role={accessibilityRole}
          aria-label={accessibilityLabel}
          aria-selected={accessibilityState?.selected}
          aria-expanded={accessibilityState?.expanded}
          disabled={disabled}
          style={flatten(resolvedStyle) as CSSProperties}
          onClick={onPress}
        >
          {children}
        </button>
      );
    },
    StyleSheet: {
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
      absoluteFill: {},
    },
  };
});

vi.mock("react-native-reanimated", async () => {
  const rn = await import("react-native");
  return {
    default: {
      View: rn.View,
      Text: rn.Text,
    },
    ReduceMotion: { System: "system", Always: "always", Never: "never" },
    FadeIn: { duration: () => ({}) },
    interpolate: (val: number, input: number[], output: number[]) => {
      const [i0, i1] = input;
      const [o0, o1] = output;
      const t = Math.max(0, Math.min(1, (val - i0) / (i1 - i0)));
      return o0 + (o1 - o0) * t;
    },
    useReducedMotion: () => mocks.reducedMotion,
    useSharedValue: (initial: number) => {
      let current = initial;
      return {
        get: () => current,
        set: (next: unknown) => {
          current = typeof next === "number" ? next : ((next as { to?: number })?.to ?? current);
        },
      };
    },
    useAnimatedStyle: (factory: () => object) => factory(),
    withSpring: mocks.withSpring,
    withTiming: mocks.withTiming,
  };
});

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "Light", Medium: "Medium", Heavy: "Heavy" },
  NotificationFeedbackType: { Success: "Success", Warning: "Warning", Error: "Error" },
  impactAsync: mocks.impactAsync,
  notificationAsync: mocks.notificationAsync,
  selectionAsync: mocks.selectionAsync,
}));

vi.mock("expo-router", () => ({
  router: { push: mocks.routerPush, back: mocks.routerBack },
  Stack: {
    Screen: ({ options }: { options?: { headerTitle?: () => ReactNode } }) => (
      <div data-testid="stack-header">{options?.headerTitle?.()}</div>
    ),
  },
}));

vi.mock("react-native-gesture-handler", async () => {
  const rn = await import("react-native");
  return { GestureHandlerRootView: rn.View };
});

vi.mock("@expo/ui", () => ({
  BottomSheet: ({ isPresented, children }: { isPresented: boolean; children?: ReactNode }) =>
    isPresented ? <div data-testid="commit-bottom-sheet">{children}</div> : null,
  RNHostView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  frame: () => ({}),
}));

vi.mock("@/ui/ContentPane", () => ({
  useContentWidth: () => mocks.width,
}));

vi.mock("@/ui/ScenePager", () => ({
  useScenePager: (page: number, _onChange: (p: number) => void, pageCount: number) => {
    mocks.pagerPage = page;
    mocks.pagerPageCount = pageCount;
    return { get: () => mocks.progress };
  },
}));

vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({
    children,
    onPress,
    accessibilityLabel,
    innerStyle,
    tintColor,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    innerStyle?: Record<string, unknown>;
    tintColor?: string;
  }) =>
    onPress ? (
      <button
        data-testid="liquid-cta"
        data-tint={tintColor ?? ""}
        aria-label={accessibilityLabel}
        style={innerStyle as CSSProperties}
        onClick={onPress}
      >
        {children}
      </button>
    ) : (
      <div data-testid="liquid-track" style={innerStyle as CSSProperties}>
        {children}
      </div>
    ),
}));

vi.mock("@/ui/GradualBlur", () => ({
  GradualBlur: () => <div data-testid="gradual-blur" />,
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <span data-icon={name} data-color={color ?? ""} />
  ),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    background: "#07080A",
    drawer: "#0C0D10",
    sheet: "#121318",
    surface: "#121318",
    surfaceRaised: "#1A1C22",
    nativePlane: "#141414",
    listCard: "#121318",
    listDivider: "rgba(235, 235, 235, 0.06)",
    stroke: "rgba(235, 235, 235, 0.08)",
    hairline: "rgba(235, 235, 235, 0.06)",
    selection: "rgba(235, 235, 235, 0.10)",
    content: "#EBEBEB",
    muted: "#A1A6B2",
    faint: "#737782",
    accent: "#F4F5F7",
    additions: "#00D492",
    deletions: "#FF6467",
    caution: "#F5A524",
    inverse: "#07080A",
    inverseSurface: "#F4F5F7",
    fill: "rgba(235, 235, 235, 0.06)",
    thumb: "rgba(255, 255, 255, 0.12)",
    inkFill04: "rgba(235, 235, 235, 0.04)",
    inkFill06: "rgba(235, 235, 235, 0.06)",
    inkFill10: "rgba(235, 235, 235, 0.10)",
  };
  return {
    radii: { card: 20, row: 12, pill: 999 },
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    contentAlpha: (_scheme: string, alpha: number) => `rgba(235, 235, 235, ${alpha})`,
    withAlpha: (hex: string, alpha: number) => `rgba(${hex},${alpha})`,
    useColors: () => colors,
    useScheme: () => "dark",
    themedStyles: (factory: (c: typeof colors) => object) => () => factory(colors),
  };
});

vi.mock("@/features/connection/ConnectionProvider", () => ({
  useLinkNoun: () => "desktop",
}));
vi.mock("@/features/connection/useProjectGit", () => ({
  useProjectGit: () => ({
    status: mocks.gitStatus,
    error: null,
    run: mocks.gitRun,
    reload: mocks.gitReload,
  }),
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  PageBottomBlur: () => <div data-testid="page-bottom-blur" />,
  useSessionLayout: () => ({ pageTop: 0, bareBottom: 0, dockBottom: 0 }),
}));
vi.mock("@/features/files/FileTypeIcon", () => ({
  FileTypeIcon: ({ name }: { name: string }) => <span data-file-icon={name} />,
}));
vi.mock("@/features/files/CodeView", () => ({
  CodeView: (props: { rows: unknown[]; palette?: string[]; wrap: boolean }) => {
    mocks.lastCodeViewProps = props;
    return <div data-testid="code-view" />;
  },
}));
vi.mock("@/features/files/codeScreen", () => ({
  CodeHeaderTitle: ({ name, children }: { name: string; children?: ReactNode }) => (
    <div data-testid="code-header-title">
      <span>{name}</span>
      <span>{children}</span>
    </div>
  ),
  HeaderBlur: ({ color }: { color: string }) => {
    mocks.lastHeaderBlurColor = color;
    return null;
  },
  HeaderButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button aria-label={label} onClick={onPress} />
  ),
  useWrapPreference: () => [false, vi.fn()] as const,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleFiles: ChangedFile[] = [
  {
    relative: "src/app/index.tsx",
    status: "modified",
    additions: 42,
    deletions: 7,
    staged: false,
    unstaged: true,
    palette: ["#569CD6", "#CE9178"],
    lines: [
      { kind: "hunk", oldNumber: null, newNumber: null, text: "@@ -1,3 +1,4 @@" },
      { kind: "context", oldNumber: 1, newNumber: 1, text: "import React from 'react';" },
      { kind: "del", oldNumber: 2, newNumber: null, text: "const oldVal = 1;", runs: [["const", 0]] },
      { kind: "add", oldNumber: null, newNumber: 2, text: "const newVal = 2;", runs: [["const", 0]] },
    ],
  },
  {
    relative: "src/ui/badge.tsx",
    status: "added",
    additions: 18,
    deletions: 0,
    staged: true,
    unstaged: false,
    palette: ["#569CD6"],
    lines: [{ kind: "add", oldNumber: null, newNumber: 1, text: "export const Badge = () => null;" }],
  },
];

describe("Wave 2D: ProjectHeader, SegmentedSwitch, ProjectPages, ChangesView, CommitSheet, DiffScreen", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    mocks.width = 390;
    mocks.progress = 0;
    mocks.pagerPageCount = 0;
    mocks.pagerPage = 0;
    mocks.reducedMotion = false;
    mocks.withSpring.mockClear();
    mocks.withTiming.mockClear();
    mocks.impactAsync.mockClear();
    mocks.notificationAsync.mockClear();
    mocks.selectionAsync.mockClear();
    mocks.routerPush.mockClear();
    mocks.routerBack.mockClear();
    mocks.gitRun.mockReset().mockResolvedValue({});
    mocks.gitReload.mockClear();
    mocks.gitStatus = null;
    mocks.lastCodeViewProps = null;
    mocks.lastHeaderBlurColor = null;
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it("exposes 3 views for git projects and 2 views for Chats (~) with rich accessibility labels", () => {
    expect(PROJECT_VIEWS).toEqual(["chat", "sessions", "changes"]);
    expect(CHATS_VIEWS).toEqual(["chat", "sessions"]);
    expect(projectViews(false)).toEqual(["chat", "sessions", "changes"]);
    expect(projectViews(true)).toEqual(["chat", "sessions"]);

    const gitSegments = projectSegments(false, {
      sessionsBadge: 1,
      sessionsUrgent: true,
      changesCount: 4,
    });
    expect(gitSegments.map((s) => s.value)).toEqual(["chat", "sessions", "changes"]);
    expect(gitSegments[1].accessibilityLabel).toBe("Sessions, 1 needs attention");
    expect(gitSegments[2].accessibilityLabel).toBe("Changes, 4 files");

    const chatsSegments = projectSegments(true, { sessionsBadge: 2, changesCount: 5 });
    expect(chatsSegments.map((s) => s.value)).toEqual(["chat", "sessions"]);
    expect(chatsSegments[1].label).toBe("Chats");
    expect(chatsSegments[1].accessibilityLabel).toBe("Chats, 2");
  });

  it("renders iOS iconOnly SegmentedSwitch with 38pt track, badges, critically damped spring, and reduced-motion fallback", () => {
    const onChange = vi.fn();
    const segments = projectSegments(false, {
      sessionsBadge: 1,
      sessionsUrgent: true,
      changesCount: 4,
    });

    act(() =>
      root.render(
        <SegmentedSwitch iconOnly segments={segments} value="chat" onChange={onChange} />,
      ),
    );
    const track = container.querySelector<HTMLElement>('[data-testid="liquid-track"]')!;
    expect(track.style.height).toBe("38px");
    // Only badge digits appear as text, never segment labels.
    expect(container.textContent).toBe("14");
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs).toHaveLength(3);
    expect(tabs[0].getAttribute("aria-label")).toBe("New");
    expect(tabs[1].getAttribute("aria-label")).toBe("Sessions, 1 needs attention");
    expect(tabs[2].getAttribute("aria-label")).toBe("Changes, 4 files");
    expect(container.querySelector('[data-testid="segment-badge-urgent"]')?.textContent).toBe("1");
    expect(container.querySelector('[data-testid="segment-badge"]')?.textContent).toBe("4");

    // Critically damped spring used on tap when reduced motion is off.
    expect(mocks.withSpring).toHaveBeenCalledWith(
      0,
      expect.objectContaining({ duration: 240, dampingRatio: 1.0, reduceMotion: "system" }),
    );

    act(() => tabs[2].click());
    expect(mocks.selectionAsync).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("changes");

    // Reduced motion switches to timing fade instead of spring.
    mocks.reducedMotion = true;
    mocks.withTiming.mockClear();
    act(() =>
      root.render(
        <SegmentedSwitch iconOnly segments={segments} value="changes" onChange={onChange} />,
      ),
    );
    expect(mocks.withTiming).toHaveBeenCalledWith(2, { duration: 120 });
  });

  it("lays out 2 pages and 3 pages in correct row-reverse visual order with exact translateX offsets and clamps Chats (~)", () => {
    let controls: ReturnType<typeof useProjectPages> | null = null;
    function Harness({
      projectKey,
      isChats = false,
      withChanges = true,
    }: {
      projectKey: string;
      isChats?: boolean;
      withChanges?: boolean;
    }) {
      const pages = useProjectPages(projectKey, true, isChats);
      controls = pages;
      return (
        <>
          <ProjectSwitch
            pages={pages}
            isChats={isChats}
            sessionsBadge={1}
            sessionsUrgent
            changesCount={3}
          />
          <ProjectPages
            pages={pages}
            isChats={isChats}
            chat={<span>ChatPage</span>}
            sessions={<span>SessionsPage</span>}
            changes={withChanges ? <span>ChangesPage</span> : undefined}
          />
        </>
      );
    }

    // 3-page git project: DOM order [changes, sessions, chat] under flexDirection: row-reverse
    // puts visual left-to-right order as chat (x=0), sessions (x=390), changes (x=780).
    mocks.progress = 0;
    act(() => root.render(<Harness projectKey="repo-1" isChats={false} withChanges />));
    expect(mocks.pagerPageCount).toBe(3);
    const pagesEl = container.querySelector<HTMLElement>('[data-testid="project-pages"]')!;
    expect(pagesEl.style.width).toBe("1170px"); // 390 * 3
    expect(pagesEl.style.flexDirection).toBe("row-reverse");
    const children = [...pagesEl.children].map((el) => el.getAttribute("data-testid"));
    expect(children).toEqual(["project-page-changes", "project-page-sessions", "project-page-chat"]);
    expect(pagesEl.getAttribute("data-transform")).toBe(JSON.stringify([{ translateX: 0 }]));

    // Progress = 1 (Sessions) -> translateX = -390.
    mocks.progress = 1;
    act(() => root.render(<Harness projectKey="repo-1" isChats={false} withChanges />));
    expect(
      container.querySelector<HTMLElement>('[data-testid="project-pages"]')!.getAttribute("data-transform"),
    ).toBe(JSON.stringify([{ translateX: -390 }]));

    // Progress = 2 (Changes) -> translateX = -780.
    mocks.progress = 2;
    act(() => controls!.setView("changes"));
    act(() => root.render(<Harness projectKey="repo-1" isChats={false} withChanges />));
    expect(controls!.view).toBe("changes");
    expect(
      container.querySelector<HTMLElement>('[data-testid="project-pages"]')!.getAttribute("data-transform"),
    ).toBe(JSON.stringify([{ translateX: -780 }]));

    // Switching to Chats (~) clamps view cleanly to "chat" and shrinks to 2 pages (780px).
    mocks.progress = 0;
    act(() => root.render(<Harness projectKey="repo-1" isChats withChanges />));
    expect(mocks.pagerPageCount).toBe(2);
    expect(controls!.view).toBe("chat");
    const chatsPagesEl = container.querySelector<HTMLElement>('[data-testid="project-pages"]')!;
    expect(chatsPagesEl.style.width).toBe("780px");
    expect([...chatsPagesEl.children].map((el) => el.getAttribute("data-testid"))).toEqual([
      "project-page-sessions",
      "project-page-chat",
    ]);

    // Backward compatibility: omitting `changes` on a git project renders 2 pages cleanly.
    act(() => root.render(<Harness projectKey="repo-2" isChats={false} withChanges={false} />));
    expect(container.querySelector<HTMLElement>('[data-testid="project-pages"]')!.style.width).toBe("780px");
  });

  it("renders Obsidian ChangesView collapsible cards, Medium haptics on staging, contextual CTA, and clean empty state", async () => {
    const onChanged = vi.fn();
    act(() =>
      root.render(
        <ChangesView
          projectId="repo-1"
          active
          files={sampleFiles}
          onChanged={onChanged}
        />,
      ),
    );

    const stagedCard = container.querySelector<HTMLElement>('[data-testid="changes-section-staged"]')!;
    const unstagedCard = container.querySelector<HTMLElement>('[data-testid="changes-section-unstaged"]')!;
    expect(stagedCard.style.backgroundColor).toBe("#121318");
    expect(stagedCard.style.borderRadius).toBe("20px");
    expect(unstagedCard.style.backgroundColor).toBe("#121318");
    expect(container.textContent).toContain("+42");
    expect(container.textContent).toContain("-7");
    expect(container.textContent).toContain("M");
    expect(container.textContent).toContain("A");

    // Bottom CTA shows primary "Commit 1 file" when 1 file is staged.
    const cta = container.querySelector<HTMLButtonElement>('[data-testid="liquid-cta"]')!;
    expect(cta.getAttribute("aria-label")).toBe("Commit 1 file");
    expect(cta.getAttribute("data-tint")).toBe("#F4F5F7");

    // Zero nested <Pressable> (<button> inside <button>) across section headers and file rows.
    expect(container.querySelectorAll("button button")).toHaveLength(0);

    // Circular stage toggle triggers Medium haptic and git.run({ action: "stage", paths }) without opening diff.
    const stageCheckbox = container.querySelector<HTMLButtonElement>('[aria-label="Stage index.tsx"]')!;
    await act(async () => {
      stageCheckbox.click();
      await Promise.resolve();
    });
    expect(mocks.impactAsync).toHaveBeenCalledWith("Medium");
    expect(mocks.gitRun).toHaveBeenCalledWith({
      action: "stage",
      paths: ["src/app/index.tsx"],
    });
    expect(mocks.routerPush).not.toHaveBeenCalled();

    // Tapping sibling open-diff pressable opens /diff without triggering stage.
    const openDiffBtn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open diff for src/ui/badge.tsx"]',
    )!;
    expect(openDiffBtn).not.toBeNull();
    act(() => openDiffBtn.click());
    expect(mocks.routerPush).toHaveBeenCalledWith({
      pathname: "/diff",
      params: { id: expect.any(String) },
    });

    // Collapsing section hides its rows.
    const stagedHeader = container.querySelector<HTMLButtonElement>('[aria-label="Staged Changes, 2"]')!;
    act(() => stagedHeader.click());
    expect(container.querySelector('[aria-label="Unstage badge.tsx"]')).toBeNull();

    // Restrained single-line empty state when working tree is clean.
    act(() =>
      root.render(
        <ChangesView projectId="repo-1" active files={[]} onChanged={onChanged} />,
      ),
    );
    expect(container.querySelector('[data-testid="changes-empty-state"]')?.textContent).toBe(
      "Working tree clean",
    );

    // Verify contextual bottom CTA progression helper.
    expect(barAction(2, 0, null)?.label).toBe("Stage All");
    expect(barAction(2, 2, null)?.label).toBe("Commit 2 files");
    expect(
      barAction(0, 0, {
        branch: "feat/obsidian",
        defaultBranch: "main",
        files: 0,
        remote: true,
        upstream: false,
        ahead: 0,
        behind: 0,
        aheadOfDefault: 1,
        pr: null,
        canGenerate: true,
      })?.label,
    ).toBe("Publish Branch");
    expect(
      barAction(0, 0, {
        branch: "feat/obsidian",
        defaultBranch: "main",
        files: 0,
        remote: true,
        upstream: true,
        ahead: 0,
        behind: 0,
        aheadOfDefault: 2,
        pr: null,
        canGenerate: true,
      })?.label,
    ).toBe("Create PR");
  });

  it("fires Success haptic on CommitSheet commit completion", async () => {
    const run = vi.fn(async () => ({}));
    const onChanged = vi.fn();
    act(() =>
      root.render(
        <CommitSheet
          isPresented
          onDismiss={vi.fn()}
          status={{
            branch: "feat/obsidian",
            defaultBranch: "main",
            files: 2,
            remote: true,
            upstream: true,
            ahead: 0,
            behind: 0,
            aheadOfDefault: 0,
            pr: null,
            canGenerate: true,
          }}
          error={null}
          staged={2}
          changed={2}
          additions={60}
          deletions={7}
          run={run}
          onChanged={onChanged}
        />,
      ),
    );

    const input = container.querySelector<HTMLInputElement>('[data-testid="commit-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "feat(mobile): obsidian polish");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const commitBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "Commit",
    )!;
    await act(async () => {
      commitBtn.click();
      await Promise.resolve();
    });
    expect(run).toHaveBeenCalledWith({
      action: "commit",
      message: "feat(mobile): obsidian polish",
    });
    expect(mocks.notificationAsync).toHaveBeenCalledWith("Success");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("renders DiffScreen over nativePlane with 15% row wash, 25% gutter wash, and Dark+ syntax runs", () => {
    act(() => root.render(<DiffScreen file={sampleFiles[0]} />));
    const rootEl = container.querySelector<HTMLElement>('[data-testid="diff-screen-root"]')!;
    expect(rootEl.style.backgroundColor).toBe("#141414"); // #141414 nativePlane
    expect(mocks.lastHeaderBlurColor).toBe("#141414");
    expect(mocks.lastCodeViewProps?.palette).toEqual(["#569CD6", "#CE9178"]);
    const rows = mocks.lastCodeViewProps?.rows as Array<{
      tone?: { row: string; gutter: string; fg: string } | null;
      runs?: [string, number][];
    }>;
    // Del row (index 2) & Add row (index 3) carry 15% row wash, 25% gutter wash, and syntax runs.
    expect(rows[2].tone).toEqual({
      row: "rgba(244, 63, 94, 0.15)",
      gutter: "rgba(244, 63, 94, 0.25)",
      fg: "#FF6467",
    });
    expect(rows[2].runs).toEqual([["const", 0]]);
    expect(rows[3].tone).toEqual({
      row: "rgba(16, 185, 129, 0.15)",
      gutter: "rgba(16, 185, 129, 0.25)",
      fg: "#00D492",
    });
  });

  it("gates ChangesView bottom blurs on active while preserving the action bar", () => {
    const onChanged = vi.fn();

    // With changed files (action bar shown): GradualBlur mounts only when active.
    act(() =>
      root.render(
        <ChangesView projectId="repo-1" active={false} files={sampleFiles} onChanged={onChanged} />,
      ),
    );
    expect(container.querySelector('[data-testid="gradual-blur"]')).toBeNull();
    expect(container.querySelector('[data-testid="liquid-cta"]')).not.toBeNull();

    act(() =>
      root.render(
        <ChangesView projectId="repo-1" active files={sampleFiles} onChanged={onChanged} />,
      ),
    );
    expect(container.querySelector('[data-testid="gradual-blur"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="liquid-cta"]')).not.toBeNull();

    // With no action bar: PageBottomBlur mounts only when active.
    act(() =>
      root.render(
        <ChangesView projectId="repo-1" active={false} files={[]} onChanged={onChanged} />,
      ),
    );
    expect(container.querySelector('[data-testid="page-bottom-blur"]')).toBeNull();

    act(() =>
      root.render(
        <ChangesView projectId="repo-1" active files={[]} onChanged={onChanged} />,
      ),
    );
    expect(container.querySelector('[data-testid="page-bottom-blur"]')).not.toBeNull();
  });
});
