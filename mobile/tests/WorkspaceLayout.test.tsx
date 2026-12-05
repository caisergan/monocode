import { act, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { WorkspaceDrawer } from "@/features/workspace/WorkspaceDrawer";
import { useSidebarExpanded, WorkspaceLayout } from "@/features/workspace/WorkspaceLayout";
import { ProjectPages, useProjectPages } from "@/features/workspace/ProjectPages";
import type { Mono, Project, SessionSummary } from "@/features/workspace/types";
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
  os: "android" as "android" | "ios",
  layouts: new Map<string, (event: unknown) => void>(),
  insets: { top: 20, bottom: 16, left: 0, right: 0 },
  navigate: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
  close: vi.fn(),
  alert: vi.fn(),
  frameCalls: [] as Record<string, unknown>[],
  switchTo: vi.fn(async () => {}),
  params: { projectId: "/work/project", sessionId: "session-1" } as {
    projectId?: string;
    sessionId?: string;
    monoId?: string;
  },
  pathname: "/project/encoded-project",
  drawerOpen: true,
  usePathnameCalls: 0,
  useGlobalSearchParamsCalls: 0,
  useWorkspaceCalls: 0,
  chats: null as Project | null,
  projects: [] as Project[],
  monos: [] as Mono[],
  sessions: [] as SessionSummary[],
  pairing: null as {
    desktop: {
      name: string;
      fingerprint: string;
      addresses: [];
      deviceId: string;
      machine?: { url: string; environmentId: string };
    };
  } | null,
  connections: [] as {
    name: string;
    fingerprint: string;
    addresses: [];
    deviceId: string;
    machine?: { url: string; environmentId: string };
  }[],
  connected: true,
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
    Platform: { get OS() { return app.os; } },
    Alert: { alert: app.alert },
    useWindowDimensions: () => ({ width: 1000, height: 800 }),
    View,
    ScrollView: View,
    Text: View,
    Image: () => null,
    TextInput: ({ value, onChangeText, placeholder, testID }: {
      value?: string; onChangeText?: (v: string) => void; placeholder?: string; testID?: string;
    }) => (
      <input
        data-testid={testID}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChangeText?.(event.target.value)}
      />
    ),
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityState, testID }: {
      children: ReactNode; onPress: () => void; accessibilityLabel: string; accessibilityState?: { selected: boolean }; testID?: string;
    }) => (
      <button
        data-testid={testID}
        onClick={onPress}
        aria-label={accessibilityLabel}
        aria-current={accessibilityState?.selected}
      >
        {children}
      </button>
    ),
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
  useGlobalSearchParams: () => {
    app.useGlobalSearchParamsCalls += 1;
    return app.params;
  },
  usePathname: () => {
    app.usePathnameCalls += 1;
    return app.pathname;
  },
}));
vi.mock("@expo/ui/swift-ui", () => ({
  Host: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  HStack: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Menu: ({ children }: { children?: ReactNode }) => <div data-ios-menu>{children}</div>,
  Picker: ({
    children,
    onSelectionChange,
  }: {
    children?: ReactNode;
    onSelectionChange?: (next: string) => void;
  }) => (
    <div data-ios-picker>
      {children}
      {Array.isArray(children)
        ? children.map((child: { props?: { title?: string; modifiers?: { tag?: string }[] } }, index) => {
            const tagValue = child?.props?.modifiers?.find((m) => m?.tag)?.tag;
            return tagValue ? (
              <button
                key={index}
                data-ios-pick={tagValue}
                onClick={() => onSelectionChange?.(tagValue)}
              >
                {child.props?.title}
              </button>
            ) : null;
          })
        : null}
    </div>
  ),
  Label: ({ title, systemImage }: { title: string; systemImage?: string }) => (
    <span data-sf-symbol={systemImage}>{title}</span>
  ),
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button data-ios-button onClick={onPress}>{label}</button>
  ),
  Spacer: () => null,
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: () => ({}),
  contentShape: () => ({}),
  frame: (params: Record<string, unknown>) => {
    app.frameCalls.push(params);
    return { frame: params };
  },
  pickerStyle: () => ({}),
  shapes: { circle: () => ({}), capsule: () => ({}) },
  tag: (value: string) => ({ tag: value }),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#EBEBEB",
    muted: "#A1A6B2",
    faint: "#737782",
    accent: "#F4F5F7",
    additions: "#00D492",
    caution: "#F5A524",
    drawer: "#0C0D10",
    fill: "rgba(235, 235, 235, 0.06)",
    selection: "rgba(235, 235, 235, 0.10)",
    stroke: "rgba(235, 235, 235, 0.08)",
    hairline: "rgba(235, 235, 235, 0.06)",
    orchFg: "rgba(246, 207, 255, 0.92)",
    orchFill: "rgba(246, 207, 255, 0.11)",
    orchBorder: "rgba(246, 207, 255, 0.28)",
    inkFill06: "rgba(235, 235, 235, 0.06)",
    inkFill10: "rgba(235, 235, 235, 0.10)",
  };
  return {
    radii: { card: 20, row: 12, pill: 999 },
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    contentAlpha: (_scheme: string, alpha: number) => `rgba(235, 235, 235, ${alpha})`,
    useColors: () => colors,
    useScheme: () => "dark",
    withAlpha: (hex: string, alpha: number) => `rgba(${hex},${alpha})`,
    themedStyles: (factory: (c: typeof colors) => object) => () => factory(colors),
  };
});
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <span data-icon={name} data-color={color} />
  ),
}));
vi.mock("@/ui/brand", () => ({ MONOCODE_MARK: 0 }));
vi.mock("@/ui/ChoiceMenu", () => ({
  ChoiceMenu: ({
    label,
    sections,
    children,
  }: {
    label: string;
    sections: { label: string; icon?: string; selected?: boolean; onPress: () => void }[][];
    children?: ReactNode;
  }) => (
    <div data-choice-menu={label}>
      {children}
      {sections.flat().map((item) => (
        <button
          key={item.label}
          data-choice-icon={item.icon ?? ""}
          aria-selected={item.selected}
          onClick={item.onPress}
        >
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
vi.mock("@/ui/GradualBlur", () => ({
  GradualBlur: ({ edge }: { edge: "top" | "bottom" }) => (
    <div data-gradual-blur={edge} />
  ),
}));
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
  useConnection: () => ({
    pairing: app.pairing,
    connections: app.connections,
    connected: app.connected,
    switchTo: app.switchTo,
  }),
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
  useWorkspace: () => {
    app.useWorkspaceCalls += 1;
    return {
      chats: app.chats,
      projects: app.projects,
      monos: app.monos,
      sessions: app.sessions,
    };
  },
}));
vi.mock("@/ui/ScenePager", () => ({
  useScenePager: () => ({ get: () => 1 }),
  useDrawerActions: () => ({ close: app.close, closeThen: (fn: () => void) => fn() }),
  useDrawerOpen: () => app.drawerOpen,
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
  app.os = "android";
  app.layouts.clear();
  app.navigate.mockClear();
  app.replace.mockClear();
  app.push.mockClear();
  app.close.mockClear();
  app.alert.mockClear();
  app.frameCalls = [];
  app.switchTo.mockReset().mockResolvedValue(undefined);
  app.insets.left = app.insets.right = 0;
  app.params = { projectId: "/work/project", sessionId: "session-1" };
  app.pathname = "/project/encoded-project";
  app.drawerOpen = true;
  app.usePathnameCalls = 0;
  app.useGlobalSearchParamsCalls = 0;
  app.useWorkspaceCalls = 0;
  app.chats = null;
  app.projects = defaultProjects;
  app.monos = [];
  app.sessions = defaultSessions;
  app.pairing = null;
  app.connections = [];
  app.connected = true;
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
      <input data-draft readOnly value={draft} />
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
    expect(container.querySelector<HTMLInputElement>("[data-draft]")!.value).toBe("Keep my draft");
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
  act(() => root.render(<WorkspaceLayout><input data-draft defaultValue="Keep my draft" /></WorkspaceLayout>));
  resize(1000, 740);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
  const composer = container.querySelector<HTMLInputElement>("[data-draft]");
  act(() => root.render(<WorkspaceLayout sidebar={false}><input data-draft defaultValue="Keep my draft" /></WorkspaceLayout>));
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  expect(container.querySelector("[data-draft]")).toBe(composer);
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

const chatsProject: Project = {
  id: "~",
  path: "~",
  homePath: "/Users/ege",
  name: "Chats",
  machine: "Studio Mac",
  branch: "",
  color: "#4c9ef5",
  isChats: true,
  additions: 0,
  deletions: 0,
};

it("pins Chats at the top of WorkspaceDrawer, reflects live state, filters cleanly, and hides on older backends", () => {
  // Older backend without Chats: row is completely absent.
  app.chats = null;
  act(() => root.render(<WorkspaceDrawer />));
  expect(container.querySelector('[data-testid="drawer-chats-row"]')).toBeNull();

  // Backend advertising Chats: pinned at top above Projects with ~ · hostName.
  app.chats = chatsProject;
  app.pairing = {
    desktop: {
      name: "MacBook Pro",
      fingerprint: "fp-mac",
      addresses: [],
      deviceId: "phone",
    },
  };
  app.sessions = [
    {
      id: "chat-1",
      projectId: "~",
      title: "Quick bash check",
      harness: "claude",
      model: "claude:sonnet",
      branch: "",
      updatedAt: Date.now(),
    },
  ];
  act(() => root.render(<WorkspaceDrawer />));
  const chatsRow = container.querySelector<HTMLButtonElement>('[data-testid="drawer-chats-row"]')!;
  expect(chatsRow).not.toBeNull();
  expect(chatsRow.textContent).toContain("Chats");
  expect(chatsRow.textContent).toContain("~ · MacBook Pro");
  expect(chatsRow.querySelector('[data-icon="chat"]')).not.toBeNull();

  // Tapping opens "~".
  act(() => chatsRow.click());
  expect(app.replace).toHaveBeenLastCalledWith({
    pathname: "/project/[projectId]",
    params: { projectId: "~" },
  });

  // Active highlight when viewing /project/~.
  app.pathname = "/project/~";
  app.params = { projectId: "~" };
  act(() => root.render(<WorkspaceDrawer />));
  expect(
    container.querySelector('[data-testid="drawer-chats-row"]')?.getAttribute("aria-current"),
  ).toBe("true");

  // Working Chats sessions show "2 working" and stay visible under "Working now".
  app.sessions = [
    {
      id: "chat-w1",
      projectId: "~",
      title: "One",
      harness: "claude",
      model: "claude:sonnet",
      branch: "",
      updatedAt: 100,
      busy: true,
    },
    {
      id: "chat-w2",
      projectId: "~",
      title: "Two",
      harness: "codex",
      model: "codex:gpt",
      branch: "",
      updatedAt: 200,
      busy: true,
    },
  ];
  act(() => root.render(<WorkspaceDrawer />));
  expect(container.querySelector('[data-testid="drawer-chats-row"]')?.textContent).toContain("2 working");
  const workingBtn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Working now",
  )!;
  act(() => workingBtn.click());
  expect(container.querySelector('[data-testid="drawer-chats-row"]')).not.toBeNull();

  // Needs you takes precedence with caution dot.
  app.sessions = [
    {
      id: "chat-q",
      projectId: "~",
      title: "Ask",
      harness: "claude",
      model: "claude:sonnet",
      branch: "",
      updatedAt: 300,
      waiting: "question",
    },
  ];
  act(() => root.render(<WorkspaceDrawer />));
  expect(container.querySelector('[data-testid="drawer-chats-row"]')?.textContent).toContain("Needs you");
  expect(container.querySelector('[data-testid="project-caution-~"]')).not.toBeNull();

  // Switching Show to "Projects" hides the pinned Chats row.
  const projectsOnlyBtn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Projects",
  )!;
  act(() => projectsOnlyBtn.click());
  expect(container.querySelector('[data-testid="drawer-chats-row"]')).toBeNull();
});

it("renders the Host Selector in WorkspaceDrawer header and switches hosts on Android and iOS", async () => {
  const desktopHost = {
    name: "Studio Mac",
    fingerprint: "fp-desktop",
    addresses: [] as [],
    deviceId: "d1",
  };
  const remoteHost = {
    name: "devbox-linux",
    fingerprint: "fp-remote",
    addresses: [] as [],
    deviceId: "d2",
    machine: { url: "https://devbox.ts.net", environmentId: "env-1" },
  };
  app.chats = chatsProject;
  app.pairing = { desktop: desktopHost };
  app.connections = [desktopHost, remoteHost];
  app.connected = true;

  // Android ChoiceMenu host switcher in header
  app.os = "android";
  act(() => root.render(<WorkspaceDrawer />));
  const hostMenu = container.querySelector('[data-choice-menu="Host: Studio Mac"]')!;
  expect(hostMenu).not.toBeNull();
  expect(hostMenu.textContent).toContain("Studio Mac");
  expect(hostMenu.querySelector('[data-testid="drawer-host-status-dot"]')).not.toBeNull();

  const remoteOption = [...hostMenu.querySelectorAll("button")].find(
    (b) => b.textContent === "devbox-linux",
  )!;
  expect(remoteOption.dataset.choiceIcon).toBe("globe");
  await act(async () => {
    remoteOption.click();
    await Promise.resolve();
  });
  expect(app.switchTo).toHaveBeenCalledWith("fp-remote");
  expect(app.close).toHaveBeenCalledTimes(1);
  expect(app.replace).not.toHaveBeenCalled();

  const manageOption = [...hostMenu.querySelectorAll("button")].find(
    (b) => b.textContent === "Manage connections…",
  )!;
  act(() => manageOption.click());
  expect(app.push).toHaveBeenCalledWith("/settings");

  // Failed switchTo leaves the drawer open and shows an alert.
  app.close.mockClear();
  app.alert.mockClear();
  app.switchTo.mockRejectedValueOnce(new Error("Pair with devbox-linux again."));
  await act(async () => {
    remoteOption.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(app.close).not.toHaveBeenCalled();
  expect(app.alert).toHaveBeenCalledWith(
    "Could not switch",
    "Error: Pair with devbox-linux again.",
  );

  // iOS SwiftUI Menu host switcher in header
  app.switchTo.mockReset().mockResolvedValue(undefined);
  app.replace.mockClear();
  app.frameCalls = [];
  app.os = "ios";
  act(() => root.render(<WorkspaceDrawer />));
  const iosSelector = container.querySelector('[data-testid="drawer-host-selector"]')!;
  expect(iosSelector).not.toBeNull();
  expect(iosSelector.querySelector('[data-sf-symbol="desktopcomputer"]')?.textContent).toBe("Studio Mac");
  expect(iosSelector.querySelector('[data-sf-symbol="server.rack"]')?.textContent).toBe("devbox-linux");

  // SwiftUI FrameModifier drops maxWidth when height is also present — never mix them.
  for (const params of app.frameCalls) {
    expect("maxWidth" in params && "height" in params).toBe(false);
  }
  expect(app.frameCalls).toContainEqual({
    maxWidth: Infinity,
    minHeight: 44,
    maxHeight: 44,
  });

  // Once the pill lays out, the Menu label uses its exact measured { width, height }.
  app.frameCalls = [];
  act(() =>
    app.layouts.get("drawer-host-selector")!({
      nativeEvent: { layout: { width: 156, height: 44 } },
    }),
  );
  expect(app.frameCalls).toContainEqual({ width: 156, height: 44 });

  const iosPickRemote = iosSelector.querySelector<HTMLButtonElement>('[data-ios-pick="fp-remote"]')!;
  await act(async () => {
    iosPickRemote.click();
    await Promise.resolve();
  });
  expect(app.switchTo).toHaveBeenCalledWith("fp-remote");
  expect(app.replace).not.toHaveBeenCalled();
});

it("falls back to Projects header in WorkspaceSidebar when connections have no host names", () => {
  app.chats = null;
  app.pairing = null;
  app.connections = [
    { name: "", fingerprint: "fp-unnamed", addresses: [], deviceId: "d1" },
  ];
  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(1000, 740);
  const sidebar = container.querySelector('[data-testid="workspace-sidebar"]')!;
  expect(sidebar.querySelector('[data-testid="drawer-host-selector"]')).toBeNull();
  expect(sidebar.querySelector('[data-choice-menu]')).toBeNull();
  expect(sidebar.textContent).toContain("Projects");
});

it("pins Chats at the top of WorkspaceSidebar and includes Chats in Recent sessions", () => {
  app.chats = chatsProject;
  app.pairing = {
    desktop: {
      name: "Studio Mac",
      fingerprint: "fp-desktop",
      addresses: [],
      deviceId: "d1",
    },
  };
  app.sessions = [
    ...defaultSessions,
    {
      id: "chat-recent",
      projectId: "~",
      title: "Home folder script",
      harness: "claude",
      model: "claude:opus",
      branch: "",
      updatedAt: 99,
      waiting: "approval",
    },
  ];
  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(1000, 740);

  const sidebar = container.querySelector('[data-testid="workspace-sidebar"]')!;
  const chatsRow = sidebar.querySelector<HTMLButtonElement>('[data-testid="sidebar-chats-row"]')!;
  expect(chatsRow).not.toBeNull();
  expect(chatsRow.textContent).toContain("Chats");
  expect(chatsRow.textContent).toContain("~");
  expect(sidebar.querySelector('[data-testid="sidebar-project-caution-~"]')).not.toBeNull();
  act(() => chatsRow.click());
  expect(app.navigate).toHaveBeenLastCalledWith({
    pathname: "/project/[projectId]",
    params: { projectId: "~" },
  });
  expect(sidebar.textContent).toContain("Home folder script");
  expect(sidebar.textContent).toContain("Chats · Needs approval");
});

it("unifies WorkspaceSidebar section order (Chats -> Monos -> Projects -> Recent) and filters live via search", () => {
  app.chats = chatsProject;
  app.monos = [
    {
      id: "mono-1",
      name: "Luna",
      mascot: "cat",
      color: "#F5A524",
      projectIds: [],
      unread: 0,
      status: "working",
      lastMessage: "Checking logs",
      lastActiveAt: 500,
    },
  ];
  app.projects = [
    ...defaultProjects,
    {
      id: "proj-api",
      path: "/work/api",
      name: "Gateway API",
      machine: "local",
      branch: "main",
      color: "#00D492",
      additions: 0,
      deletions: 0,
    },
  ];
  app.sessions = [
    ...defaultSessions,
    {
      id: "sess-orch",
      projectId: "proj-api",
      title: "Refactor auth middleware",
      harness: "claude",
      model: "claude:opus",
      branch: "feat/auth",
      updatedAt: 999,
      orchestration: {
        enabled: true,
        live: true,
        agents: [{ sessionId: "a1", name: "sec", title: "Sec", harness: "claude", status: "running" }],
        runningCount: 1,
        blockedCount: 0,
        failedCount: 0,
      },
    },
  ];

  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(1000, 740);

  const sidebar = container.querySelector('[data-testid="workspace-sidebar"]')!;
  // Unified order: Chats -> Monos -> Projects -> Recent sessions (zero Telemetry/Usage section).
  const chatsEl = sidebar.querySelector('[data-testid="sidebar-chats-row"]')!;
  const monoEl = sidebar.querySelector('[data-testid="sidebar-mono-mono-1"]')!;
  const projEl = sidebar.querySelector('[data-testid="sidebar-project-encoded-project"]')!;
  const recentEl = sidebar.querySelector('[aria-label="Open session Refactor auth middleware"]')!;
  expect(chatsEl.compareDocumentPosition(monoEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(monoEl.compareDocumentPosition(projEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(projEl.compareDocumentPosition(recentEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(sidebar.textContent).not.toContain("Telemetry");
  expect(sidebar.textContent).not.toContain("Usage");

  // Orchestrated session share icon uses colors.orchFg.
  const shareIcon = sidebar.querySelector('[data-icon="share"]');
  expect(shareIcon?.getAttribute("data-color")).toBe("rgba(246, 207, 255, 0.92)");

  // Inline search filters across Chats, Monos, Projects, and Recent sessions.
  const search = sidebar.querySelector<HTMLInputElement>('[data-testid="sidebar-search-input"]')!;
  const setSearch = (val: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(search, val);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  setSearch("luna");
  expect(sidebar.querySelector('[data-testid="sidebar-mono-mono-1"]')).not.toBeNull();
  expect(sidebar.querySelector('[data-testid="sidebar-project-encoded-project"]')).toBeNull();
  expect(sidebar.querySelector('[data-testid="sidebar-chats-row"]')).toBeNull();

  setSearch("gateway");
  expect(sidebar.querySelector('[data-testid="sidebar-project-proj-api"]')).not.toBeNull();
  expect(sidebar.querySelector('[aria-label="Open session Refactor auth middleware"]')).not.toBeNull();
  expect(sidebar.querySelector('[data-testid="sidebar-mono-mono-1"]')).toBeNull();

  setSearch("nonexistent-xyz");
  expect(sidebar.textContent).toContain("Nothing matches.");

  const clear = sidebar.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!;
  act(() => clear.click());
  expect(sidebar.querySelector('[data-testid="sidebar-chats-row"]')).not.toBeNull();
  expect(sidebar.querySelector('[data-testid="sidebar-mono-mono-1"]')).not.toBeNull();
});

it("exposes useSidebarExpanded() reflecting expanded state across resize and sidebar prop changes", () => {
  function Probe() {
    return <span data-expanded={String(useSidebarExpanded())} />;
  }
  act(() => root.render(<WorkspaceLayout><Probe /></WorkspaceLayout>));
  resize(400, 400);
  expect(container.querySelector("[data-expanded]")?.getAttribute("data-expanded")).toBe("false");

  resize(1000, 740);
  expect(container.querySelector("[data-expanded]")?.getAttribute("data-expanded")).toBe("true");

  act(() => root.render(<WorkspaceLayout sidebar={false}><Probe /></WorkspaceLayout>));
  expect(container.querySelector("[data-expanded]")?.getAttribute("data-expanded")).toBe("false");

  act(() => root.render(<WorkspaceLayout sidebar><Probe /></WorkspaceLayout>));
  expect(container.querySelector("[data-expanded]")?.getAttribute("data-expanded")).toBe("true");

  resize(600, 600);
  expect(container.querySelector("[data-expanded]")?.getAttribute("data-expanded")).toBe("false");
});

it("unifies WorkspaceDrawer section order (Host Selector -> Search -> Chats -> Monos -> Projects -> Recent Sessions) and filters/routes cleanly", () => {
  app.os = "android";
  app.chats = chatsProject;
  app.pairing = {
    desktop: {
      name: "Studio Mac",
      fingerprint: "fp-desktop",
      addresses: [],
      deviceId: "d1",
    },
  };
  app.monos = [
    {
      id: "mono-1",
      name: "Luna",
      mascot: "cat",
      color: "#F5A524",
      projectIds: [],
      unread: 0,
      status: "working",
      lastMessage: "Checking logs",
      lastActiveAt: 500,
    },
  ];
  app.projects = [
    ...defaultProjects,
    {
      id: "proj-api",
      path: "/work/api",
      name: "Gateway API",
      machine: "local",
      branch: "main",
      color: "#00D492",
      additions: 0,
      deletions: 0,
    },
  ];
  app.sessions = [
    ...defaultSessions,
    {
      id: "sess-orch",
      projectId: "proj-api",
      title: "Refactor auth middleware",
      harness: "claude",
      model: "claude:opus",
      branch: "feat/auth",
      updatedAt: 999,
      waiting: "approval",
    },
    {
      id: "chat-recent",
      projectId: "~",
      title: "Shell alias helper",
      harness: "codex",
      model: "codex:gpt",
      branch: "",
      updatedAt: 888,
      busy: true,
    },
  ];

  act(() => root.render(<WorkspaceDrawer />));

  const drawer = container.querySelector('[data-testid="workspace-drawer"]')!;
  const hostEl = drawer.querySelector('[data-choice-menu="Host: Studio Mac"]')!;
  const searchEl = drawer.querySelector<HTMLInputElement>('[data-testid="drawer-search-input"]')!;
  const chatsEl = drawer.querySelector('[data-testid="drawer-chats-row"]')!;
  const monoEl = drawer.querySelector('[data-testid="drawer-mono-mono-1"]')!;
  const projEl = drawer.querySelector('[data-testid="drawer-project-encoded-project"]')!;
  const recentEl = drawer.querySelector<HTMLButtonElement>('[data-testid="drawer-session-sess-orch"]')!;

  // Exact unified DOM order: Host Selector -> Inline Search -> Chats (~) -> Monos -> Projects -> Recent Sessions.
  expect(hostEl.compareDocumentPosition(searchEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(searchEl.compareDocumentPosition(chatsEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(chatsEl.compareDocumentPosition(monoEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(monoEl.compareDocumentPosition(projEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(projEl.compareDocumentPosition(recentEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // Settings remains accessible in the drawer header.
  const settingsBtn = drawer.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!;
  act(() => settingsBtn.click());
  expect(app.push).toHaveBeenLastCalledWith("/settings");

  // Recent session displays source/branch, caution dot, and navigates via sessionRoute on press.
  expect(recentEl.textContent).toContain("Refactor auth middleware");
  expect(recentEl.textContent).toContain("Gateway API · feat/auth · Needs approval");
  expect(drawer.querySelector('[data-testid="drawer-session-caution-sess-orch"]')).not.toBeNull();
  act(() => recentEl.click());
  expect(app.push).toHaveBeenLastCalledWith({
    pathname: "/project/[projectId]/session/[sessionId]",
    params: { projectId: "proj-api", sessionId: "sess-orch" },
  });

  // Inline search + clear button filters across all sections including Recent Sessions.
  const setSearch = (val: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(searchEl, val);
      searchEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  setSearch("middleware");
  expect(drawer.querySelector('[data-testid="drawer-session-sess-orch"]')).not.toBeNull();
  expect(drawer.querySelector('[data-testid="drawer-chats-row"]')).toBeNull();
  expect(drawer.querySelector('[data-testid="drawer-mono-mono-1"]')).toBeNull();

  const clearBtn = drawer.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!;
  act(() => clearBtn.click());
  expect(drawer.querySelector('[data-testid="drawer-chats-row"]')).not.toBeNull();

  // "Working now" keeps live and needs-you recent sessions while hiding idle ones.
  const workingBtn = [...drawer.querySelectorAll("button")].find(
    (b) => b.textContent === "Working now",
  )!;
  act(() => workingBtn.click());
  expect(drawer.querySelector('[data-testid="drawer-session-sess-orch"]')).not.toBeNull();
  expect(drawer.querySelector('[data-testid="drawer-session-chat-recent"]')).not.toBeNull();
  expect(drawer.querySelector('[data-testid="drawer-session-session-2"]')).toBeNull();

  // "Monos" show filter hides Chats, Projects, and Recent Sessions.
  const monosOnlyBtn = [...drawer.querySelectorAll("button")].find(
    (b) => b.textContent === "Monos",
  )!;
  act(() => monosOnlyBtn.click());
  expect(drawer.querySelector('[data-testid="drawer-mono-mono-1"]')).not.toBeNull();
  expect(drawer.querySelector('[data-testid="drawer-session-sess-orch"]')).toBeNull();
  expect(drawer.querySelector('[data-testid="drawer-chats-row"]')).toBeNull();
});

it("omits bottom GradualBlur and skips route-change drawer content re-renders while closed", () => {
  app.chats = chatsProject;
  app.drawerOpen = false;
  app.pathname = "/project/encoded-project";
  app.params = { projectId: "encoded-project", sessionId: "session-1" };

  act(() => root.render(<WorkspaceDrawer />));
  expect(container.querySelector('[data-gradual-blur="bottom"]')).toBeNull();
  expect(app.usePathnameCalls).toBe(0);
  expect(app.useGlobalSearchParamsCalls).toBe(0);
  const rendersWhenClosed = app.useWorkspaceCalls;

  // Route changes while drawer stays closed must not subscribe or re-render drawer content.
  app.pathname = "/project/~";
  app.params = { projectId: "~" };
  act(() => root.render(<WorkspaceDrawer />));
  expect(app.usePathnameCalls).toBe(0);
  expect(app.useGlobalSearchParamsCalls).toBe(0);
  expect(app.useWorkspaceCalls).toBe(rendersWhenClosed);
  expect(container.querySelector('[data-gradual-blur="bottom"]')).toBeNull();

  // Opening the drawer mounts bottom GradualBlur and syncs the latest active route immediately.
  app.drawerOpen = true;
  act(() => root.render(<WorkspaceDrawer />));
  expect(container.querySelector('[data-gradual-blur="bottom"]')).not.toBeNull();
  expect(
    container.querySelector('[data-testid="drawer-chats-row"]')?.getAttribute("aria-current"),
  ).toBe("true");
});
