import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Index from "@/app/index";
import { EmptySession } from "@/features/sessions/EmptySession";
import { SessionCard } from "@/features/sessions/SessionCard";
import { SessionsPage } from "@/features/sessions/SessionsPage";
import { projectSegments } from "@/features/workspace/projectHeader";
import type { Mono, Project, SessionSummary } from "@/features/workspace/types";

const state = vi.hoisted(() => ({
  lastPlace: null as { kind: "project" | "mono"; id: string } | null,
  projects: [] as Project[],
  monos: [] as Mono[],
  chats: null as Project | null,
  sessions: [] as SessionSummary[],
  pagesReady: true,
  searchPlaceholder: "",
  filterMenuIsChats: undefined as boolean | undefined,
  monoOnly: false,
  isMachine: false,
  asciiMonochrome: false,
  lastAsciiProps: null as { monochrome?: boolean; still?: boolean } | null,
  push: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Image: ({ source }: { source?: unknown }) => (
    <img alt="" data-brand-image={String(source)} />
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  ActivityIndicator: () => null,
  StyleSheet: {
    absoluteFill: {},
    hairlineWidth: 1,
    create: (styles: unknown) => styles,
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  useReanimatedKeyboardAnimation: () => ({ progress: { get: () => 0 } }),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    FlatList: ({
      data,
      renderItem,
      ListEmptyComponent,
    }: {
      data: SessionSummary[];
      renderItem: ({ item }: { item: SessionSummary }) => ReactNode;
      ListEmptyComponent?: ReactNode;
    }) => (
      <div data-flatlist>
        {data.length
          ? data.map((item) => <div key={item.id}>{renderItem({ item })}</div>)
          : ListEmptyComponent}
      </div>
    ),
  },
  Easing: {
    out: () => ({}),
    quad: () => ({}),
    cubic: () => ({}),
    bezier: () => () => 0,
  },
  FadeIn: { duration: () => ({ easing: () => ({}), delay: () => ({}) }) },
  FadeOut: { duration: () => ({}) },
  LinearTransition: { duration: () => ({}) },
  interpolate: () => 0,
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (v: unknown) => ({ get: () => v, set: () => {} }),
  withTiming: (v: unknown) => v,
}));
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({
  default: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-router", () => ({
  Redirect: ({ href }: { href: unknown }) => (
    <output data-redirect>{JSON.stringify(href)}</output>
  ),
  router: { push: state.push },
}));
vi.mock("@/ui/brand", () => ({ MONOCODE_MARK: "monocode-mark" }));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));
vi.mock("@/ui/OrbitalRing", () => ({
  OrbitalRing: () => <span data-orbital-ring />,
}));
vi.mock("@/ui/Shimmer", () => ({
  Shimmer: ({ children }: { children?: ReactNode }) => (
    <span data-shimmer>{children}</span>
  ),
}));
vi.mock("@/features/settings/appearance", () => ({
  useAsciiMonochrome: () => [state.asciiMonochrome, vi.fn()] as const,
}));
vi.mock("@/ui/AnimationsPaused", () => ({
  AnimationsPaused: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#fff",
    muted: "#888",
    faint: "#555",
    accent: "#4c9ef5",
    caution: "#fbbf24",
    deletions: "#f87171",
    background: "#131313",
    surfaceRaised: "#2a2a2a",
    selection: "#333",
    stroke: "#444",
    mark: "#fff",
  };
  return {
    radii: { card: 22, row: 12, pill: 999 },
    useColors: () => colors,
    withAlpha: (hex: string, alpha: number) => `rgba(${hex},${alpha})`,
    themedStyles: (factory: (c: typeof colors) => object) => () => factory(colors),
  };
});
vi.mock("@/features/background/AsciiField", () => ({
  AsciiField: (props: { monochrome?: boolean; still?: boolean }) => {
    state.lastAsciiProps = props;
    return null;
  },
}));
vi.mock("@/features/background/FadingBackground", () => ({ FadingBackground: () => null }));
vi.mock("@/features/mascots/PixelMascot", () => ({ PixelMascot: () => null }));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: ({ harness }: { harness: string }) => <span data-provider={harness} />,
}));
vi.mock("@/features/sessions/TerminalSpinner", () => ({
  TerminalSpinner: () => <span>*</span>,
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  COMPOSER_FADE: 16,
  SessionScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useSessionLayout: () => ({ top: 0, bottom: 0, pageTop: 0, dockBottom: 0, settled: true }),
}));
vi.mock("@/features/files/FileSearchBar", () => ({
  SEARCH_BAR: 44,
  FileSearchBar: ({
    value,
    onChange,
    placeholder,
    accessory,
  }: {
    value: string;
    onChange: (next: string) => void;
    placeholder: string;
    accessory?: ReactNode;
  }) => {
    state.searchPlaceholder = placeholder;
    return (
      <div>
        <input
          data-search
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
        {accessory}
      </div>
    );
  },
}));
vi.mock("@/features/sessions/SessionFilterMenu", () => ({
  NO_FILTER: { status: "all", harness: null },
  filterSessions: (items: SessionSummary[]) => items,
  SessionFilterMenu: ({ isChats }: { isChats?: boolean }) => {
    state.filterMenuIsChats = isChats;
    return null;
  },
}));
vi.mock("@/features/sessions/useArrivals", () => ({
  ARRIVE_MS: 200,
  useArrivals: (sessions: SessionSummary[]) => ({
    sessions,
    arriving: new Set(),
    moving: false,
  }),
}));
vi.mock("@/features/sessions/useSessionActions", () => ({
  REMOVE_MS: 200,
  useSessionActions: () => ({
    removing: null,
    closeOpenRow: vi.fn(),
    showActions: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    swipeOpened: vi.fn(),
  }),
}));
vi.mock("@/features/sessions/useSessionPages", () => ({
  useSessionPages: () =>
    state.pagesReady ? { sessions: [], loadingMore: false, loadMore: vi.fn() } : null,
  visibleSessions: (
    _pages: unknown,
    recent: SessionSummary[],
    needle: string,
  ) =>
    needle
      ? recent.filter((s) => s.title.toLowerCase().includes(needle))
      : recent,
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: {
      desktop: {
        fingerprint: "fp-1",
        ...(state.isMachine
          ? { machine: { url: "https://devbox.ts.net", environmentId: "env-1" } }
          : {}),
      },
    },
  }),
}));
vi.mock("@/features/connection/ConnectScreen", () => ({
  useConnectionStyles: () => ({}),
}));
vi.mock("@/features/settings/monoOnly", () => ({
  useMonoOnlyLayout: () => [state.monoOnly],
}));
vi.mock("@/features/workspace/MonoHome", () => ({
  MonoHome: () => <div data-testid="mono-home" />,
}));
vi.mock("@/features/workspace/lastPlace", () => ({
  readLastPlace: () => state.lastPlace,
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    chats: state.chats,
    projects: state.projects,
    monos: state.monos,
    sessions: state.sessions,
    agentSessions: [],
    edited: (s: SessionSummary) => s,
    rememberSession: vi.fn(),
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chatsProject: Project = {
  id: "~",
  name: "Chats",
  path: "~",
  homePath: "/home/ege",
  machine: "devbox",
  branch: "",
  color: "#4c9ef5",
  isChats: true,
  additions: 0,
  deletions: 0,
};

const regularProject: Project = {
  id: "repo-1",
  name: "MonoCode",
  path: "/work/monocode",
  machine: "devbox",
  branch: "main",
  color: "#4c9ef5",
  additions: 0,
  deletions: 0,
};

describe("Chats screen components and WorkspaceIndex fallback", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    state.lastPlace = null;
    state.projects = [];
    state.monos = [];
    state.chats = null;
    state.sessions = [];
    state.pagesReady = true;
    state.searchPlaceholder = "";
    state.filterMenuIsChats = undefined;
    state.monoOnly = false;
    state.isMachine = false;
    state.asciiMonochrome = false;
    state.lastAsciiProps = null;
    state.push.mockClear();
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it("returns 3 segments for git projects and omits Changes when isChats is true", () => {
    expect(projectSegments().map((s) => s.label)).toEqual(["New", "Sessions", "Changes"]);
    expect(projectSegments(true).map((s) => s.label)).toEqual(["New", "Chats"]);
  });

  it("renders EmptySession with chat icon, Ask anything headline, and homePath subtitle for Chats", () => {
    act(() => root.render(<EmptySession project={chatsProject} />));
    expect(container.querySelector('[data-icon="chat"]')).not.toBeNull();
    expect(container.querySelector("[data-brand-image]")).toBeNull();
    expect(container.textContent).toContain("Ask anything");
    expect(container.textContent).toContain("Chats · /home/ege");

    // Fallback to ~ when homePath is absent
    act(() =>
      root.render(<EmptySession project={{ ...chatsProject, homePath: undefined }} />),
    );
    expect(container.textContent).toContain("Chats · ~");

    // Regular project preserves original headline and mark, forwards asciiMonochrome,
    // and keeps AsciiField frozen (still: true) even while inView is true.
    state.asciiMonochrome = true;
    act(() => root.render(<EmptySession project={regularProject} inView />));
    expect(container.querySelector("[data-brand-image]")).not.toBeNull();
    expect(container.textContent).toContain("What should we work on?");
    expect(container.textContent).toContain("MonoCode");
    expect(state.lastAsciiProps).toEqual({ monochrome: true, still: true });

    act(() => root.render(<EmptySession project={regularProject} inView={false} />));
    expect(state.lastAsciiProps).toEqual({ monochrome: true, still: true });
  });

  it("renders SessionsPage with Chats wording and omits branch metadata on Chats SessionCards", () => {
    act(() =>
      root.render(
        <SessionsPage projectId="~" active isChats onOpen={vi.fn()} />,
      ),
    );
    expect(state.searchPlaceholder).toBe("Search chats");
    expect(state.filterMenuIsChats).toBe(true);
    expect(container.textContent).toContain("No chats yet.");

    state.sessions = [
      {
        id: "chat-1",
        projectId: "~",
        title: "Debug zsh config",
        harness: "claude",
        model: "claude:sonnet",
        modelName: "Claude Sonnet",
        branch: "",
        updatedAt: Date.now(),
      },
    ];
    act(() =>
      root.render(
        <SessionsPage
          projectId="~"
          active
          isChats
          worktree={{ path: "/repo/wt", name: "wt" }}
          onOpen={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain("Debug zsh config");
    expect(container.textContent).toContain("Claude Sonnet");
    expect(container.textContent).not.toContain("No branch");
    expect(container.querySelector('[data-icon="branch"]')).toBeNull();

    // Regular project SessionCard still displays its git branch.
    act(() =>
      root.render(
        <SessionCard
          detailed
          session={{
            id: "s-1",
            projectId: "repo-1",
            title: "Regular session",
            harness: "claude",
            model: "claude:sonnet",
            modelName: "Claude Sonnet",
            branch: "main",
            updatedAt: Date.now(),
          }}
          onPress={vi.fn()}
        />,
      ),
    );
    expect(container.querySelector('[data-icon="branch"]')).not.toBeNull();
    expect(container.textContent).toContain("main");
  });

  it("redirects zero-project hosts directly to Chats and restores Chats as last place", () => {
    // 0 projects, 0 monos, Chats advertised -> opens /project/~ directly (never traps on Choose workspace).
    state.chats = chatsProject;
    act(() => root.render(<Index />));
    expect(JSON.parse(container.querySelector("[data-redirect]")!.textContent!)).toEqual({
      pathname: "/project/[projectId]",
      params: { projectId: "~" },
    });

    // When regular projects exist, fallback prefers projects[0], unless lastPlace was Chats (~).
    state.projects = [regularProject];
    act(() => root.render(<Index />));
    expect(JSON.parse(container.querySelector("[data-redirect]")!.textContent!)).toEqual({
      pathname: "/project/[projectId]",
      params: { projectId: "repo-1" },
    });

    state.lastPlace = { kind: "project", id: "~" };
    act(() => root.render(<Index />));
    expect(JSON.parse(container.querySelector("[data-redirect]")!.textContent!)).toEqual({
      pathname: "/project/[projectId]",
      params: { projectId: "~" },
    });

    // Older backend with 0 projects, 0 monos, and no Chats -> shows Choose workspace screen.
    state.lastPlace = null;
    state.projects = [];
    state.chats = null;
    act(() => root.render(<Index />));
    expect(container.querySelector("[data-redirect]")).toBeNull();
    expect(container.textContent).toContain("Choose workspace");
  });

  it("ignores monoOnly on remote machine hosts so switching to a machine never strands on empty MonoHome", () => {
    state.monoOnly = true;
    state.chats = chatsProject;

    // Desktop host honors monoOnly.
    state.isMachine = false;
    act(() => root.render(<Index />));
    expect(container.querySelector('[data-testid="mono-home"]')).not.toBeNull();
    expect(container.querySelector("[data-redirect]")).toBeNull();

    // Remote machine host falls back to WorkspaceIndex (landing on Chats / projects).
    state.isMachine = true;
    act(() => root.render(<Index />));
    expect(container.querySelector('[data-testid="mono-home"]')).toBeNull();
    expect(JSON.parse(container.querySelector("[data-redirect]")!.textContent!)).toEqual({
      pathname: "/project/[projectId]",
      params: { projectId: "~" },
    });
  });
});
