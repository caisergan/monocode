import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentsDockProps } from "@/features/sessions/AgentsDock";
import type { ComposerLedgeProps } from "@/features/sessions/ComposerLedge";
import type { DelegatedBriefContext } from "@/features/sessions/DelegatedBriefCard";
import type {
  ChildAgentActions,
  SessionLineage,
} from "@/features/sessions/SessionToolbar";
import type { SiblingSwitcherMenuProps } from "@/features/sessions/SiblingSwitcherMenu";
import { ProjectScreen } from "@/features/workspace/ProjectScreen";
import type {
  AgentParentRef,
  AgentRequest,
  ApprovalPrompt,
  CacheHitInfo,
  ContextUsage,
  LiveSpeedInfo,
  OrchestrationInfo,
  Project,
  SessionMode,
  SessionReview,
  SessionSummary,
} from "@/features/workspace/types";

const state = vi.hoisted(() => ({
  nativeTranscript: false,
  nativeTranscriptProps: undefined as
    | { delegatedFrom?: { leadTitle: string; onOpenLead?: () => void } }
    | undefined,
  connected: true,
  offline: false,
  orchestratorModes: true,
  approve: vi.fn(async () => {}),
  startSession: vi.fn(async () => "started-1"),
  sendMessage: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  stopLeadAndAgents: vi.fn(async () => {}),
  stopAgent: vi.fn(async () => {}),
  closeAgent: vi.fn(async () => {}),
  push: vi.fn(),
  replace: vi.fn(),
  navigate: vi.fn(),
  alert: vi.fn(),
  changesFiles: [] as {
    relative: string;
    status: "modified";
    additions: number;
    deletions: number;
    lines: never[];
  }[],
  session: undefined as SessionSummary | undefined,
  leadSession: {
    id: "lead-1",
    projectId: "proj-1",
    title: "Ship payments",
    harness: "claude",
    model: "claude:opus",
    branch: "main",
    updatedAt: 100,
    orchestration: {
      enabled: true,
      live: true,
      driver: "host",
      runningCount: 1,
      blockedCount: 1,
      failedCount: 0,
      agents: [
        {
          sessionId: "agent-api",
          name: "api",
          title: "API worker",
          harness: "claude",
          modelName: "Opus 5.5",
          status: "running",
        },
        {
          sessionId: "agent-tests",
          name: "tests",
          title: "Tests worker",
          harness: "codex",
          modelName: "GPT-5.4",
          status: "blocked",
          waiting: "approval",
        },
      ],
    },
  } as SessionSummary,
  conversation: {
    busy: false,
    error: null,
    question: null,
    usageLimit: null,
    approval: null as ApprovalPrompt | null,
    orchestration: null as OrchestrationInfo | null,
    agentOf: null as AgentParentRef | null,
    agentRequests: [] as AgentRequest[],
    canSteer: undefined as boolean | undefined,
    mode: undefined as SessionMode | undefined,
    contextUsage: null as ContextUsage | null,
    cacheHit: null as CacheHitInfo | null,
    liveSpeed: null as LiveSpeedInfo | null,
    sessionReview: null as SessionReview | null,
  },
  pickedMode: null as SessionMode | null,
  pickMode: vi.fn(),
  composerProps: null as Record<string, unknown> | null,
  toolbarProps: null as Record<string, unknown> | null,
  titleProps: null as {
    title: string;
    subtitle: string;
    lineage?: SessionLineage;
  } | null,
  dockProps: null as AgentsDockProps | null,
  ledgeProps: null as ComposerLedgeProps | null,
  quickTrayProps: null as { visible: boolean; onClose: () => void; onOpenAll: () => void } | null,
  switcherProps: null as SiblingSwitcherMenuProps | null,
  transcriptProps: null as {
    delegatedFrom?: DelegatedBriefContext;
    liveSpeed?: LiveSpeedInfo | null;
  } | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Alert: { alert: state.alert },
  StyleSheet: {
    absoluteFill: {},
    hairlineWidth: 1,
    create: (s: unknown) => s,
  },
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => (
      <section>{children}</section>
    ),
  },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  Easing: { out: () => {}, cubic: () => {} },
  useAnimatedStyle: () => ({}),
  useDerivedValue: (fn: () => unknown) => ({ get: fn }),
  useReducedMotion: () => false,
  useSharedValue: (v: unknown) => ({ get: () => v, set: () => {} }),
  withTiming: (v: unknown) => v,
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn() }));
vi.mock("expo-router", () => ({
  router: {
    push: state.push,
    replace: state.replace,
    navigate: state.navigate,
    back: vi.fn(),
  },
  Stack: {
    Screen: () => null,
    Toolbar: Object.assign(() => null, { View: () => null }),
  },
  useIsFocused: () => true,
}));
vi.mock("@/features/connection/ConnectionNotice", () => ({
  useOffline: () => state.offline,
  ConnectionNotice: () => null,
  ReconnectingStatus: () => null,
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    connected: state.connected,
    catalog: {
      projects: [],
      monos: [],
      sessions: [],
      orchestratorModes: state.orchestratorModes,
    },
  }),
}));
vi.mock("@/features/connection/nativeLink", () => ({
  get hasNativeTranscript() {
    return state.nativeTranscript;
  },
}));
vi.mock("@/features/connection/useProjectChanges", () => ({
  useProjectChanges: () => ({
    result: { branch: "main", files: state.changesFiles },
    error: null,
    reload: vi.fn(),
  }),
}));
vi.mock("@/features/changes/ChangesView", () => ({
  ChangesView: () => null,
}));
vi.mock("@/features/models/FloatingTelemetryPill", () => ({
  FloatingTelemetryPill: () => null,
}));
vi.mock("@/features/sessions/ComposerLedge", () => ({
  ComposerLedge: (props: ComposerLedgeProps) => {
    state.ledgeProps = props;
    return <div data-composer-ledge data-active-ledge={props.activeLedge ?? "none"} />;
  },
}));
vi.mock("@/features/connection/useProjectWorktrees", () => ({
  useProjectWorktrees: () => ({ worktrees: [], loaded: true }),
}));
vi.mock("@/features/background/useEmptyBackground", () => ({
  useEmptyBackground: () => ({ background: null, settings: {} }),
}));
vi.mock("@/features/models/sessionChoice", () => ({
  useSessionChoice: () => ({
    session: state.session,
    chosen: null,
    startAccess: null,
    accounts: {},
    mode: state.pickedMode,
    pickMode: state.pickMode,
  }),
  useForgetChoiceOnLeave: () => {},
}));
vi.mock("@/features/models/useModelCatalog", () => ({
  useModelCatalog: () => ({ catalog: null }),
}));
vi.mock("@/features/models/QuickModelTray", () => ({
  QuickModelTray: (props: {
    visible: boolean;
    onClose: () => void;
    onOpenAll: () => void;
  }) => {
    state.quickTrayProps = props;
    return props.visible ? <div data-quick-tray /> : null;
  },
}));
vi.mock("@/features/settings/newSessions", () => ({
  useOpenSessionAfterStarting: () => [false],
}));
vi.mock("@/features/sessions/AgentsDock", () => ({
  AgentsDock: (props: AgentsDockProps) => {
    state.dockProps = props;
    return (
      <div data-agents-dock data-open={String(props.open)}>
        <button onClick={() => props.onOpenChange(!props.open)}>
          ToggleDock
        </button>
        <button onClick={() => props.onOpenAgent("agent-api")}>
          OpenDockedAgent
        </button>
      </div>
    );
  },
}));
vi.mock("@/features/sessions/SiblingSwitcherMenu", () => ({
  SiblingSwitcherMenu: (props: SiblingSwitcherMenuProps) => {
    state.switcherProps = props;
    return props.visible ? (
      <div data-sibling-switcher>
        <button onClick={props.onBackToLead}>SwitcherBackToLead</button>
        <button onClick={() => props.onSelectSibling("agent-tests")}>
          SwitcherSelectTests
        </button>
      </div>
    ) : null;
  },
}));
vi.mock("@/features/sessions/Composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    state.composerProps = props;
    const onSend = props.onSend as (
      text: string,
      attachments: never[],
    ) => Promise<void>;
    return (
      <div data-composer>
        <button onClick={() => void onSend("Launch work", [])}>
          SendDraft
        </button>
      </div>
    );
  },
}));
vi.mock("@/features/sessions/ApprovalCard", () => ({
  ApprovalCard: () => null,
}));
vi.mock("@/features/sessions/QuestionCard", () => ({
  QuestionCard: () => null,
}));
vi.mock("@/features/sessions/UsageLimitCard", () => ({
  UsageLimitCard: () => null,
}));
vi.mock("@/features/sessions/EmptySession", () => ({
  EmptySession: () => null,
}));
vi.mock("@/features/sessions/sessionError", () => ({
  useSessionErrorNotice: () => null,
  useReportSessionError: () => {},
  latestSessionError: () => null,
}));
vi.mock("@/features/sessions/LiveSessions", () => ({
  LiveSessions: () => null,
}));
vi.mock("@/features/sessions/NativeTranscript", () => ({
  NativeTranscript: (props: { delegatedFrom?: DelegatedBriefContext }) => {
    state.nativeTranscriptProps = props;
    return null;
  },
}));
vi.mock("@/features/sessions/Markdown", () => ({
  FileOpener: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("@/features/sessions/activityStore", () => ({
  markStartedHere: () => {},
  markViewing: () => () => {},
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  SessionContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SessionScreen: ({
    below,
    composer,
    children,
  }: {
    below?: ReactNode;
    composer?: ReactNode;
    children?: ReactNode;
  }) => (
    <>
      <header data-below>{below}</header>
      <aside>{composer}</aside>
      {children}
    </>
  ),
}));
vi.mock("@/features/sessions/SessionsPage", () => ({
  SessionsPage: () => null,
}));
vi.mock("@/features/sessions/SessionToolbar", () => ({
  SessionTitle: (props: {
    title: string;
    subtitle: string;
    lineage?: SessionLineage;
  }) => {
    state.titleProps = props;
    return null;
  },
  SessionToolbar: (props: Record<string, unknown>) => {
    state.toolbarProps = props;
    return null;
  },
}));
vi.mock("@/features/sessions/Transcript", () => ({
  Transcript: (props: {
    delegatedFrom?: DelegatedBriefContext;
    liveSpeed?: LiveSpeedInfo | null;
  }) => {
    state.transcriptProps = props;
    return null;
  },
  TranscriptLoading: () => null,
}));
vi.mock("@/features/workspace/ProjectPages", () => ({
  useProjectPages: () => ({ progress: { get: () => 0 }, view: "chat" }),
  ProjectPages: () => null,
  ProjectSwitch: () => null,
}));
vi.mock("@/features/workspace/WorkspaceMenu", () => ({
  WorkspaceMenu: () => null,
  WorkspaceLine: () => null,
}));
vi.mock("@/features/workspace/ComposerWorkspace", () => ({
  ComposerWorkspace: () => null,
}));
vi.mock("@/features/workspace/UnreadDot", () => ({
  UnreadDot: () => null,
  useAnyUnreadMono: () => false,
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    startSession: state.startSession,
    sendMessage: state.sendMessage,
    stop: state.stop,
    stopLeadAndAgents: state.stopLeadAndAgents,
    stopAgent: state.stopAgent,
    closeAgent: state.closeAgent,
    approve: state.approve,
    findSession: (id: string | undefined) =>
      id === "lead-1" ? state.leadSession : undefined,
  }),
  useConversation: () => state.conversation,
  useConversationTurns: () => ({
    turns: [],
    hasOlder: false,
    loadOlder: vi.fn(),
  }),
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/AndroidHeader", () => ({ androidBackHeader: () => ({}) }));
vi.mock("@/ui/LiquidView", async () => {
  const { createContext } = await import("react");
  return {
    GlassBlurTarget: createContext(undefined),
    LiquidView: ({ children }: { children?: ReactNode }) => (
      <div>{children}</div>
    ),
  };
});
vi.mock("@/features/workspace/WorkspaceLayout", () => ({
  useSidebarExpanded: () => false,
}));
vi.mock("@/ui/ScenePager", () => ({
  useDrawerActions: () => ({ open: vi.fn() }),
  useDrawerSwipe: () => {},
  useScenePagerBlock: () => null,
}));
vi.mock("@/ui/Timed", () => ({
  Timed: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@/ui/usePushedIn", () => ({
  usePushStarted: () => true,
  usePushedIn: () => true,
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#fff",
    muted: "#888",
    accent: "#4c9ef5",
    caution: "#fbbf24",
    deletions: "#f87171",
    fill: "#222",
    stroke: "#444",
    inverse: "#000",
  };
  return {
    useColors: () => colors,
    themedStyles: (build: (c: typeof colors) => object) => () => build(colors),
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const project = {
  id: "proj-1",
  name: "MonoCode",
  path: "/repo",
  machine: "Mac",
  branch: "main",
  color: "#4c9ef5",
  additions: 0,
  deletions: 0,
} as Project;

describe("ProjectScreen orchestration AgentsDock, toolbar swap, child lineage & modes", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const findButton = (text: string) =>
    [...host.querySelectorAll("button")].find(
      (b) => b.textContent === text || b.getAttribute("aria-label") === text,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    state.nativeTranscript = false;
    state.nativeTranscriptProps = undefined;
    state.connected = true;
    state.offline = false;
    state.orchestratorModes = true;
    state.changesFiles = [];
    state.session = undefined;
    state.pickedMode = null;
    state.composerProps = null;
    state.toolbarProps = null;
    state.titleProps = null;
    state.dockProps = null;
    state.ledgeProps = null;
    state.quickTrayProps = null;
    state.switcherProps = null;
    state.transcriptProps = null;
    state.conversation = {
      busy: false,
      error: null,
      question: null,
      usageLimit: null,
      approval: null,
      orchestration: null,
      agentOf: null,
      agentRequests: [],
      canSteer: undefined,
      mode: undefined,
      contextUsage: null,
      cacheHit: null,
      liveSpeed: null,
      sessionReview: null,
    };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("mounts AgentsDock on lead sessions, toggles panel from toolbar/composer, computes diffSummary, and opens agent", async () => {
    state.changesFiles = [
      {
        relative: "a.ts",
        status: "modified",
        additions: 12,
        deletions: 3,
        lines: [],
      },
      {
        relative: "b.ts",
        status: "modified",
        additions: 4,
        deletions: 1,
        lines: [],
      },
    ];
    state.conversation.orchestration = {
      enabled: true,
      live: true,
      driver: "host",
      agents: state.leadSession.orchestration!.agents,
      runningCount: 1,
      blockedCount: 1,
      failedCount: 0,
    };
    state.conversation.approval = {
      requestId: 1,
      title: "Lead approval",
    };

    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="lead-1"
          initialOpenAgents={false}
        />,
      ),
    );

    expect(state.dockProps).toBeTruthy();
    expect(state.dockProps?.leadId).toBe("lead-1");
    expect(state.dockProps?.hideDeckTrigger).toBe(true);
    expect(state.dockProps?.open).toBe(false);
    expect(state.dockProps?.hasLeadBlockingCard).toBe(true);
    expect(state.ledgeProps?.orchestration).toBe(state.conversation.orchestration);
    expect(state.ledgeProps?.hasBlockingCard).toBe(true);
    expect(state.toolbarProps?.diffSummary).toBe("2 files · +16 -4");
    expect(state.toolbarProps?.agentsPanelOpen).toBe(false);
    expect(state.composerProps?.orchestratorActive).toBe(true);

    // Toggling from the header toolbar opens the floating Agents panel
    act(() => (state.toolbarProps?.onOpenAgents as () => void)());
    expect(state.dockProps?.open).toBe(true);
    expect(state.toolbarProps?.agentsPanelOpen).toBe(true);

    // Tapping Stop Lead & All Agents calls stopLeadAndAgents with the lead ID
    await act(async () => {
      (state.toolbarProps?.onStopLeadAndAgents as () => void)();
    });
    expect(state.stopLeadAndAgents).toHaveBeenCalledWith("lead-1");

    // Opening a child agent from AgentsDock pushes with parent leadId
    act(() => findButton("OpenDockedAgent")!.click());
    expect(state.push).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "proj-1", sessionId: "agent-api", leadId: "lead-1" },
    });
  });

  it("opens AgentsDock immediately when initialOpenAgents is true", () => {
    state.conversation.orchestration = {
      enabled: true,
      live: false,
      agents: [],
      runningCount: 0,
      blockedCount: 0,
      failedCount: 0,
    };
    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="lead-1"
          initialOpenAgents
        />,
      ),
    );
    expect(state.dockProps?.open).toBe(true);
  });

  it("wires child agent lineage header, SiblingSwitcherMenu (router.replace), child ••• menu, and DelegatedBriefCard without below banner", async () => {
    state.conversation.busy = true;
    state.conversation.agentOf = {
      sessionId: "lead-1",
      name: "api",
    };

    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="agent-api"
          leadId="lead-1"
        />,
      ),
    );

    // Cramped below banner is retired on child agent chats
    expect(host.querySelector("[data-below]")?.textContent).toBe("");
    // Header title uses short handle + lineage pill with sibling-blocked dot
    expect(state.titleProps?.title).toBe("api");
    expect(state.titleProps?.lineage?.leadTitle).toBe("Ship payments");
    expect(state.titleProps?.lineage?.hasOtherBlocked).toBe(true);
    // Transcript receives delegated brief context
    expect(state.transcriptProps?.delegatedFrom?.leadTitle).toBe(
      "Ship payments",
    );
    expect(state.transcriptProps?.delegatedFrom?.statusLabel).toBe("Working");

    // Tapping the lineage pill opens SiblingSwitcherMenu
    act(() => state.titleProps?.lineage?.onPress());
    expect(state.switcherProps?.visible).toBe(true);
    expect(state.switcherProps?.siblings).toHaveLength(2);

    // Selecting a sibling uses router.replace so Back still returns to Lead
    act(() => findButton("SwitcherSelectTests")!.click());
    expect(state.replace).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: {
        projectId: "proj-1",
        sessionId: "agent-tests",
        leadId: "lead-1",
      },
    });

    // Child ••• menu actions target parent leadId and child name
    const childAgent = state.toolbarProps?.childAgent as ChildAgentActions;
    expect(childAgent.name).toBe("api");
    expect(childAgent.leadTitle).toBe("Ship payments");
    expect(childAgent.busy).toBe(true);

    act(() => childAgent.onBackToLead());
    expect(state.navigate).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "proj-1", sessionId: "lead-1" },
    });

    await act(async () => childAgent.onStop?.());
    expect(state.stopAgent).toHaveBeenCalledWith("lead-1", "api");

    await act(async () => childAgent.onClose?.());
    expect(state.closeAgent).toHaveBeenCalledWith("lead-1", "api");
  });

  it("hands the iOS native transcript the brief, steady across renders", () => {
    state.nativeTranscript = true;
    state.conversation.busy = true;
    state.conversation.agentOf = { sessionId: "lead-1", name: "api" };
    const screen = (
      <ProjectScreen project={project} sessionId="agent-api" leadId="lead-1" />
    );
    act(() => root.render(screen));
    const first = state.nativeTranscriptProps?.delegatedFrom;
    expect(first?.leadTitle).toBe("Ship payments");
    // A render that changes nothing it shows keeps the same object, so the
    // transcript's turns keep their memo.
    act(() => root.render(<ProjectScreen project={project} sessionId="agent-api" leadId="lead-1" />));
    expect(state.nativeTranscriptProps?.delegatedFrom).toBe(first);
    act(() => first?.onOpenLead?.());
    expect(state.navigate).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: project.id, sessionId: "lead-1" },
    });
  });

  it("gates composer mode chip by capabilities.orchestratorModes and sends selected mode", async () => {
    state.orchestratorModes = true;
    state.pickedMode = "orchestrator";
    act(() =>
      root.render(<ProjectScreen project={project} sessionId={undefined} />),
    );
    expect(state.composerProps?.mode).toBe("orchestrator");
    expect(typeof state.composerProps?.onModeChange).toBe("function");

    await act(async () => findButton("SendDraft")!.click());
    expect(state.startSession).toHaveBeenCalledWith(
      "proj-1",
      "Launch work",
      expect.objectContaining({ mode: "orchestrator" }),
      [],
    );

    // Older backend without orchestratorModes hides the mode chip
    state.orchestratorModes = false;
    act(() =>
      root.render(<ProjectScreen project={project} sessionId={undefined} />),
    );
    expect(state.composerProps?.mode).toBeUndefined();
    expect(state.composerProps?.onModeChange).toBeUndefined();
  });

  it("enforces strict One Open Ledge at a Time across changes, agents, context, and quickModels and forwards liveSpeed", () => {
    state.conversation.orchestration = {
      enabled: true,
      live: true,
      driver: "host",
      agents: state.leadSession.orchestration!.agents,
      runningCount: 1,
      blockedCount: 1,
      failedCount: 0,
    };
    state.conversation.contextUsage = { used: 320_000, window: 1_000_000 };
    state.conversation.cacheHit = { latestPct: 91, sessionPct: 72 };
    state.conversation.liveSpeed = { rate: 61.5, average: 58.0, state: "writing" };

    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="lead-1"
          initialOpenAgents={false}
        />,
      ),
    );

    expect(state.dockProps?.hideDeckTrigger).toBe(true);
    expect(state.ledgeProps?.activeLedge).toBe("none");
    expect(state.dockProps?.open).toBe(false);
    expect(state.quickTrayProps?.visible).toBe(false);
    expect(state.transcriptProps?.liveSpeed).toEqual({
      rate: 61.5,
      average: 58.0,
      state: "writing",
    });

    // 1) Open Changes ledge -> activeLedge="changes", agents & quickTray closed.
    act(() => state.ledgeProps?.onActiveLedgeChange?.("changes"));
    expect(state.ledgeProps?.activeLedge).toBe("changes");
    expect(state.dockProps?.open).toBe(false);
    expect(state.quickTrayProps?.visible).toBe(false);

    // 2) Open Agents via ComposerLedge -> folds Changes cleanly.
    act(() => state.ledgeProps?.onOpenAgents?.());
    expect(state.ledgeProps?.activeLedge).toBe("agents");
    expect(state.dockProps?.open).toBe(true);
    expect(state.quickTrayProps?.visible).toBe(false);

    // 3) Open Context popover -> folds Agents cleanly.
    act(() => state.ledgeProps?.onActiveLedgeChange?.("context"));
    expect(state.ledgeProps?.activeLedge).toBe("context");
    expect(state.dockProps?.open).toBe(false);
    expect(state.quickTrayProps?.visible).toBe(false);

    // Late close callback from AgentsDock while context is active must NOT clobber context.
    act(() => state.dockProps?.onOpenChange(false));
    expect(state.ledgeProps?.activeLedge).toBe("context");

    // 4) Long-press Composer model pill -> opens QuickModelTray and folds Context.
    act(() => (state.composerProps?.onModelLongPress as () => void)());
    expect(state.ledgeProps?.activeLedge).toBe("quickModels");
    expect(state.quickTrayProps?.visible).toBe(true);
    expect(state.dockProps?.open).toBe(false);

    // 5) Closing QuickModelTray returns activeLedge to "none".
    act(() => state.quickTrayProps?.onClose());
    expect(state.ledgeProps?.activeLedge).toBe("none");
    expect(state.quickTrayProps?.visible).toBe(false);

    // 6) Blocking card appearing preempts open quickModels/agents ledges cleanly.
    act(() => (state.composerProps?.onModelLongPress as () => void)());
    expect(state.ledgeProps?.activeLedge).toBe("quickModels");
    expect(state.quickTrayProps?.visible).toBe(true);
    state.conversation.approval = { requestId: 9, title: "Approve deploy" };
    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="lead-1"
          initialOpenAgents={false}
        />,
      ),
    );
    expect(state.ledgeProps?.activeLedge).toBe("none");
    expect(state.quickTrayProps?.visible).toBe(false);
    act(() => (state.composerProps?.onModelLongPress as () => void)());
    expect(state.quickTrayProps?.visible).toBe(false);
    state.conversation.approval = null;

    // 7) Navigating to another session resets activeLedge cleanly.
    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="lead-1"
          initialOpenAgents={false}
        />,
      ),
    );
    act(() => state.ledgeProps?.onActiveLedgeChange?.("changes"));
    expect(state.ledgeProps?.activeLedge).toBe("changes");
    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="lead-2"
          initialOpenAgents={false}
        />,
      ),
    );
    expect(state.ledgeProps?.activeLedge).toBe("none");
  });
});
