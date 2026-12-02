import { act, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Index from "@/app/index";
import ProjectRoute from "@/app/project/[projectId]/index";
import SessionRoute from "@/app/project/[projectId]/session/[sessionId]";
import {
  ConnectionProvider,
  useConnection,
} from "@/features/connection/ConnectionProvider";
import type { Desktop } from "@/features/connection/nativeLink";
import { WorkspaceGate } from "@/features/connection/WorkspaceGate";
import {
  resetWorkspaceStack,
  type NavigationStateNode,
} from "@/features/connection/workspaceNavigation";
import { DrawerHostSelector } from "@/features/workspace/DrawerHostSelector";
import { readLastPlace } from "@/features/workspace/lastPlace";
import type { Project, SessionSummary } from "@/features/workspace/types";

type RouteEntry = {
  name: string;
  params?: Record<string, string>;
};

const env = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  secure: new Map<string, string>(),
  alert: vi.fn(),
  routerReplace: vi.fn(),
  routerPush: vi.fn(),
  dispatched: [] as unknown[],
  localParams: {} as Record<string, string | undefined>,
  stackMounted: true,
  stackRoutes: [] as RouteEntry[],
  stackListeners: new Set<() => void>(),
  projectScreenRenders: [] as {
    fingerprint: string | undefined;
    projectId: string;
    sessionId: string | undefined;
  }[],
  workspaceKeyMounted: 0,
}));

function setStackRoutes(routes: RouteEntry[]) {
  env.stackRoutes = routes;
  env.stackListeners.forEach((listener) => listener());
}

const navRef = {
  isReady: () => true,
  getRootState: (): NavigationStateNode => ({
    key: "stack-outer",
    index: 0,
    routeNames: ["__root"],
    routes: [
      {
        name: "__root",
        state: env.stackMounted
          ? {
              key: "stack-workspace",
              index: Math.max(0, env.stackRoutes.length - 1),
              routeNames: [
                "index",
                "project/[projectId]/index",
                "project/[projectId]/session/[sessionId]",
                "mono/[monoId]",
                "settings",
              ],
              routes: env.stackRoutes.map((route) => ({ name: route.name })),
            }
          : undefined,
      },
    ],
  }),
  dispatch: (action: unknown) => {
    env.dispatched.push(action);
    const typed = action as {
      type?: string;
      target?: string;
      payload?: { index?: number; routes?: RouteEntry[] };
    };
    if (
      typed.type === "RESET" &&
      typed.target === "stack-workspace" &&
      typed.payload?.routes
    ) {
      setStackRoutes(typed.payload.routes);
    }
  },
};

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppState: {
    currentState: "background",
    addEventListener: () => ({ remove: vi.fn() }),
  },
  Alert: { alert: env.alert },
  ActivityIndicator: () => <div data-loading />,
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: ({
    children,
    onPress,
  }: {
    children?: ReactNode;
    onPress?: () => void;
  }) => <button onClick={onPress}>{children}</button>,
  StyleSheet: {
    create: (styles: unknown) => styles,
    hairlineWidth: 1,
    absoluteFill: {},
  },
}));

vi.mock("expo-constants", () => ({ default: { deviceName: "Test iPhone" } }));

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => env.secure.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    env.secure.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    env.secure.delete(key);
  },
}));

vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItem: async (key: string) => env.kv.get(key) ?? null,
    getItemSync: (key: string) => env.kv.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      env.kv.set(key, value);
    },
    removeItem: async (key: string) => {
      env.kv.delete(key);
    },
  },
}));

vi.mock("expo-router", () => ({
  router: { replace: env.routerReplace, push: env.routerPush },
  useNavigationContainerRef: () => navRef,
  useLocalSearchParams: () => env.localParams,
  useNavigation: () => ({ setParams: vi.fn() }),
  Redirect: ({ href }: { href: unknown }) => (
    <output data-redirect>{JSON.stringify(href)}</output>
  ),
}));

vi.mock("@expo/ui/swift-ui", () => ({
  Host: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  HStack: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Menu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Picker: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Label: ({ title }: { title: string }) => <span>{title}</span>,
  Button: ({ label }: { label: string }) => <button>{label}</button>,
  Spacer: () => null,
}));

vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: () => ({}),
  contentShape: () => ({}),
  frame: () => ({}),
  pickerStyle: () => ({}),
  shapes: { capsule: () => ({}) },
  tag: (value: string) => ({ tag: value }),
}));

