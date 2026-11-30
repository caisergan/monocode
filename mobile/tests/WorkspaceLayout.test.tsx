import { act, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { WorkspaceDrawer } from "@/features/workspace/WorkspaceDrawer";
import { WorkspaceLayout } from "@/features/workspace/WorkspaceLayout";
import { ProjectPages, useProjectPages } from "@/features/workspace/ProjectPages";
import type { Project, SessionSummary } from "@/features/workspace/types";
import { useContentWidth } from "@/ui/ContentPane";

const defaultProjects: Project[] = [
  {
    id: "encoded-project",
    path: "/work/project",
    name: "Project",
    machine: "local",
    branch: "main",
    color: "#4c9ef5",
    additions: 0,
    deletions: 0,
  },
];
const defaultSessions: SessionSummary[] = [
  {
    id: "session-1",
    projectId: "encoded-project",
    title: "First session",
    harness: "claude",
    model: "claude:opus",
    branch: "main",
    updatedAt: 1,
  },
  {
    id: "session-2",
    projectId: "encoded-project",
    title: "Latest session",
    harness: "claude",
    model: "claude:opus",
    branch: "main",
    updatedAt: 2,
  },
  {
    id: "hidden",
    projectId: "unselected-project",
    title: "Hidden session",
    harness: "claude",
    model: "claude:opus",
    branch: "main",
    updatedAt: 3,
  },
];

const app = vi.hoisted(() => ({
  layouts: new Map<string, (event: unknown) => void>(),
  insets: { top: 20, bottom: 16, left: 0, right: 0 },
  navigate: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
  params: { projectId: "/work/project", sessionId: "session-1" },
  pathname: "/project/encoded-project",
  projects: [] as Project[],
  sessions: [] as SessionSummary[],
}));
app.projects = defaultProjects;
app.sessions = defaultSessions;

vi.mock("react-native", () => {
  const View = ({ children, testID, onLayout, style }: {
    children?: ReactNode; testID?: string; onLayout?: (event: unknown) => void; style?: object;
  }) => {
    if (testID && onLayout) app.layouts.set(testID, onLayout);
    return <div data-testid={testID} style={Array.isArray(style) ? Object.assign({}, ...style) : style}>{children}</div>;
  };
  return {
    Platform: { OS: "android" },
    useWindowDimensions: () => ({ width: 1000, height: 800 }),
    View,
    ScrollView: View,
    Text: View,
    Image: () => null,
    TextInput: ({ value, onChangeText, placeholder }: {
      value?: string; onChangeText?: (v: string) => void; placeholder?: string;
    }) => (
      <input
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChangeText?.(event.target.value)}
      />
    ),
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityState }: {
      children: ReactNode; onPress: () => void; accessibilityLabel: string; accessibilityState?: { selected: boolean };
    }) => <button onClick={onPress} aria-label={accessibilityLabel} aria-current={accessibilityState?.selected}>{children}</button>,
    StyleSheet: {
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
      absoluteFill: {},
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  useSafeAreaInsets: () => app.insets,
}));
vi.mock("expo-router", () => ({
  router: { navigate: app.navigate, replace: app.replace, push: app.push, setParams: vi.fn() },
  useGlobalSearchParams: () => app.params,
  usePathname: () => app.pathname,
}));
vi.mock("@expo/ui/swift-ui", () => ({
  Host: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  HStack: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Menu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Picker: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Label: ({ title }: { title: string }) => <span>{title}</span>,
  Spacer: () => null,
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: () => ({}),
  contentShape: () => ({}),
  frame: () => ({}),
  pickerStyle: () => ({}),
  shapes: { circle: () => ({}) },
  tag: () => ({}),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#fff",
    muted: "#888",
    faint: "#555",
    accent: "#4c9ef5",
    caution: "#fbbf24",
    drawer: "#131313",
    fill: "#222",
    selection: "#333",
    stroke: "#444",
  };
  return {
    radii: { card: 22, row: 12, pill: 999 },
    useColors: () => colors,
    useScheme: () => "dark",
    themedStyles: (factory: (c: typeof colors) => object) => () => factory(colors),
  };
});
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));
vi.mock("@/ui/brand", () => ({ MONOCODE_MARK: 0 }));
vi.mock("@/ui/ChoiceMenu", () => ({
  ChoiceMenu: ({
    label,
    sections,
    children,
  }: {
    label: string;
    sections: { label: string; onPress: () => void }[][];
    children?: ReactNode;
  }) => (
    <div data-choice-menu={label}>
      {children}
      {sections.flat().map((item) => (
        <button key={item.label} onClick={item.onPress}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("@/ui/CircleButton", () => ({
  CircleButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button aria-label={label} onClick={onPress} />
  ),
}));
vi.mock("@/ui/DitherLoading", () => ({ useWarmDitherLoading: () => {} }));
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/ui/SceneFade", () => ({ isModalRoute: () => false }));
vi.mock("@/ui/AnimationsPaused", () => ({
  AnimationsPaused: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@/ui/Shimmer", () => ({
  Shimmer: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: null }),
  useMonoTools: () => false,
}));
vi.mock("@/features/mascots/PixelMascot", () => ({ PixelMascot: () => null }));
vi.mock("@/features/mascots/ProjectMascot", () => ({ ProjectMascot: () => null }));
vi.mock("@/features/sessions/markdownParser", () => ({
  plainText: (text: string) => text,
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  HEADER_GAP: 8,
  HEADER_HEIGHT: 44,
  useKeyboardLift: () => ({}),
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/features/workspace/monoSeen", () => ({
  useUnreadMonos: () => new Set<string>(),
}));
vi.mock("@/features/workspace/newMono", () => ({
  onMonoCreated: () => () => {},
}));
vi.mock("@/features/workspace/projectPick", () => ({
  pickProject: () => false,
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    projects: app.projects,
    monos: [],
    sessions: app.sessions,
  }),
}));
vi.mock("@/ui/ScenePager", () => ({
  useScenePager: () => ({ get: () => 1 }),
  useDrawerActions: () => ({ close: vi.fn(), closeThen: (fn: () => void) => fn() }),
  useDrawerOpen: () => true,
}));
vi.mock("@/ui/SegmentedSwitch", () => ({ SegmentedSwitch: () => null }));
vi.mock("react-native-reanimated", async () => ({
  default: { View: (await import("react-native")).View },
  useAnimatedStyle: (factory: () => object) => factory(),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const container = document.createElement("div");
let root = createRoot(container);
afterEach(() => {
  act(() => root.unmount());
  root = createRoot(container);
  app.layouts.clear();
  app.navigate.mockClear();
  app.replace.mockClear();
  app.push.mockClear();
  app.insets.left = app.insets.right = 0;
  app.projects = defaultProjects;
  app.sessions = defaultSessions;
});
function resize(rootWidth: number, paneWidth: number) {
  act(() => app.layouts.get("workspace-layout")!({ nativeEvent: { layout: { width: rootWidth } } }));
  act(() => app.layouts.get("content-pane")!({ nativeEvent: { layout: { width: paneWidth } } }));
}

it("preserves React child identity and draft state across compact/expanded transitions", () => {
  const mounted = vi.fn();
  const disposed = vi.fn();
  function Conversation() {
    const [draft, setDraft] = useState("");
    const width = useContentWidth();
    useEffect(() => { mounted(); return disposed; }, []);
    return <>
      <button onClick={() => setDraft("Keep my draft")}>Draft</button>
      <input readOnly value={draft} />
      <div data-transcript data-width={width}>Conversation</div>
    </>;
  }
  act(() => root.render(<WorkspaceLayout><Conversation /></WorkspaceLayout>));
  resize(400, 400);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  act(() => container.querySelector("button")!.click());
  const transcript = container.querySelector<HTMLElement>("[data-transcript]")!;
  for (const [width, pane] of [[1000, 740], [400, 400], [1000, 740]]) {
    resize(width, pane);
    expect(container.querySelector("[data-transcript]")).toBe(transcript);
    expect(transcript.dataset.width).toBe(String(pane));
    expect(container.querySelector("input")!.value).toBe("Keep my draft");
  }
  expect(mounted).toHaveBeenCalledTimes(1);
  expect(disposed).not.toHaveBeenCalled();
});

it("requires room for both panes after horizontal safe areas", () => {
  app.insets.left = 30;
  app.insets.right = 40;
  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(809, 809);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  resize(810, 520);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
});

it("opens canonical project/session routes and shows selected, newest sessions first", () => {
  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(1000, 740);
  const project = container.querySelector<HTMLButtonElement>('[aria-label="Open project Project"]')!;
  expect(project.getAttribute("aria-current")).toBe("true");
  act(() => project.click());
  expect(app.navigate).toHaveBeenLastCalledWith({ pathname: "/project/[projectId]", params: { projectId: "encoded-project" } });
  const sessions = container.querySelectorAll<HTMLButtonElement>('[aria-label^="Open session"]');
  expect(sessions).toHaveLength(2);
  expect(sessions[0].textContent).toContain("Latest session");
  act(() => sessions[0].click());
  expect(app.navigate).toHaveBeenLastCalledWith({ pathname: "/project/[projectId]/session/[sessionId]", params: { projectId: "encoded-project", sessionId: "session-2" } });
  app.navigate.mockClear();
  act(() => sessions[1].click());
  expect(app.navigate).not.toHaveBeenCalled();
});

it("sizes and offsets project pages by the measured content pane", () => {
  function Pages() {
    const pages = useProjectPages("project");
    return <ProjectPages pages={pages} chat={<span>Chat</span>} sessions={<span>Sessions</span>} />;
  }
  act(() => root.render(<WorkspaceLayout><Pages /></WorkspaceLayout>));
  resize(1000, 740);
  const pane = container.querySelector('[data-testid="content-pane"]')!;
  const pages = pane.firstElementChild as HTMLElement;
  expect(pages.style.width).toBe("1480px");
  expect((pages.firstElementChild as HTMLElement).style.width).toBe("740px");
  resize(400, 400);
  expect(pages.style.width).toBe("800px");
  expect((pages.firstElementChild as HTMLElement).style.width).toBe("400px");
});

it("uses window width before measurement, then the local pane width", () => {
  function Width() { return <span data-width={useContentWidth()} />; }
  act(() => root.render(<WorkspaceLayout><Width /></WorkspaceLayout>));
  expect(container.querySelector("[data-width]")!.getAttribute("data-width")).toBe("1000");
  resize(1000, 740);
  expect(container.querySelector("[data-width]")!.getAttribute("data-width")).toBe("740");
});

it("hides the workspace sidebar for Mono-only mode without replacing the conversation", () => {
  act(() => root.render(<WorkspaceLayout><input defaultValue="Keep my draft" /></WorkspaceLayout>));
  resize(1000, 740);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
  const composer = container.querySelector("input");
  act(() => root.render(<WorkspaceLayout sidebar={false}><input defaultValue="Keep my draft" /></WorkspaceLayout>));
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  expect(container.querySelector("input")).toBe(composer);
  expect(composer!.value).toBe("Keep my draft");
});

it("shows caution dots on projects needing attention and uses share icon with N working in WorkspaceSidebar", () => {
  app.projects = [
    ...defaultProjects,
    {
      id: "project-calm",
      path: "/work/calm",
      name: "Calm Project",
      machine: "local",
      branch: "main",
      color: "#6ee7b7",
      additions: 0,
      deletions: 0,
    },
  ];
  app.sessions = [
    {
      id: "lead-working",
      projectId: "project-calm",
      title: "Parallel workers",
      harness: "claude",
      model: "claude:opus",
      branch: "main",
      updatedAt: 20,
      busy: false,
      orchestration: {
        enabled: true,
        live: true,
        agents: [
          { sessionId: "a1", name: "api", title: "API", harness: "claude", status: "running" },
          { sessionId: "a2", name: "ui", title: "UI", harness: "claude", status: "running" },
        ],
        runningCount: 2,
        blockedCount: 0,
        failedCount: 0,
      },
    },
    {
      id: "lead-blocked",
      projectId: "encoded-project",
      title: "Blocked worker lead",
      harness: "claude",
      model: "claude:opus",
      branch: "main",
      updatedAt: 10,
      busy: true,
      orchestration: {
        enabled: true,
        live: true,
        agents: [
          { sessionId: "b1", name: "db", title: "DB", harness: "claude", status: "blocked", waiting: "approval" },
        ],
        runningCount: 0,
        blockedCount: 1,
        failedCount: 0,
      },
    },
  ];

  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(1000, 740);

  // Blocked project shows caution dot & updated accessibility label; calm project does not.
  expect(container.querySelector('[data-testid="sidebar-project-caution-encoded-project"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Open project Project, needs attention"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="sidebar-project-caution-project-calm"]')).toBeNull();
  expect(container.querySelector('[aria-label="Open project Calm Project"]')).not.toBeNull();

  // Orchestrated recent sessions use share icon (never layers) and show "2 working" / "1 needs you".
  const sidebar = container.querySelector('[data-testid="workspace-sidebar"]')!;
  expect(sidebar.querySelector('[data-icon="share"]')).not.toBeNull();
  expect(sidebar.querySelector('[data-icon="layers"]')).toBeNull();
  expect(sidebar.textContent).toContain("Calm Project · 2 working");
  expect(sidebar.textContent).toContain("Project · 1 needs you");
});

it("shows caution dots on projects in WorkspaceDrawer and keeps them visible under Working now", () => {
  app.projects = [
    {
      id: "project-blocked",
      path: "/work/blocked",
      name: "Blocked Project",
      machine: "local",
      branch: "main",
      color: "#4c9ef5",
      additions: 0,
      deletions: 0,
      busy: false,
    },
    {
      id: "project-idle",
      path: "/work/idle",
      name: "Idle Project",
      machine: "local",
      branch: "main",
      color: "#6ee7b7",
      additions: 0,
      deletions: 0,
      busy: false,
    },
  ];
  app.sessions = [
    {
      id: "lead-blocked",
      projectId: "project-blocked",
      title: "Needs input",
      harness: "claude",
      model: "claude:opus",
      branch: "main",
      updatedAt: 50,
      orchestration: {
        enabled: true,
        live: true,
        agents: [
          { sessionId: "c1", name: "tests", title: "Tests", harness: "claude", status: "blocked", waiting: "question" },
        ],
        runningCount: 0,
        blockedCount: 1,
        failedCount: 0,
      },
    },
  ];

  act(() => root.render(<WorkspaceDrawer />));

  expect(container.querySelector('[data-testid="project-caution-project-blocked"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Blocked Project, needs attention"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="project-caution-project-idle"]')).toBeNull();
  expect(container.querySelector('[aria-label="Idle Project"]')).not.toBeNull();

  // Switch drawer filter to "Working now": blocked project stays visible even though project.busy is false.
  const workingFilter = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Working now",
  )!;
  act(() => workingFilter.click());
  expect(container.querySelector('[aria-label="Blocked Project, needs attention"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Idle Project"]')).toBeNull();
});
