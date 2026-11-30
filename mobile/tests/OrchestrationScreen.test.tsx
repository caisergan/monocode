import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentRequestsBanner } from "@/features/sessions/AgentRequestsBanner";
import { ChildAgentBanner } from "@/features/sessions/ChildAgentBanner";
import { ProjectScreen } from "@/features/workspace/ProjectScreen";
import type {
  AgentParentRef,
  AgentRequest,
  OrchestrationInfo,
  Project,
  SessionMode,
  SessionSummary,
} from "@/features/workspace/types";

const state = vi.hoisted(() => ({
  connected: true,
  offline: false,
  orchestratorModes: true,
  approve: vi.fn(async () => {}),
  startSession: vi.fn(async () => "started-1"),
  sendMessage: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  stopAgent: vi.fn(async () => {}),
  closeAgent: vi.fn(async () => {}),
  push: vi.fn(),
  navigate: vi.fn(),
  alert: vi.fn(),
  session: undefined as SessionSummary | undefined,
  leadSession: {
    id: "lead-1",
    projectId: "proj-1",
    title: "Ship payments",
    harness: "claude",
    model: "claude:opus",
    branch: "main",
    updatedAt: 100,
  } as SessionSummary,
  conversation: {
    busy: false,
    error: null,
    question: null,
    usageLimit: null,
    approval: null,
    orchestration: null as OrchestrationInfo | null,
    agentOf: null as AgentParentRef | null,
    agentRequests: [] as AgentRequest[],
    canSteer: undefined as boolean | undefined,
    mode: undefined as SessionMode | undefined,
  },
  pickedMode: null as SessionMode | null,
  pickMode: vi.fn(),
  composerProps: null as Record<string, unknown> | null,
  toolbarProps: null as Record<string, unknown> | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Alert: { alert: state.alert },
  StyleSheet: { absoluteFill: {}, hairlineWidth: 1, create: (s: unknown) => s },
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
  default: { View: ({ children }: { children?: ReactNode }) => <section>{children}</section> },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  Easing: { out: () => {}, cubic: () => {} },
  useAnimatedStyle: () => ({}),
  useDerivedValue: (fn: () => unknown) => ({ get: fn }),
  useSharedValue: (v: unknown) => ({ get: () => v, set: () => {} }),
  withTiming: (v: unknown) => v,
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn() }));
vi.mock("expo-router", () => ({
  router: { push: state.push, navigate: state.navigate, back: vi.fn() },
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
  hasNativeTranscript: false,
}));
vi.mock("@/features/connection/useProjectChanges", () => ({
  useProjectChanges: () => ({ result: { branch: "main", files: [] }, error: null }),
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
  QuickModelTray: () => null,
}));
vi.mock("@/features/settings/newSessions", () => ({
  useOpenSessionAfterStarting: () => [false],
}));
vi.mock("@/features/sessions/Composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    state.composerProps = props;
    const onSend = props.onSend as (text: string, attachments: never[]) => Promise<void>;
    return (
      <div data-composer>
        <button onClick={() => void onSend("Launch work", [])}>SendDraft</button>
      </div>
    );
  },
}));
vi.mock("@/features/sessions/ApprovalCard", () => ({ ApprovalCard: () => null }));
vi.mock("@/features/sessions/QuestionCard", () => ({ QuestionCard: () => null }));
vi.mock("@/features/sessions/UsageLimitCard", () => ({ UsageLimitCard: () => null }));
vi.mock("@/features/sessions/EmptySession", () => ({ EmptySession: () => null }));
vi.mock("@/features/sessions/sessionError", () => ({
  useSessionErrorNotice: () => null,
  useReportSessionError: () => {},
  latestSessionError: () => null,
}));
vi.mock("@/features/sessions/LiveSessions", () => ({ LiveSessions: () => null }));
vi.mock("@/features/sessions/NativeTranscript", () => ({ NativeTranscript: () => null }));
vi.mock("@/features/sessions/Markdown", () => ({ FileOpener: () => null }));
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
      <header>{below}</header>
      <aside>{composer}</aside>
      {children}
    </>
  ),
}));
vi.mock("@/features/sessions/SessionsPage", () => ({ SessionsPage: () => null }));
vi.mock("@/features/sessions/SessionToolbar", () => ({
  SessionTitle: () => null,
  SessionToolbar: (props: Record<string, unknown>) => {
    state.toolbarProps = props;
    return null;
  },
}));
vi.mock("@/features/sessions/Transcript", () => ({
  Transcript: () => null,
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
    stopAgent: state.stopAgent,
    closeAgent: state.closeAgent,
    approve: state.approve,
    findSession: (id: string | undefined) =>
      id === "lead-1" ? state.leadSession : undefined,
  }),
  useConversation: () => state.conversation,
  useConversationTurns: () => ({ turns: [], hasOlder: false, loadOlder: vi.fn() }),
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/AndroidHeader", () => ({ androidBackHeader: () => ({}) }));
vi.mock("@/ui/LiquidView", async () => {
  const { createContext } = await import("react");
  return {
    GlassBlurTarget: createContext(undefined),
    LiquidView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  };
});
vi.mock("@/ui/ScenePager", () => ({
  useDrawerActions: () => ({ open: vi.fn() }),
  useDrawerSwipe: () => {},
}));
vi.mock("@/ui/Timed", () => ({ Timed: ({ children }: { children?: ReactNode }) => children }));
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

describe("ProjectScreen orchestration banner, inline approvals, child breadcrumb, and modes", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const findButton = (text: string) =>
    [...host.querySelectorAll("button")].find(
      (b) => b.textContent === text || b.getAttribute("aria-label") === text,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    state.connected = true;
    state.offline = false;
    state.orchestratorModes = true;
    state.session = undefined;
    state.pickedMode = null;
    state.composerProps = null;
    state.toolbarProps = null;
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
    };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("renders blocked-agent approval banner on lead, approves inline with agent sessionId, and opens agent", async () => {
    state.conversation.orchestration = {
      enabled: true,
      live: true,
      agents: [],
      runningCount: 0,
      blockedCount: 2,
      failedCount: 0,
    };
    state.conversation.agentRequests = [
      {
        sessionId: "agent-api",
        name: "api",
        title: "API worker",
        kind: "approval",
        approval: {
          requestId: 42,
          title: "Run database migration",
          detail: "npx prisma migrate deploy",
          kind: "shell",
          canRemember: true,
        },
      },
      {
        sessionId: "agent-ui",
        name: "ui",
        title: "UI worker",
        kind: "question",
        question: {
          requestId: 9,
          questions: [
            {
              id: "q1",
              prompt: "Use rounded pills?",
              multiSelect: false,
              allowCustom: false,
              options: [],
            },
          ],
        },
      },
    ];

    act(() =>
      root.render(<ProjectScreen project={project} sessionId="lead-1" />),
    );

    expect(host.textContent).toContain("Agent api needs approval");
    expect(host.textContent).toContain("Run database migration");
    expect(host.textContent).toContain("Allow for session");
    expect(state.composerProps?.orchestratorActive).toBe(true);

    // Inline Allow for session targets the child agent's sessionId!
    await act(async () => findButton("Allow for session")!.click());
    expect(state.approve).toHaveBeenCalledWith("agent-api", 42, "session");

    // Inline Allow targets the child agent's sessionId
    await act(async () => findButton("Allow")!.click());
    expect(state.approve).toHaveBeenCalledWith("agent-api", 42, "allow");

    // Open agent pushes child agent with parent leadId
    act(() => findButton("Open agent")!.click());
    expect(state.push).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "proj-1", sessionId: "agent-api", leadId: "lead-1" },
    });

    // Cycle to the second blocked request (question)
    act(() => findButton("Next blocked agent, 1 of 2")!.click());
    expect(host.textContent).toContain("Agent ui has a question");
    expect(host.textContent).toContain("Use rounded pills?");
  });

  it("renders parent-lead breadcrumb and quick Stop/Close on child agent chat", async () => {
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

    expect(host.textContent).toContain("← Ship payments · api");
    act(() => findButton("Back to lead Ship payments, agent api")!.click());
    expect(state.navigate).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "proj-1", sessionId: "lead-1" },
    });

    await act(async () => findButton("Stop agent api")!.click());
    expect(state.stopAgent).toHaveBeenCalledWith("lead-1", "api");

    await act(async () => findButton("Close agent api")!.click());
    expect(state.closeAgent).toHaveBeenCalledWith("lead-1", "api");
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

  it("hides Allow for session on AgentRequestsBanner when canRemember is omitted", () => {
    act(() =>
      root.render(
        <AgentRequestsBanner
          requests={[
            {
              sessionId: "agent-1",
              name: "worker",
              title: "Worker",
              kind: "approval",
              approval: { requestId: 5, title: "Edit file" },
            },
          ]}
          onOpenAgent={vi.fn()}
        />,
      ),
    );
    expect(findButton("Allow")).toBeTruthy();
    expect(findButton("Deny")).toBeTruthy();
    expect(findButton("Allow for session")).toBeUndefined();
  });

  it("renders ChildAgentBanner standalone without Stop when idle", () => {
    act(() =>
      root.render(
        <ChildAgentBanner
          parent={{ sessionId: "lead-1", name: "ui" }}
          busy={false}
          offline={false}
          onOpenLead={vi.fn()}
          onStop={vi.fn(async () => {})}
          onClose={vi.fn(async () => {})}
        />,
      ),
    );
    expect(host.textContent).toContain("← Lead · ui");
    expect(findButton("Stop agent ui")).toBeUndefined();
    expect(findButton("Close agent ui")).toBeTruthy();
  });
});