vi.mock("@/features/connection/nativeLink", () => ({
  nativeCall: vi.fn(),
  parseInvitation: vi.fn(),
  request: vi.fn(async (pairing: { desktop: { fingerprint: string } }) => {
    const saved = env.kv.get(
      `monocode.mobile.${pairing.desktop.fingerprint}.catalog`,
    );
    return saved ? JSON.parse(saved) : { projects: [], monos: [], sessions: [] };
  }),
}));

vi.mock("@/features/connection/ConnectScreen", () => ({
  ConnectScreen: () => <div data-testid="connect-screen" />,
  useConnectionStyles: () => ({}),
}));

vi.mock("@/features/connection/WorkspacePicker", () => ({
  WorkspacePicker: () => <div data-testid="workspace-picker" />,
}));

vi.mock("@/features/settings/monoOnly", () => ({
  useMonoOnlyLayout: () => [false],
}));

vi.mock("@/features/workspace/MonoHome", () => ({
  MonoHome: () => <div data-testid="mono-home" />,
}));

vi.mock("@/features/workspace/projectPick", () => ({
  onProjectPick: () => () => {},
}));

vi.mock("@/features/sessions/SessionScreen", () => ({
  HEADER_HEIGHT: 44,
  SessionFrame: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SessionScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/ui/Timed", () => ({
  Timed: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock("@/ui/useNativeHeaderHeight", () => ({
  useNativeHeaderHeight: () => 0,
}));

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

vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/ui/theme", () => {
  const colors = {
    background: "#111",
    content: "#fff",
    muted: "#888",
    accent: "#4c9ef5",
    additions: "#6ee7b7",
    caution: "#fbbf24",
  };
  return {
    useColors: () => colors,
    themedStyles: (factory: (c: typeof colors) => object) => () => factory(colors),
  };
});

vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => {
    const connection = useConnection();
    const allProjects = connection.catalog.projects;
    const chats = allProjects.find((p) => p.isChats || p.id === "~") ?? null;
    const projects = allProjects.filter((p) => p !== chats);
    return {
      chats,
      projects,
      monos: connection.catalog.monos,
      sessions: connection.catalog.sessions,
    };
  },
}));

vi.mock("@/features/workspace/ProjectScreen", () => ({
  ProjectScreen: ({
    project,
    sessionId,
  }: {
    project: Project;
    sessionId?: string;
  }) => {
    const connection = useConnection();
    env.projectScreenRenders.push({
      fingerprint: connection.pairing?.desktop.fingerprint,
      projectId: project.id,
      sessionId,
    });
    return (
      <div
        data-testid="project-screen"
        data-host={connection.pairing?.desktop.fingerprint}
        data-project={project.id}
        data-session={sessionId ?? ""}
      />
    );
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const hostA: Desktop = {
  name: "Studio Mac",
  fingerprint: "fp-host-a",
  addresses: [],
  deviceId: "dev-a",
};

const hostB: Desktop = {
  name: "Linux Box",
  fingerprint: "fp-host-b",
  addresses: [],
  deviceId: "dev-b",
  machine: { url: "https://linux.ts.net", environmentId: "env-b" },
};

const hostCNoSelection: Desktop = {
  name: "Fresh Machine",
  fingerprint: "fp-host-c",
  addresses: [],
  deviceId: "dev-c",
  machine: { url: "https://fresh.ts.net", environmentId: "env-c" },
};

const chatsA: Project = {
  id: "~",
  path: "~",
  name: "Chats",
  machine: "Studio Mac",
  branch: "",
  color: "#4c9ef5",
  isChats: true,
  additions: 0,
  deletions: 0,
};

const projectA: Project = {
  id: "repo-a",
  path: "/work/repo-a",
  name: "Repo A",
  machine: "Studio Mac",
  branch: "main",
  color: "#4c9ef5",
  additions: 0,
  deletions: 0,
};

const chatsB: Project = {
  id: "~",
  path: "~",
  name: "Chats",
  machine: "Linux Box",
  branch: "",
  color: "#4c9ef5",
  isChats: true,
  additions: 0,
  deletions: 0,
};

const projectB: Project = {
  id: "repo-b",
  path: "/work/repo-b",
  name: "Repo B",
  machine: "Linux Box",
  branch: "main",
  color: "#6ee7b7",
  additions: 0,
  deletions: 0,
};

const chatSessionA: SessionSummary = {
  id: "chatA",
  projectId: "~",
  title: "Host A chat",
  harness: "claude",
  model: "claude:sonnet",
  branch: "",
  updatedAt: 100,
};

/** Simulated LinkedWorkspace + inner <Stack> backed by `navRef`. */
function SimulatedLinkedWorkspace({
  onCloseDrawer,
}: {
  onCloseDrawer: () => void;
}) {
  const connection = useConnection();
  const [routes, setRoutes] = useState<RouteEntry[]>(() => env.stackRoutes);
  useEffect(() => {
    env.stackMounted = true;
    env.workspaceKeyMounted++;
    const onStackChange = () => setRoutes([...env.stackRoutes]);
    env.stackListeners.add(onStackChange);
    return () => {
      env.stackListeners.delete(onStackChange);
      env.stackMounted = false;
    };
  }, []);

  const top = routes[routes.length - 1] ?? { name: "index" };
  env.localParams = top.params ?? {};

  const workspaceKey = `${connection.pairing?.desktop.fingerprint ?? ""}:${connection.pairing?.desktop.deviceId ?? ""}`;

  return (
    <div key={workspaceKey} data-testid="linked-workspace" data-stack-depth={routes.length}>
      <DrawerHostSelector
        onManageConnections={() => {}}
        onSwitchHost={onCloseDrawer}
      />
      {top.name === "index" ? <Index /> : null}
      {top.name === "project/[projectId]/index" ? <ProjectRoute /> : null}
      {top.name === "project/[projectId]/session/[sessionId]" ? (
        <SessionRoute />
      ) : null}
    </div>
  );
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe("atomic host switching and stack reset", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    env.kv.clear();
    env.secure.clear();
    env.alert.mockClear();
    env.routerReplace.mockClear();
    env.routerPush.mockClear();
    env.dispatched = [];
    env.localParams = {};
    env.stackMounted = true;
    env.stackRoutes = [];
    env.stackListeners.clear();
    env.projectScreenRenders = [];
    env.workspaceKeyMounted = 0;

    // Seed identity & machine tokens for Host A, Host B, Host C.
    env.secure.set(
      "monocode.mobile.identity",
      JSON.stringify({ certificate: "cert", privateKey: "key" }),
    );
    env.secure.set("monocode.mobile.machine.env-b", "token-b");
    env.secure.set("monocode.mobile.machine.env-c", "token-c");

    // Seed pairings, selections, catalogs, and Host B's lastPlace = repo-b.
    env.kv.set("monocode.mobile.pairing", JSON.stringify(hostA));
    env.kv.set(
      "monocode.mobile.connections",
      JSON.stringify([hostA, hostB, hostCNoSelection]),
    );
    env.kv.set(
      "monocode.mobile.fp-host-a.selection",
      JSON.stringify({ projectIds: ["repo-a"], monoIds: [] }),
    );
    env.kv.set(
      "monocode.mobile.fp-host-a.catalog",
      JSON.stringify({
        projects: [chatsA, projectA],
        monos: [],
        sessions: [chatSessionA],
      }),
    );
    env.kv.set(
      "monocode.mobile.fp-host-b.selection",
      JSON.stringify({ projectIds: ["repo-b"], monoIds: [] }),
    );
    env.kv.set(
      "monocode.mobile.fp-host-b.catalog",
      JSON.stringify({
        projects: [chatsB, projectB],
        monos: [],
        sessions: [],
      }),
    );
    env.kv.set(
      "monocode.lastPlace.fp-host-b",
      JSON.stringify({ kind: "project", id: "repo-b" }),
    );
    // Host C intentionally has NO selection saved (selection === null).
    env.kv.set(
      "monocode.mobile.fp-host-c.catalog",
      JSON.stringify({ projects: [], monos: [], sessions: [] }),
    );

    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it("switching Host A (/project/~) -> Host B preserves Host B's lastPlace and lands on repo-b", async () => {
    env.stackRoutes = [
      { name: "project/[projectId]/index", params: { projectId: "~" } },
    ];
    const onCloseDrawer = vi.fn();

    await act(async () => {
      root.render(
        <ConnectionProvider>
          <WorkspaceGate>
            <SimulatedLinkedWorkspace onCloseDrawer={onCloseDrawer} />
          </WorkspaceGate>
        </ConnectionProvider>,
      );
      await flush();
    });

    // Initially mounted on Host A's Chats (~) screen.
    expect(
      container.querySelector('[data-testid="project-screen"]')?.getAttribute("data-host"),
    ).toBe("fp-host-a");
    expect(
      container.querySelector('[data-testid="project-screen"]')?.getAttribute("data-project"),
    ).toBe("~");

    // Switch to Host B (which also advertises Chats ~, but whose lastPlace is repo-b).
    const hostBButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Linux Box",
    )!;
    await act(async () => {
      hostBButton.click();
      await flush();
    });

    // Host B's lastPlace MUST remain repo-b (never clobbered with "~").
    expect(readLastPlace("fp-host-b")).toEqual({ kind: "project", id: "repo-b" });

    // Inner stack reset targeted stack-workspace cleanly, never router.replace("/").
    expect(env.routerReplace).not.toHaveBeenCalled();
    expect(env.dispatched).toEqual([
      {
        type: "RESET",
        target: "stack-workspace",
        payload: { index: 0, routes: [{ name: "index" }] },
      },
    ]);

    // Index lands directly on Host B's saved lastPlace (repo-b).
    const redirect = container.querySelector("[data-redirect]");
    expect(redirect).not.toBeNull();
    expect(JSON.parse(redirect!.textContent!)).toEqual({
      pathname: "/project/[projectId]",
      params: { projectId: "repo-b" },
    });
    expect(onCloseDrawer).toHaveBeenCalledTimes(1);
  });

  it("switching from a pushed session (/project/~/session/chatA) resets the full stack and never mounts Host A's session on Host B", async () => {
    env.stackRoutes = [
      { name: "project/[projectId]/index", params: { projectId: "~" } },
      {
        name: "project/[projectId]/session/[sessionId]",
        params: { projectId: "~", sessionId: "chatA" },
      },
    ];
    const onCloseDrawer = vi.fn();

    await act(async () => {
      root.render(
        <ConnectionProvider>
          <WorkspaceGate>
            <SimulatedLinkedWorkspace onCloseDrawer={onCloseDrawer} />
          </WorkspaceGate>
        </ConnectionProvider>,
      );
      await flush();
    });

    expect(
      container.querySelector('[data-testid="linked-workspace"]')?.getAttribute("data-stack-depth"),
    ).toBe("2");
    expect(
      container.querySelector('[data-testid="project-screen"]')?.getAttribute("data-session"),
    ).toBe("chatA");

    env.projectScreenRenders = [];

    const hostBButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Linux Box",
    )!;
    await act(async () => {
      hostBButton.click();
      await flush();
    });

    // Entire stack cleared to single index route (no Host A route left on back stack).
    expect(env.stackRoutes).toEqual([{ name: "index" }]);
    expect(
      container.querySelector('[data-testid="linked-workspace"]')?.getAttribute("data-stack-depth"),
    ).toBe("1");

    // Host A's sessionId ("chatA") was NEVER mounted against Host B's connection.
    expect(
      env.projectScreenRenders.some(
        (r) => r.fingerprint === "fp-host-b" && r.sessionId === "chatA",
      ),
    ).toBe(false);
    expect(env.routerReplace).not.toHaveBeenCalled();
  });

  it("switching from a pushed project session (/project/a/session/s1) clears all back-stack routes", async () => {
    env.stackRoutes = [
      { name: "project/[projectId]/index", params: { projectId: "repo-a" } },
      {
        name: "project/[projectId]/session/[sessionId]",
        params: { projectId: "repo-a", sessionId: "s1" },
      },
    ];

    await act(async () => {
      root.render(
        <ConnectionProvider>
          <WorkspaceGate>
            <SimulatedLinkedWorkspace onCloseDrawer={vi.fn()} />
          </WorkspaceGate>
        </ConnectionProvider>,
      );
      await flush();
    });

    const hostBButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Linux Box",
    )!;
    await act(async () => {
      hostBButton.click();
      await flush();
    });

    expect(env.stackRoutes).toEqual([{ name: "index" }]);
    expect(env.dispatched).toEqual([
      {
        type: "RESET",
        target: "stack-workspace",
        payload: { index: 0, routes: [{ name: "index" }] },
      },
    ]);
  });

  it("switching to Host C (selection === null) shows WorkspacePicker without router.replace or resetting __root", async () => {
    env.stackRoutes = [
      { name: "project/[projectId]/index", params: { projectId: "~" } },
    ];
    let providerMounts = 0;
    function MountProbe({ children }: { children: ReactNode }) {
      useEffect(() => {
        providerMounts++;
      }, []);
      return <>{children}</>;
    }

    await act(async () => {
      root.render(
        <ConnectionProvider>
          <MountProbe>
            <WorkspaceGate>
              <SimulatedLinkedWorkspace onCloseDrawer={vi.fn()} />
            </WorkspaceGate>
          </MountProbe>
        </ConnectionProvider>,
      );
      await flush();
    });

    const hostCButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Fresh Machine",
    )!;
    await act(async () => {
      hostCButton.click();
      await flush();
    });

    // WorkspaceGate switched to WorkspacePicker cleanly.
    expect(container.querySelector('[data-testid="workspace-picker"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="linked-workspace"]')).toBeNull();

    // Neither router.replace("/") nor any RESET/__root action was dispatched.
    expect(env.routerReplace).not.toHaveBeenCalled();
    expect(env.dispatched).toEqual([]);
    // Root tree under ConnectionProvider was never unmounted/remounted.
    expect(providerMounts).toBe(1);
  });

  it("failed switchTo keeps drawer open, alerts the user, and leaves Host A intact", async () => {
    env.stackRoutes = [
      { name: "project/[projectId]/index", params: { projectId: "~" } },
    ];
    // Remove Host B's SecureStore credential so activate() rejects.
    env.secure.delete("monocode.mobile.machine.env-b");
    const onCloseDrawer = vi.fn();

    await act(async () => {
      root.render(
        <ConnectionProvider>
          <WorkspaceGate>
            <SimulatedLinkedWorkspace onCloseDrawer={onCloseDrawer} />
          </WorkspaceGate>
        </ConnectionProvider>,
      );
      await flush();
    });

    const hostBButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Linux Box",
    )!;
    await act(async () => {
      hostBButton.click();
      await flush();
    });

    expect(onCloseDrawer).not.toHaveBeenCalled();
    expect(env.alert).toHaveBeenCalledWith(
      "Could not switch",
      expect.stringContaining("Pair with Linux Box again."),
    );
    // Host A and its stack stayed completely intact.
    expect(env.dispatched).toEqual([]);
    expect(
      container.querySelector('[data-testid="project-screen"]')?.getAttribute("data-host"),
    ).toBe("fp-host-a");
    expect(env.stackRoutes).toEqual([
      { name: "project/[projectId]/index", params: { projectId: "~" } },
    ]);
  });

  it("resetWorkspaceStack is a no-op when LinkedWorkspace is unmounted or root navigator lacks child stack", () => {
    const dispatch = vi.fn();
    expect(
      resetWorkspaceStack({
        isReady: () => true,
        getRootState: () => ({
          key: "stack-outer",
          index: 0,
          routeNames: ["__root"],
          routes: [{ name: "__root", state: undefined }],
        }),
        dispatch,
      }),
    ).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("mounted ProjectRoute and SessionRoute refuse to clobber lastPlace or render ProjectScreen if host changes before unmount", async () => {
    // Simulate a transition where the stack is NOT reset (e.g. navRef unready),
    // verifying route-level defense-in-depth prevents Host B clobbering and cross-host session mounts.
    env.stackMounted = false;
    env.localParams = { projectId: "~", sessionId: "chatA" };

    let triggerSwitch: ((fp: string) => Promise<void>) | null = null;
    function Harness() {
      const connection = useConnection();
      triggerSwitch = connection.switchTo;
      return (
        <>
          <ProjectRoute />
          <SessionRoute />
        </>
      );
    }

    await act(async () => {
      root.render(
        <ConnectionProvider>
          <WorkspaceGate>
            <Harness />
          </WorkspaceGate>
        </ConnectionProvider>,
      );
      await flush();
    });

    env.projectScreenRenders = [];

    await act(async () => {
      await triggerSwitch!("fp-host-b");
      await flush();
    });

    // Neither route wrote "~" into Host B's lastPlace nor mounted Host A's chatA on Host B.
    expect(readLastPlace("fp-host-b")).toEqual({ kind: "project", id: "repo-b" });
    expect(
      env.projectScreenRenders.some((r) => r.fingerprint === "fp-host-b"),
    ).toBe(false);
  });
});
