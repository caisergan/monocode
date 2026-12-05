import { act, use, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { shownDiff } from "@/features/changes/shownDiffs";
import type { FloatingTelemetryPillProps } from "@/features/models/FloatingTelemetryPill";
import type { ComposerLedgeProps } from "@/features/sessions/ComposerLedge";
import type { StartingSessionPreview } from "@/features/sessions/EmptySession";
import { ProjectScreen } from "@/features/workspace/ProjectScreen";
import MonoScreen from "@/app/mono/[monoId]";
import type { ModelCatalog, ModelPick, RuntimeMode } from "@/features/models/types";
import type {
  ApprovalPrompt,
  CacheHitInfo,
  ChangedFile,
  ContextUsage,
  Harness,
  LiveSpeedInfo,
  Project,
  QuestionPrompt,
  SessionReview,
  SessionSummary,
  UsageLimitState,
} from "@/features/workspace/types";
import type { Workspace } from "@/features/workspace/WorkspaceMenu";
import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { GlassBlurTarget } from "@/ui/LiquidView";

const desktop = vi.hoisted(() => ({
  startSession: vi.fn(),
  sendMessage: vi.fn(),
  keepReviewAll: vi.fn(async () => {}),
  undoReviewAll: vi.fn(async () => {}),
  reloadChanges: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  navigate: vi.fn(),
  alert: vi.fn(),
  setView: vi.fn(),
  openAfterStarting: false,
  reducedMotion: false,
  useProjectChanges: vi.fn(),
  useProjectWorktrees: vi.fn(),
  useProjectPages: vi.fn(),
  useDrawerSwipe: vi.fn(),
  sidebarExpanded: false,
  pagerBlocked: null as { get: () => boolean; set: (next: boolean) => void } | null,
  sessions: [] as SessionSummary[],
  agentSessions: [] as SessionSummary[],
  changesFiles: [] as ChangedFile[],
  catalogHarnesses: [] as { id: Harness; label: string }[],
  catalogOverride: undefined as Partial<ModelCatalog> | null | undefined,
  chosen: null as { pick: ModelPick; name: string } | null,
  access: undefined as RuntimeMode | undefined,
  accounts: {} as Partial<Record<Harness, string>>,
  approval: undefined as ApprovalPrompt | undefined,
  question: undefined as QuestionPrompt | undefined,
  lastSessionScreen: null as { telemetryVisible?: boolean; hasTelemetry: boolean } | null,
  lastTitle: null as {
    title?: string;
    subtitle?: string;
    diffTotals?: { additions: number; deletions: number } | null;
    onClose?: () => void;
  } | null,
  lastToolbar: null as {
    hideChanges?: boolean;
    additions?: number;
    deletions?: number;
    diffSummary?: string;
    childAgent?: {
      name: string;
      leadTitle: string;
      onBackToLead: () => void;
    };
  } | null,
  lastSwitcher: null as {
    onBackToLead?: () => void;
    onSelectSibling?: (sessionId: string) => void;
  } | null,
  lastSwitch: null as {
    isChats?: boolean;
    sessionsBadge?: number;
    sessionsUrgent?: boolean;
    changesCount?: number;
  } | null,
  lastPages: null as {
    isChats?: boolean;
    hasChanges?: boolean;
  } | null,
  lastChangesView: null as {
    projectId?: string;
    worktreePath?: string;
    active?: boolean;
    fresh?: boolean;
    files?: ChangedFile[];
    harness?: string;
  } | null,
  lastEmptySession: null as {
    inView?: boolean;
    starting?: StartingSessionPreview | null;
  } | null,
  lastSessionsPage: null as { active?: boolean; isChats?: boolean; worktree?: unknown } | null,
  lastTelemetry: null as FloatingTelemetryPillProps | null,
  lastTelemetryPaused: null as boolean | null,
  lastLedge: null as ComposerLedgeProps | null,
  lastTranscript: null as { liveSpeed?: LiveSpeedInfo | null } | null,
  lastQuickTray: null as { visible?: boolean; onClose?: () => void } | null,
  lastComposer: null as {
    onSend?: (text: string, attachments: { uri: string }[]) => Promise<void>;
    onModelLongPress?: () => void;
    accessLabel?: string;
    onAccessPress?: () => void;
    fullAccess?: boolean;
    contextUsage?: ContextUsage | null;
    cacheHit?: CacheHitInfo | null;
    contextOpen?: boolean;
    onContextPress?: () => void;
  } | null,
  headerTitleTarget: undefined as unknown,
  pairing: null as { desktop: { name: string; fingerprint: string } } | null,
  offline: false,
  page: "chat",
  focused: true,
  os: "ios",
  usageLimit: undefined as UsageLimitState | undefined,
  sessionReview: null as SessionReview | null,
  contextUsage: null as ContextUsage | null,
  cacheHit: null as CacheHitInfo | null,
  liveSpeed: null as LiveSpeedInfo | null,
  busy: false,
  cardMounts: 0,
  telemetryMounts: 0,
  monoId: "first",
  watched: null as string | null,
  headerTarget: undefined as unknown,
  header: {} as {
    headerTitle?: unknown;
    headerLeft?: unknown;
    headerRight?: unknown;
    headerTitleAlign?: string;
    headerBackVisible?: boolean;
  },
  existing: { path: "/repo/.worktrees/mobile", name: "feature/mobile" },
}));

vi.mock("@/features/sessions/UsageLimitCard", () => ({
  UsageLimitCard: ({ conversationId, state }: { conversationId: string; state: UsageLimitState }) => {
    const [mount] = useState(() => ++desktop.cardMounts);
    return <output data-usage-card data-mount={mount}>{conversationId}:{state.token}</output>;
  },
}));
vi.mock("@/features/mascots/PixelMascot", () => ({ PixelMascot: () => null }));
vi.mock("expo-haptics", () => ({}));
vi.mock("@/ui/useNativeHeaderHeight", () => ({ useNativeHeaderHeight: () => 0 }));
vi.mock("@/features/settings/monoOnly", () => ({ useMonoOnlyLayout: () => [false] }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: desktop.pairing }),
  useMonoTools: () => false,
}));
vi.mock("@/features/models/useMonoModel", () => ({ useMonoModel: () => ({}) }));
vi.mock("@/features/workspace/monoAccent", () => ({ useMonoAccent: () => "theme" }));
vi.mock("@/features/workspace/lastPlace", () => ({ rememberPlace: vi.fn() }));
vi.mock("@/features/workspace/monoSeen", () => ({ markMonoSeen: vi.fn(), markMonoUnread: vi.fn() }));
vi.mock("@/features/sessions/MonoCards", () => ({
  MonoChoose: ({ children }: { children: ReactNode }) => children,
  MonoMessageActions: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/features/sessions/MonoMenu", () => ({ MonoMenu: () => null }));
vi.mock("@/ui/Timed", () => ({ Timed: ({ children }: { children: ReactNode }) => children }));
vi.mock("react-native-svg", () => ({ default: () => <svg />, Path: () => null }));
vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return desktop.os;
    },
  },
  Alert: { alert: desktop.alert },
  View: ({
    children,
    testID,
    style,
  }: {
    children?: ReactNode;
    testID?: string;
    style?: unknown;
  }) => {
    const flatStyle = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style && typeof style === "object"
        ? style
        : undefined;
    return (
      <div data-testid={testID} style={flatStyle as CSSProperties | undefined}>
        {children}
      </div>
    );
  },
  Text: ({
    children,
    maxFontSizeMultiplier,
    numberOfLines,
  }: {
    children?: ReactNode;
    maxFontSizeMultiplier?: number;
    numberOfLines?: number;
  }) => (
    <span
      data-max-font={maxFontSizeMultiplier}
      data-lines={numberOfLines}
    >
      {children}
    </span>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
    style,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
    style?: object | object[];
  }) => (
    <button
      aria-label={accessibilityLabel}
      onClick={onPress}
      disabled={disabled}
      style={
        typeof style === "function"
          ? undefined
          : Array.isArray(style)
            ? Object.assign({}, ...style)
            : style
      }
    >
      {children}
    </button>
  ),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    Alert: { alert: desktop.alert },
  View: ({
    children,
    testID,
    style,
  }: {
    children?: ReactNode;
    testID?: string;
    style?: unknown;
  }) => {
    const flatStyle = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style && typeof style === "object"
        ? style
        : undefined;
    return (
      <div data-testid={testID} style={flatStyle as CSSProperties | undefined}>
        {children}
      </div>
    );
  },
  },
  Easing: { out: () => {}, cubic: () => {} },
  useAnimatedStyle: () => ({}),
  useDerivedValue: (read: () => unknown) => ({ get: read }),
  useReducedMotion: () => desktop.reducedMotion,
  useSharedValue: (initial: unknown) =>
    useState(() => {
      let value = initial;
      return {
        get: () => value,
        set: (next: unknown) => {
          value = next;
        },
      };
    })[0],
  withTiming: (value: unknown) => value,
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn() }));
vi.mock("expo-router", () => ({
  router: {
    push: desktop.push,
    replace: desktop.replace,
    back: desktop.back,
    navigate: desktop.navigate,
  },
  Redirect: () => null,
  useLocalSearchParams: () => ({ monoId: desktop.monoId }),
  Stack: {
    Screen: ({ options }: { options: typeof desktop.header }) => {
      desktop.header = options;
      if (desktop.os !== "android") return null;
      return (
        <>
          {typeof options.headerLeft === "function"
            ? options.headerLeft()
            : null}
          {typeof options.headerTitle === "function"
            ? options.headerTitle()
            : null}
          {typeof options.headerRight === "function"
            ? options.headerRight()
            : null}
        </>
      );
    },
    Toolbar: Object.assign(
      ({ children }: { children?: ReactNode }) => <>{children}</>,
      { View: ({ children }: { children?: ReactNode }) => <>{children}</> },
    ),
  },
  useIsFocused: () => desktop.focused,
}));
vi.mock("@/features/connection/ConnectionNotice", () => ({
  useOffline: () => desktop.offline,
  ConnectionNotice: () => null,
  ReconnectingStatus: () => null,
}));
vi.mock("@/features/connection/nativeLink", () => ({
  hasNativeTranscript: false,
}));
vi.mock("@/features/connection/useProjectChanges", () => ({
  useProjectChanges: (project: string, enabled: boolean, path?: string) => {
    desktop.useProjectChanges(project, enabled, path);
    return {
      result: enabled
        ? {
            branch: path ? desktop.existing.name : "main",
            files: desktop.changesFiles,
          }
        : null,
      error: null,
      reload: desktop.reloadChanges,
    };
  },
}));
vi.mock("@/features/connection/useProjectWorktrees", () => ({
  useProjectWorktrees: (project: string, enabled?: boolean) => {
    desktop.useProjectWorktrees(project, enabled);
    return { worktrees: enabled ? [desktop.existing] : [], loaded: Boolean(enabled) };
  },
}));
vi.mock("@/features/background/useEmptyBackground", () => ({
  useEmptyBackground: () => ({ background: null, settings: {} }),
}));
vi.mock("@/features/mascots/ProjectMascot", () => ({
  ProjectMascot: () => null,
}));
vi.mock("@/features/models/sessionChoice", () => ({
  useSessionChoice: (_project: Project, sessionId?: string) => ({
    session: sessionId ? { id: sessionId, branch: "main" } : undefined,
    chosen: desktop.chosen,
    access: desktop.access,
    accounts: desktop.accounts,
  }),
  useForgetChoiceOnLeave: () => {},
}));
vi.mock("@/features/changes/ChangesView", () => ({
  ChangesView: (props: {
    projectId: string;
    worktreePath?: string;
    active: boolean;
    fresh?: boolean;
    files: ChangedFile[];
    harness?: string;
  }) => {
    desktop.lastChangesView = props;
    return <div data-changes-view data-active={String(props.active)} />;
  },
}));
vi.mock("@/features/models/FloatingTelemetryPill", () => ({
  FloatingTelemetryPill: (props: FloatingTelemetryPillProps) => {
    const [mount] = useState(() => ++desktop.telemetryMounts);
    desktop.lastTelemetry = props;
    desktop.lastTelemetryPaused = use(AnimationsPaused);
    return <div data-telemetry-pill data-mount={mount} />;
  },
}));
vi.mock("@/features/sessions/ComposerLedge", () => ({
  ComposerLedge: (props: ComposerLedgeProps) => {
    desktop.lastLedge = props;
    return <div data-composer-ledge data-active-ledge={props.activeLedge ?? "none"} />;
  },
}));
vi.mock("@/features/models/useModelCatalog", () => ({
  useModelCatalog: () => ({
    catalog:
      desktop.catalogOverride !== undefined
        ? desktop.catalogOverride
        : desktop.catalogHarnesses.length
          ? { harnesses: desktop.catalogHarnesses, models: [], runtimeModes: [] }
          : null,
  }),
}));
vi.mock("@/features/models/QuickModelTray", () => ({
  QuickModelTray: (props: { visible: boolean; onClose: () => void }) => {
    desktop.lastQuickTray = props;
    return props.visible ? <div data-quick-tray /> : null;
  },
}));
vi.mock("@/features/settings/newSessions", () => ({
  useOpenSessionAfterStarting: () => [desktop.openAfterStarting],
}));
vi.mock("@/features/sessions/Composer", () => ({
  Composer: ({
    workspace,
    context,
    branch,
    active,
    onSend,
    onModelLongPress,
    accessLabel,
    onAccessPress,
    fullAccess,
    contextUsage,
    cacheHit,
    contextOpen,
    onContextPress,
  }: {
    workspace?: ReactNode;
    context?: string;
    branch?: string;
    active?: boolean;
    onSend: (text: string, attachments: never[]) => Promise<void>;
    onModelLongPress?: () => void;
    accessLabel?: string;
    onAccessPress?: () => void;
    fullAccess?: boolean;
    contextUsage?: ContextUsage | null;
    cacheHit?: CacheHitInfo | null;
    contextOpen?: boolean;
    onContextPress?: () => void;
  }) => {
    desktop.lastComposer = {
      onSend: onSend as (text: string, attachments: { uri: string }[]) => Promise<void>,
      onModelLongPress,
      accessLabel,
      onAccessPress,
      fullAccess,
      contextUsage,
      cacheHit,
      contextOpen,
      onContextPress,
    };
    return (
      <section
        data-composer
        data-active={String(active)}
        data-context={context ?? ""}
        data-branch={branch ?? ""}
      >
        {workspace}
        <button onClick={() => void onSend("Build the app", [])}>Send</button>
      </section>
    );
  },
}));
vi.mock("@/features/sessions/EmptySession", () => ({
  EmptySession: (props: {
    inView?: boolean;
    starting?: StartingSessionPreview | null;
  }) => {
    desktop.lastEmptySession = props;
    return null;
  },
}));
vi.mock("@/features/sessions/sessionError", () => ({
  useSessionErrorNotice: () => null,
  useReportSessionError: () => {},
  latestSessionError: () => null,
}));
vi.mock("@/features/sessions/LiveSessions", () => ({
  LiveSessions: () => null,
}));
vi.mock("@/features/sessions/ApprovalCard", () => ({
  ApprovalCard: () => <div data-approval-card />,
}));
vi.mock("@/features/sessions/QuestionCard", () => ({
  QuestionCard: () => <div data-question-card />,
}));
vi.mock("@/features/sessions/AgentsDock", () => ({
  AgentsDock: () => null,
}));
vi.mock("@/features/sessions/SiblingSwitcherMenu", () => ({
  SiblingSwitcherMenu: (props: {
    onBackToLead?: () => void;
    onSelectSibling?: (sessionId: string) => void;
  }) => {
    desktop.lastSwitcher = props;
    return null;
  },
}));
vi.mock("@/features/sessions/NativeTranscript", () => ({
  NativeTranscript: () => null,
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
    telemetry,
    telemetryVisible,
    children,
  }: {
    below?: ReactNode;
    composer?: ReactNode;
    telemetry?: ReactNode;
    telemetryVisible?: boolean;
    children?: ReactNode;
  }) => {
    desktop.lastSessionScreen = {
      telemetryVisible,
      hasTelemetry: telemetry != null,
    };
    return (
      <>
        <header>{below}</header>
        {composer}
        {telemetry}
        {children}
      </>
    );
  },
}));
vi.mock("@/features/sessions/SessionsPage", () => ({
  SessionsPage: (props: { active?: boolean; isChats?: boolean; worktree?: unknown }) => {
    desktop.lastSessionsPage = props;
    return null;
  },
}));
vi.mock("@/features/sessions/SessionToolbar", () => ({
  SessionTitle: (props: {
    title?: string;
    subtitle?: string;
    diffTotals?: { additions: number; deletions: number } | null;
    onClose?: () => void;
  }) => {
    desktop.lastTitle = props;
    return null;
  },
  SessionToolbar: (props: {
    hideChanges?: boolean;
    additions?: number;
    deletions?: number;
    diffSummary?: string;
    childAgent?: {
      name: string;
      leadTitle: string;
      onBackToLead: () => void;
    };
  }) => {
    desktop.lastToolbar = props;
    return null;
  },
}));
vi.mock("@/features/sessions/Transcript", () => ({
  Transcript: (props: { liveSpeed?: LiveSpeedInfo | null }) => {
    desktop.lastTranscript = props;
    return null;
  },
  TranscriptLoading: () => null,
}));
vi.mock("@/features/workspace/ProjectPages", () => ({
  useProjectPages: (key: string, active?: boolean, isChats?: boolean) => {
    desktop.useProjectPages(key, active, isChats);
    return {
      progress: { get: () => 0 },
      view: desktop.page,
      setView: desktop.setView,
    };
  },
  ProjectPages: ({
    chat,
    sessions,
    changes,
    isChats,
  }: {
    chat?: ReactNode;
    sessions?: ReactNode;
    changes?: ReactNode;
    isChats?: boolean;
  }) => {
    desktop.lastPages = { isChats, hasChanges: changes != null };
    return (
      <>
        {chat}
        {sessions}
        {changes}
      </>
    );
  },
  ProjectSwitch: (props: {
    isChats?: boolean;
    sessionsBadge?: number;
    sessionsUrgent?: boolean;
    changesCount?: number;
  }) => {
    desktop.lastSwitch = props;
    return <ProjectSwitchTargetProbe />;
  },
}));
function ProjectSwitchTargetProbe() {
  desktop.headerTitleTarget = use(GlassBlurTarget);
  return null;
}
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    sessions: desktop.sessions,
    agentSessions: desktop.agentSessions,
    findSession: (id: string) =>
      desktop.sessions.find((entry) => entry.id === id) ??
      desktop.agentSessions.find((entry) => entry.id === id),
    startSession: desktop.startSession,
    sendMessage: desktop.sendMessage,
    keepReviewAll: desktop.keepReviewAll,
    undoReviewAll: desktop.undoReviewAll,
    monos: ["first", "second"].map(id => ({ id, name: id, mascot: "cat", color: "blue", status: "idle" })),
  }),
  monoConversationId: (id: string) => `mono:${id}`,
  useConversation: (id: string | null) => {
    desktop.watched = id;
    return {
      busy: desktop.busy,
      approval: desktop.approval,
      question: desktop.question,
      usageLimit: desktop.usageLimit,
      sessionReview: desktop.sessionReview,
      contextUsage: desktop.contextUsage,
      cacheHit: desktop.cacheHit,
      liveSpeed: desktop.liveSpeed,
    };
  },
  useConversationTurns: () => ({ turns: [], hasOlder: false }),
}));
vi.mock("@/features/workspace/WorkspaceMenu", () => ({
  WorkspaceMenu: ({
    value,
    onChange,
  }: {
    value: Workspace;
    onChange: (value: Workspace) => void;
  }) => (
    <>
      <output data-workspace>{value.mode}</output>
      <button onClick={() => onChange({ mode: "worktree" })}>
        Header: new worktree
      </button>
      <button
        onClick={() =>
          onChange({ mode: "existing", worktree: desktop.existing })
        }
      >
        Header: existing worktree
      </button>
      <button onClick={() => onChange({ mode: "current" })}>
        Header: current checkout
      </button>
    </>
  ),
  WorkspaceLine: ({ branch }: { branch: string }) => <span>{branch}</span>,
}));
vi.mock("@/features/workspace/WorkspaceLayout", () => ({
  useSidebarExpanded: () => desktop.sidebarExpanded,
}));
// The drawer's pager and its loading cover reach native modules; here the
// drawer is shut and no screen switch is under way.
vi.mock("@/ui/ScenePager", () => ({
  useDrawerActions: () => ({
    open: vi.fn(),
    close: vi.fn(),
    closeThen: (change: () => void) => change(),
    allowSwipe: () => () => {},
  }),
  useDrawerSwipe: (active?: boolean) => desktop.useDrawerSwipe(active),
  useScenePagerBlock: () => desktop.pagerBlocked,
  useSceneSwapping: () => false,
  useSceneSwitching: () => false,
}));
vi.mock("@/ui/DitherLoading", () => ({ DitherLoading: () => null }));
vi.mock("@/features/workspace/UnreadDot", () => ({
  UnreadDot: () => null,
  useAnyUnreadMono: () => false,
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));
vi.mock("@/ui/LiquidView", async () => {
  const { createContext, use } = await import("react");
  const targetContext = createContext<unknown>(undefined);
  return {
    GlassBlurTarget: targetContext,
    LiquidView: ({
      children,
      accessibilityLabel,
      onPress,
      borderRadius,
      innerStyle,
    }: {
      children?: ReactNode;
      accessibilityLabel?: string;
      onPress?: () => void;
      borderRadius?: number;
      innerStyle?: object;
    }) => {
      desktop.headerTarget = use(targetContext);
      return (
        <button
          data-glass
          aria-label={accessibilityLabel}
          onClick={onPress}
          style={{ ...innerStyle, borderRadius }}
        >
          {children}
        </button>
      );
    },
  };
});
vi.mock("@/ui/theme", () => {
  const colors = {
    background: "#07080A",
    content: "white",
    muted: "gray",
    fill: "gray",
    caution: "#F5A524",
    signalGreen: "#18E642",
    signalCrimson: "#FF5454",
    deletions: "#FF6467",
  };
  return {
    useColors: () => colors,
    useScheme: () => "dark",
    useAccent: () => "theme",
    ACCENTS: {},
    AccentOverride: ({ children }: { children: ReactNode }) => children,
    themedStyles: (create: (value: typeof colors) => object) => () =>
      create(colors),
  };
});
vi.mock("@/ui/usePushedIn", () => ({
  usePushedIn: () => true,
  usePushStarted: () => true,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = {
  id: "project",
  name: "Monocode",
  path: "/repo",
  machine: "desktop",
  branch: "main",
  color: "blue",
  additions: 0,
  deletions: 0,
};

describe("new session composer workspace", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const render = (sessionId?: string) =>
    act(() =>
      root.render(<ProjectScreen project={project} sessionId={sessionId} />),
    );
  const button = (label: string) => {
    const found = Array.from(container.querySelectorAll("button")).find(
      (button) =>
        button.getAttribute("aria-label") === label ||
        button.textContent === label,
    );
    expect(found, label).toBeDefined();
    return found!;
  };
  const click = (label: string) => act(() => button(label).click());
  const send = () =>
    act(async () => {
      button("Send").click();
      await Promise.resolve();
    });
  beforeEach(() => {
    desktop.startSession.mockReset().mockResolvedValue("started-session");
    desktop.sendMessage.mockReset().mockResolvedValue(undefined);
    desktop.keepReviewAll.mockReset().mockResolvedValue(undefined);
    desktop.undoReviewAll.mockReset().mockResolvedValue(undefined);
    desktop.reloadChanges.mockReset();
    desktop.push.mockReset();
    desktop.replace.mockReset();
    desktop.back.mockReset();
    desktop.navigate.mockReset();
    desktop.alert.mockReset();
    desktop.setView.mockReset();
    desktop.openAfterStarting = false;
    desktop.reducedMotion = false;
    desktop.useProjectChanges.mockReset();
    desktop.useProjectWorktrees.mockReset();
    desktop.useProjectPages.mockReset();
    desktop.useDrawerSwipe.mockReset();
    desktop.sidebarExpanded = false;
    desktop.pagerBlocked = null;
    desktop.sessions = [];
    desktop.agentSessions = [];
    desktop.changesFiles = [];
    desktop.catalogHarnesses = [];
    desktop.catalogOverride = undefined;
    desktop.chosen = null;
    desktop.access = undefined;
    desktop.accounts = {};
    desktop.approval = undefined;
    desktop.question = undefined;
    desktop.lastSessionScreen = null;
    desktop.headerTitleTarget = undefined;
    desktop.lastTitle = null;
    desktop.lastToolbar = null;
    desktop.lastSwitcher = null;
    desktop.lastSwitch = null;
    desktop.lastPages = null;
    desktop.lastChangesView = null;
    desktop.lastEmptySession = null;
    desktop.lastSessionsPage = null;
    desktop.lastTelemetry = null;
    desktop.lastTelemetryPaused = null;
    desktop.lastLedge = null;
    desktop.lastTranscript = null;
    desktop.lastQuickTray = null;
    desktop.lastComposer = null;
    desktop.pairing = null;
    desktop.offline = false;
    desktop.page = "chat";
    desktop.focused = true;
    desktop.os = "ios";
    desktop.usageLimit = undefined;
    desktop.sessionReview = null;
    desktop.contextUsage = null;
    desktop.cacheHit = null;
    desktop.liveSpeed = null;
    desktop.busy = false;
    desktop.cardMounts = 0;
    desktop.telemetryMounts = 0;
    desktop.monoId = "first";
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => act(() => root.unmount()));

  const usageLimit: UsageLimitState = { token: "paused", canResume: true, canAutoResume: false, resumeAtReset: false,
    resetLabel: "Reset time unknown", limitation: "Keep desktop running" };
  it("wires usage cards into project sessions and remounts them when the session changes", () => {
    desktop.usageLimit = usageLimit;
    render("first");
    expect(container.querySelector("[data-usage-card]")?.textContent).toBe("first:paused");
    expect(desktop.watched).toBe("first");
    render("second");
    expect(container.querySelector("[data-usage-card]")?.textContent).toBe("second:paused");
    expect(desktop.cardMounts).toBe(2);
    desktop.usageLimit = undefined;
    render("second");
    expect(container.querySelector("[data-usage-card]")).toBeNull();
  });
  it("wires usage cards into Mono sessions and remounts them when the Mono changes", () => {
    desktop.usageLimit = usageLimit;
    act(() => root.render(<MonoScreen />));
    expect(container.querySelector("[data-usage-card]")?.textContent).toBe("mono:first:paused");
    expect(desktop.watched).toBe("mono:first");
    desktop.monoId = "second";
    act(() => root.render(<MonoScreen />));
    expect(container.querySelector("[data-usage-card]")?.textContent).toBe("mono:second:paused");
    expect(desktop.cardMounts).toBe(2);
  });

  it("permits posture focus only for a visible chat composer", () => {
    const active = () => container.querySelector("[data-composer]")!.getAttribute("data-active");
    render();
    expect(active()).toBe("true");
    desktop.page = "sessions";
    render();
    expect(active()).toBe("false");
    render("existing-session");
    expect(active()).toBe("true");
    desktop.focused = false;
    render("existing-session");
    expect(active()).toBe("false");
  });

  it("keeps circular Android project/settings controls after switching projects", () => {
    desktop.os = "android";
    render();
    // The drawer's button, where the project switcher was.
    for (const label of ["Projects and monos", "Settings"]) {
      expect(button(label).style.borderRadius).toBe("22px");
      expect(button(label).hasAttribute("data-glass")).toBe(true);
    }
    act(() =>
      root.render(
        <ProjectScreen
          project={{ ...project, id: "other", name: "Other" }}
          sessionId={undefined}
        />,
      ),
    );
    expect(button("Projects and monos").style.borderRadius).toBe("22px");
    expect(button("Settings").hasAttribute("data-glass")).toBe(true);
    expect(desktop.header.headerTitleAlign).toBe("center");
  });

  it("carries the page blur target into header callbacks rendered outside the screen", () => {
    desktop.os = "android";
    const target = { current: null };
    act(() =>
      root.render(
        <GlassBlurTarget value={target}>
          <ProjectScreen project={project} sessionId={undefined} />
        </GlassBlurTarget>,
      ),
    );
    const renderAvatar = desktop.header.headerLeft as () => ReactNode;
    act(() => root.render(<>{renderAvatar()}</>));
    expect(desktop.headerTarget).toBe(target);
    expect(button("Projects and monos").hasAttribute("data-glass")).toBe(true);
  });

  it("keeps Android session titles next to the back target and actions on the right", () => {
    desktop.os = "android";
    render("existing-session");
    expect(desktop.header.headerTitleAlign).toBe("left");
    expect(desktop.header.headerBackVisible).toBe(false);
    expect(desktop.header.headerTitle).toBeTypeOf("function");
    expect(desktop.header.headerRight).toBeTypeOf("function");
  });

  it("switches to a new worktree from the composer and sends that choice", async () => {
    render();
    click("Current checkout");
    expect(button("New worktree")).toBeDefined();
    expect(container.querySelector("[data-workspace]")?.textContent).toBe(
      "worktree",
    );
    expect(desktop.startSession).not.toHaveBeenCalled();
    await send();
    expect(desktop.startSession).toHaveBeenCalledWith(
      project.id,
      "Build the app",
      { workspaceMode: "worktree" },
      [],
    );
  });

  it("reflects the header choice and can switch back to the checkout before sending", async () => {
    render();
    click("Header: new worktree");
    click("New worktree");
    expect(container.querySelector("[data-workspace]")?.textContent).toBe(
      "current",
    );
    await send();
    expect(desktop.startSession).toHaveBeenCalledWith(
      project.id,
      "Build the app",
      {},
      [],
    );
  });

  it("keeps an existing worktree chosen in the header and sends its exact path", async () => {
    render();
    click("Header: existing worktree");
    expect(container.querySelector("[data-composer]")?.textContent).toContain(
      desktop.existing.name,
    );
    expect(
      container.querySelector('[aria-label="Current checkout"]'),
    ).toBeNull();
    await send();
    expect(desktop.startSession).toHaveBeenCalledWith(
      project.id,
      "Build the app",
      { worktreePath: desktop.existing.path },
      [],
    );
    click("Header: current checkout");
    expect(button("Current checkout")).toBeDefined();
  });

  it("offers the toggle only for new drafts and disables it while offline", async () => {
    desktop.offline = true;
    render();
    expect(button("Current checkout").disabled).toBe(true);
    click("Current checkout");
    expect(container.querySelector('[aria-label="New worktree"]')).toBeNull();
    desktop.offline = false;
    desktop.page = "chat";
    desktop.focused = true;
    render("existing-session");
    expect(
      container.querySelector('[aria-label="Current checkout"]'),
    ).toBeNull();
    expect(container.querySelector('[aria-label="New worktree"]')).toBeNull();
    await send();
    expect(desktop.sendMessage).toHaveBeenCalledWith(
      "existing-session",
      "Build the app",
      [],
    );
    expect(desktop.startSession).not.toHaveBeenCalled();
  });

  it("renders a clean git-free Chats experience with no sub-header menu, no worktree toggle, no git RPCs, and hidden Changes", async () => {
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
    desktop.pairing = { desktop: { name: "devbox", fingerprint: "fp-devbox" } };
    desktop.os = "android";

    act(() =>
      root.render(<ProjectScreen project={chatsProject} sessionId={undefined} />),
    );

    // Header: consistent sidebar icon button on left, ProjectSwitch receives isChats=true, sub-header is empty (no WorkspaceMenu or host selector).
    expect(button("Projects and monos").querySelector('[data-icon="sidebar"]')).not.toBeNull();
    expect(button("Projects and monos").querySelector('[data-icon="chat"]')).toBeNull();
    expect(desktop.lastSwitch?.isChats).toBe(true);
    expect(desktop.lastSessionsPage?.isChats).toBe(true);
    expect(desktop.lastSessionsPage?.worktree).toBeUndefined();
    expect(container.querySelector("header")?.textContent).toBe("");
    expect(container.querySelector("[data-workspace]")).toBeNull();

    // Composer: no worktree toggle, clean context & host label.
    expect(container.querySelector('[aria-label="Current checkout"]')).toBeNull();
    const composer = container.querySelector<HTMLElement>("[data-composer]")!;
    expect(composer.dataset.context).toBe("Chats");
    expect(composer.dataset.branch).toBe("~ · devbox");

    // Zero git RPCs enabled for Chats.
    expect(desktop.useProjectWorktrees).toHaveBeenLastCalledWith("~", false);
    expect(desktop.useProjectChanges).toHaveBeenLastCalledWith("~", false, undefined);

    // Starting a chat never sends workspaceMode or worktreePath.
    await send();
    expect(desktop.startSession).toHaveBeenCalledWith(
      "~",
      "Build the app",
      {},
      [],
    );

    // Active chat screen: hides Changes in SessionToolbar, shows Chats · host subtitle, and omits WorkspaceLine.
    act(() =>
      root.render(<ProjectScreen project={chatsProject} sessionId="chat-1" />),
    );
    expect(desktop.lastToolbar?.hideChanges).toBe(true);
    expect(desktop.lastTitle?.subtitle).toBe("Chats · devbox");
    expect(desktop.useProjectWorktrees).toHaveBeenLastCalledWith("~", false);
    expect(desktop.useProjectChanges).toHaveBeenLastCalledWith("~", false, undefined);
  });

  it("mounts 3-page ChangesView with ProjectSwitch badges, drawer status dot states, and EmptySession inView for git projects while keeping Chats 2-page", () => {
    desktop.os = "android";
    desktop.changesFiles = [
      { relative: "src/app.ts", status: "modified", additions: 24, deletions: 6, lines: [] },
      { relative: "src/ui.ts", status: "added", additions: 10, deletions: 0, lines: [] },
    ];
    desktop.sessions = [
      {
        id: "s-blocked",
        projectId: project.id,
        title: "Fix auth",
        harness: "claude",
        model: "claude:opus",
        branch: "main",
        updatedAt: 200,
        waiting: "approval",
      },
      {
        id: "s-other",
        projectId: "other-project",
        title: "Other repo",
        harness: "codex",
        model: "codex:gpt",
        branch: "main",
        updatedAt: 300,
        waiting: "question",
      },
    ];

    // Page 0 (Home): 3-page git project, amber drawer status dot, urgent Sessions badge, Changes count, EmptySession inView=true.
    render();
    expect(desktop.useProjectPages).toHaveBeenLastCalledWith(project.id, true, false);
    expect(desktop.lastPages).toEqual({ isChats: false, hasChanges: true });
    expect(desktop.lastSwitch?.isChats).toBe(false);
    expect(desktop.lastSwitch?.sessionsBadge).toBe(1);
    expect(desktop.lastSwitch?.sessionsUrgent).toBe(true);
    expect(desktop.lastSwitch?.changesCount).toBe(2);
    expect(desktop.lastEmptySession?.inView).toBe(true);
    expect(desktop.lastChangesView?.active).toBe(false);
    expect(desktop.lastChangesView?.files).toHaveLength(2);
    const dot = container.querySelector<HTMLElement>('[data-testid="drawer-status-dot"]');
    expect(dot).not.toBeNull();
    expect(dot?.style.backgroundColor).toBe("#F5A524");

    // Page 2 (Changes): ChangesView becomes active, EmptySession pauses AsciiField (inView=false).
    desktop.page = "changes";
    render();
    expect(desktop.lastChangesView?.active).toBe(true);
    expect(desktop.lastEmptySession?.inView).toBe(false);

    // Healthy connected state turns drawer status dot emerald.
    desktop.sessions = [];
    render();
    expect(
      container.querySelector<HTMLElement>('[data-testid="drawer-status-dot"]')?.style
        .backgroundColor,
    ).toBe("#18E642");
    expect(desktop.lastSwitch?.sessionsBadge).toBeUndefined();
    expect(desktop.lastSwitch?.sessionsUrgent).toBe(false);

    // Offline state turns drawer status dot crimson.
    desktop.offline = true;
    render();
    expect(
      container.querySelector<HTMLElement>('[data-testid="drawer-status-dot"]')?.style
        .backgroundColor,
    ).toBe("#FF5454");

    // Chats (~) stays strictly 2-page with no ChangesView and no changesCount.
    desktop.offline = false;
    desktop.page = "chat";
    const chatsProject: Project = {
      id: "~",
      name: "Chats",
      path: "~",
      machine: "devbox",
      branch: "",
      color: "#4c9ef5",
      isChats: true,
      additions: 0,
      deletions: 0,
    };
    act(() => root.render(<ProjectScreen project={chatsProject} sessionId={undefined} />));
    expect(desktop.useProjectPages).toHaveBeenLastCalledWith("~", true, true);
    expect(desktop.lastPages).toEqual({ isChats: true, hasChanges: false });
    expect(desktop.lastSwitch?.changesCount).toBeUndefined();
    expect(container.querySelector("[data-changes-view]")).toBeNull();
  });

  it("mounts Layer 4 FloatingTelemetryPill on workspace screens, routes 1-tap usage portal and blocked triage, and unmounts in sessions", () => {
    desktop.catalogHarnesses = [
      { id: "codex", label: "Codex" },
      { id: "claude", label: "Claude" },
      { id: "cursor", label: "Cursor" },
      { id: "antigravity", label: "Antigravity" },
      { id: "fx", label: "FX" },
    ];
    desktop.sessions = [
      {
        id: "sess-question",
        projectId: project.id,
        title: "Migrate schema",
        harness: "claude",
        model: "claude:opus",
        branch: "main",
        updatedAt: 500,
        waiting: "question",
      },
      {
        id: "lead-1",
        projectId: project.id,
        title: "Ship billing",
        harness: "codex",
        model: "codex:gpt",
        branch: "main",
        updatedAt: 400,
        orchestration: {
          enabled: true,
          live: true,
          runningCount: 1,
          blockedCount: 2,
          failedCount: 0,
          agents: [
            {
              sessionId: "agent-1",
              name: "builder-agent",
              title: "Builder",
              harness: "codex",
              status: "blocked",
              waiting: "approval",
              updatedAt: 600,
            },
            {
              name: "pending-agent",
              title: "Pending",
              harness: "claude",
              status: "blocked",
              waiting: "question",
              updatedAt: 300,
            },
          ],
        },
      },
      {
        id: "sess-live",
        projectId: project.id,
        title: "Refactor API",
        harness: "codex",
        model: "codex:gpt",
        branch: "main",
        updatedAt: 450,
        busy: true,
      },
    ];

    render();
    expect(container.querySelector("[data-telemetry-pill]")).not.toBeNull();
    expect(desktop.lastTelemetry?.projectId).toBe(project.id);
    expect(desktop.lastTelemetry?.providers).toEqual(["codex", "claude", "antigravity"]);
    expect(desktop.lastTelemetry?.activeRunsCount).toBe(1);
    expect(desktop.lastTelemetry?.showActiveRunSlide).toBe(false);

    // Blocked items sorted urgently: approval before question (newest first).
    expect(desktop.lastTelemetry?.blockedItems?.map((item) => item.name)).toEqual([
      "builder-agent",
      "Migrate schema",
      "pending-agent",
    ]);

    // 1-tap usage portal routes to /models with expandUsage="1" and usageProvider.
    act(() => desktop.lastTelemetry?.onOpenUsageDeck?.("codex"));
    expect(desktop.push).toHaveBeenCalledWith({
      pathname: "/models",
      params: {
        projectId: project.id,
        expandUsage: "1",
        usageProvider: "codex",
      },
    });

    // Tapping blocked child agent with sessionId + leadId opens child route with leadId.
    const [blockedChild, blockedDirect, blockedLeadOnly] =
      desktop.lastTelemetry!.blockedItems!;
    act(() => desktop.lastTelemetry?.onPressBlocked?.(blockedChild));
    expect(desktop.push).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: project.id, sessionId: "agent-1", leadId: "lead-1" },
    });

    // Tapping directly blocked session jumps straight to session route.
    act(() => desktop.lastTelemetry?.onPressBlocked?.(blockedDirect));
    expect(desktop.push).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: project.id, sessionId: "sess-question" },
    });

    // Tapping blocked child agent without direct sessionId opens lead with openAgents="1".
    act(() => desktop.lastTelemetry?.onPressBlocked?.(blockedLeadOnly));
    expect(desktop.push).toHaveBeenCalledWith({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: project.id, sessionId: "lead-1", openAgents: "1" },
    });

    // On Sessions/Changes pages, Priority 2 active run slide activates and navigates to Sessions.
    desktop.page = "changes";
    render();
    expect(desktop.lastTelemetry?.showActiveRunSlide).toBe(true);
    act(() => desktop.lastTelemetry?.onPressActiveRuns?.());
    expect(desktop.setView).toHaveBeenCalledWith("sessions");

    // Offline tap opens Settings diagnostics.
    act(() => desktop.lastTelemetry?.onPressOffline?.());
    expect(desktop.push).toHaveBeenCalledWith({
      pathname: "/settings",
      params: { projectId: project.id },
    });

    // Active sessions unmount Layer 4 FloatingTelemetryPill.
    render("sess-live");
    expect(container.querySelector("[data-telemetry-pill]")).toBeNull();
  });

  it("wires active session diffTotals, ComposerLedge (sessionReview + older-host fallback + review actions), and Transcript liveSpeed", async () => {
    const fileA: ChangedFile = {
      relative: "src/foo.ts",
      status: "modified",
      additions: 14,
      deletions: 4,
      lines: [],
    };
    desktop.changesFiles = [fileA];
    desktop.contextUsage = { used: 292_000, window: 1_000_000 };
    desktop.cacheHit = { latestPct: 94, sessionPct: 68, ttlSeconds: 240 };
    desktop.liveSpeed = { rate: 84.2, state: "writing" };

    // Older host (no conversation.sessionReview): falls back to read-only project changes.
    render("sess-1");
    expect(desktop.lastTitle?.diffTotals).toEqual({ additions: 14, deletions: 4 });
    expect(desktop.lastToolbar?.additions).toBe(14);
    expect(desktop.lastToolbar?.deletions).toBe(4);
    expect(desktop.lastTranscript?.liveSpeed).toEqual({ rate: 84.2, state: "writing" });
    expect(desktop.lastLedge?.contextUsage).toEqual({ used: 292_000, window: 1_000_000 });
    expect(desktop.lastLedge?.cacheHit).toEqual({ latestPct: 94, sessionPct: 68, ttlSeconds: 240 });
    expect(desktop.lastLedge?.review).toEqual({
      files: [fileA],
      additions: 14,
      deletions: 4,
      canKeepAll: false,
      canUndoAll: false,
    });
    expect(desktop.lastLedge?.onKeepAllChanges).toBeUndefined();
    expect(desktop.lastLedge?.onUndoAllChanges).toBeUndefined();

    // Tapping a file in ChangesShelf stores diff and routes to /diff.
    act(() => desktop.lastLedge?.onOpenChangedFile?.(fileA));
    const diffCall = desktop.push.mock.calls.at(-1)?.[0] as {
      pathname: string;
      params: { id: string };
    };
    expect(diffCall.pathname).toBe("/diff");
    expect(shownDiff(diffCall.params.id)).toBe(fileA);

    // Tapping Review navigates to /changes.
    act(() => desktop.lastLedge?.onReviewChanges?.());
    expect(desktop.push).toHaveBeenLastCalledWith({
      pathname: "/changes",
      params: { projectId: project.id },
    });

    // Newer host (with conversation.sessionReview): enables Keep All & Undo All with error handling.
    desktop.sessionReview = {
      files: [fileA],
      additions: 14,
      deletions: 4,
      canKeepAll: true,
      canUndoAll: true,
    };
    render("sess-1");
    expect(desktop.lastLedge?.review).toBe(desktop.sessionReview);
    expect(desktop.lastLedge?.onKeepAllChanges).toBeTypeOf("function");
    expect(desktop.lastLedge?.onUndoAllChanges).toBeTypeOf("function");

    await act(async () => {
      await desktop.lastLedge?.onKeepAllChanges?.();
    });
    expect(desktop.keepReviewAll).toHaveBeenCalledWith("sess-1");
    expect(desktop.reloadChanges).toHaveBeenCalledTimes(1);

    desktop.undoReviewAll.mockRejectedValueOnce(new Error("dirty index"));
    await act(async () => {
      await desktop.lastLedge?.onUndoAllChanges?.();
    });
    expect(desktop.undoReviewAll).toHaveBeenCalledWith("sess-1");
    expect(desktop.alert).toHaveBeenCalledWith("Could not undo changes", "dirty index");
  });

  it("coordinates dynamic telemetryVisible clearance, usageSupported gating, selectedAccounts, providerModels, and pagerBlocked", () => {
    const pagerBlock = { get: () => false, set: vi.fn() };
    desktop.pagerBlocked = pagerBlock;

    // 1) Loading catalog (null): usageSupported=false, telemetryVisible starts false.
    render();
    expect(desktop.lastTelemetry?.usageSupported).toBe(false);
    expect(desktop.lastTelemetry?.pagerBlocked).toBe(pagerBlock);
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(false);

    // FloatingTelemetryPill visibility reports propagate to SessionScreen.
    act(() => desktop.lastTelemetry?.onVisibleChange?.(true));
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(true);
    act(() => desktop.lastTelemetry?.onVisibleChange?.(false));
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(false);

    // 2) Older host catalog without accounts or usage: true -> usageSupported stays false.
    desktop.catalogOverride = {
      harnesses: [{ id: "codex", label: "Codex" }],
      models: [],
      runtimeModes: [],
    };
    render();
    expect(desktop.lastTelemetry?.usageSupported).toBe(false);

    // 3) Modern host with accounts/usage + selectedAccounts merge + providerModels.
    desktop.catalogOverride = {
      harnesses: [
        { id: "codex", label: "Codex" },
        { id: "pi", label: "Pi" },
      ],
      models: [],
      runtimeModes: [],
      usage: true,
      selectedAccounts: { claude: "acct-cat-claude", codex: "acct-cat-codex" },
      current: {
        harness: "codex",
        model: "gpt-5.4",
        modelSettings: {},
        runtimeMode: "supervised",
      },
    };
    desktop.accounts = { codex: "acct-picked-codex" };
    desktop.chosen = {
      pick: { harness: "pi", model: "pi/openai/gpt-5", modelSettings: {} },
      name: "Pi GPT-5",
    };
    render();
    expect(desktop.lastTelemetry?.usageSupported).toBe(true);
    expect(desktop.lastTelemetry?.selectedAccounts).toEqual({
      claude: "acct-cat-claude",
      codex: "acct-picked-codex",
    });
    expect(desktop.lastTelemetry?.providerModels).toEqual({
      codex: "gpt-5.4",
      pi: "pi/openai/gpt-5",
    });

    // Entering a session resets telemetryVisible to false cleanly.
    act(() => desktop.lastTelemetry?.onVisibleChange?.(true));
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(true);
    render("sess-reset");
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(false);
    expect(desktop.lastSessionScreen?.hasTelemetry).toBe(false);
  });

  it("keys FloatingTelemetryPill by project.id and preserves telemetryVisible across in-place project switches", () => {
    const chatsProject: Project = {
      id: "~",
      name: "Chats",
      path: "~",
      machine: "desktop",
      branch: "",
      color: "#4c9ef5",
      isChats: true,
      additions: 0,
      deletions: 0,
    };

    render();
    expect(desktop.telemetryMounts).toBe(1);
    expect(
      container.querySelector("[data-telemetry-pill]")?.getAttribute("data-mount"),
    ).toBe("1");

    // Pill reports visible on the initial project.
    act(() => desktop.lastTelemetry?.onVisibleChange?.(true));
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(true);

    // Switching projects in place remounts FloatingTelemetryPill via key={project.id}
    // without blindly clobbering telemetryVisible to false.
    act(() =>
      root.render(<ProjectScreen project={chatsProject} sessionId={undefined} />),
    );
    expect(desktop.telemetryMounts).toBe(2);
    expect(
      container.querySelector("[data-telemetry-pill]")?.getAttribute("data-mount"),
    ).toBe("2");
    expect(desktop.lastTelemetry?.projectId).toBe("~");
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(true);

    // If the new project's pill reports hidden, telemetryVisible updates to false.
    act(() => desktop.lastTelemetry?.onVisibleChange?.(false));
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(false);

    // Switching back remounts again and allows visibility to return to true.
    render();
    expect(desktop.telemetryMounts).toBe(3);
    act(() => desktop.lastTelemetry?.onVisibleChange?.(true));
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(true);

    // Entering a session still resets telemetryVisible to false and unmounts the pill.
    render("sess-1");
    expect(desktop.lastSessionScreen?.telemetryVisible).toBe(false);
    expect(desktop.lastSessionScreen?.hasTelemetry).toBe(false);
    expect(container.querySelector("[data-telemetry-pill]")).toBeNull();
  });

  it("replaces phone drawer button with Obsidian project status chip and disables drawer swipe when iPad sidebar is expanded", () => {
    desktop.sidebarExpanded = true;
    desktop.os = "ios";
    render();
    expect(desktop.useDrawerSwipe).toHaveBeenLastCalledWith(false);
    expect(container.querySelector('[aria-label="Projects and monos"]')).toBeNull();
    const iosChip = container.querySelector<HTMLElement>('[data-testid="project-status-chip"]');
    expect(iosChip).not.toBeNull();
    expect(iosChip?.textContent).toBe("Monocode");
    const iosLabel = iosChip?.querySelector("span");
    expect(iosLabel?.getAttribute("data-max-font")).toBe("1.35");
    expect(iosLabel?.getAttribute("data-lines")).toBe("1");
    expect(
      iosChip?.querySelector<HTMLElement>('[data-testid="project-status-dot"]')?.style
        .backgroundColor,
    ).toBe("#18E642");

    // Android renders the same project status chip in headerLeft and uses "Chats (~)" for Chats.
    desktop.os = "android";
    desktop.offline = true;
    const chatsProject: Project = {
      id: "~",
      name: "Chats",
      path: "~",
      machine: "devbox",
      branch: "",
      color: "#4c9ef5",
      isChats: true,
      additions: 0,
      deletions: 0,
    };
    act(() => root.render(<ProjectScreen project={chatsProject} sessionId={undefined} />));
    expect(container.querySelector('[aria-label="Projects and monos"]')).toBeNull();
    const androidChip = container.querySelector<HTMLElement>('[data-testid="project-status-chip"]');
    expect(androidChip?.textContent).toBe("Chats (~)");
    expect(
      androidChip?.querySelector<HTMLElement>('[data-testid="project-status-dot"]')?.style
        .backgroundColor,
    ).toBe("#FF5454");
  });

  it("preempts quickModels and slash ledges when a blocking card appears and guards long-press", () => {
    render("sess-1");
    act(() => desktop.lastComposer?.onModelLongPress?.());
    expect(desktop.lastQuickTray?.visible).toBe(true);
    expect(desktop.lastLedge?.activeLedge).toBe("quickModels");

    // Approval card arrives -> immediately preempts quickModels.
    desktop.approval = { requestId: 1, title: "Approve tool" };
    render("sess-1");
    expect(desktop.lastQuickTray?.visible).toBe(false);
    expect(desktop.lastLedge?.activeLedge).toBe("none");

    // Long-press while blocked is ignored.
    act(() => desktop.lastComposer?.onModelLongPress?.());
    expect(desktop.lastQuickTray?.visible).toBe(false);
    expect(desktop.lastLedge?.activeLedge).toBe("none");

    // Blocking card clears -> slash ledge can open, then question card preempts it.
    desktop.approval = undefined;
    render("sess-1");
    act(() => desktop.lastLedge?.onActiveLedgeChange?.("slash"));
    expect(desktop.lastLedge?.activeLedge).toBe("slash");

    desktop.question = {
      requestId: 2,
      questions: [
        {
          id: "q1",
          prompt: "Continue?",
          options: [],
          multiSelect: false,
          allowCustom: false,
        },
      ],
    };
    render("sess-1");
    expect(desktop.lastLedge?.activeLedge).toBe("none");
  });

  it("wires compact accessLabel and onAccessPress into Composer and omits them for fx", () => {
    const cases: [RuntimeMode, string, boolean][] = [
      ["supervised", "Supervised", false],
      ["auto-accept-edits", "Auto-edit", false],
      ["auto", "Auto", false],
      ["full-access", "Full", true],
    ];
    for (const [mode, expectedLabel, expectedFull] of cases) {
      desktop.access = mode;
      desktop.chosen = {
        pick: { harness: "claude", model: "claude:opus", modelSettings: {} },
        name: "Opus",
      };
      render();
      expect(desktop.lastComposer?.accessLabel).toBe(expectedLabel);
      expect(desktop.lastComposer?.fullAccess).toBe(expectedFull);
      expect(desktop.lastComposer?.onAccessPress).toBeTypeOf("function");
    }

    act(() => desktop.lastComposer?.onAccessPress?.());
    expect(desktop.push).toHaveBeenCalledWith({
      pathname: "/models",
      params: { projectId: project.id },
    });

    // FX harness omits accessLabel and onAccessPress.
    desktop.access = "full-access";
    desktop.chosen = {
      pick: { harness: "fx", model: "fx:default", modelSettings: {} },
      name: "FX",
    };
    render();
    expect(desktop.lastComposer?.accessLabel).toBeUndefined();
    expect(desktop.lastComposer?.onAccessPress).toBeUndefined();
    expect(desktop.lastComposer?.fullAccess).toBe(false);
  });

  it("wraps Android headerTitle ProjectSwitch in GlassBlurTarget", () => {
    desktop.os = "android";
    const target = { current: null };
    act(() =>
      root.render(
        <GlassBlurTarget value={target}>
          <ProjectScreen project={project} sessionId={undefined} />
        </GlassBlurTarget>,
      ),
    );
    const renderTitle = desktop.header.headerTitle as () => ReactNode;
    desktop.headerTitleTarget = undefined;
    act(() => root.render(<>{renderTitle()}</>));
    expect(desktop.headerTitleTarget).toBe(target);
  });
  it("pauses SessionsPage and FloatingTelemetryPill animations when ProjectScreen loses focus", () => {
    desktop.page = "sessions";
    desktop.focused = true;
    render();
    expect(desktop.lastSessionsPage?.active).toBe(true);
    expect(desktop.lastTelemetryPaused).toBe(false);

    desktop.focused = false;
    render();
    expect(desktop.lastSessionsPage?.active).toBe(false);
    expect(desktop.lastTelemetryPaused).toBe(true);
  });

  it("shows optimistic starting preview on EmptySession for new sessions, worktrees, and chats, keeps it until focus returns, and clears on error", async () => {
    vi.useFakeTimers();
    try {
      desktop.openAfterStarting = true;
      let resolveStart!: (id: string) => void;
      desktop.startSession.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveStart = resolve;
          }),
      );

      render();
      expect(desktop.lastEmptySession?.starting).toBeNull();

      let startPromise!: Promise<void>;
      act(() => {
        startPromise = desktop.lastComposer!.onSend!("Ship the fix", [
          { uri: "file:///a.png" },
        ]);
      });

      // Immediately previews user message + attachment count with calm status label.
      expect(desktop.lastEmptySession?.starting).toEqual({
        text: "Ship the fix",
        attachmentsCount: 1,
        label: "Starting session…",
      });

      // Resolve RPC early -> brief 180ms floor holds push so local starts never strobe.
      await act(async () => {
        resolveStart("sess-new");
        await Promise.resolve();
      });
      expect(desktop.push).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(180);
        await startPromise;
      });
      expect(desktop.push).toHaveBeenCalledWith({
        pathname: "/project/[projectId]/session/[sessionId]",
        params: { projectId: project.id, sessionId: "sess-new" },
      });

      // Keeps starting preview visible while sliding away (focused -> false).
      desktop.focused = false;
      render();
      expect(desktop.lastEmptySession?.starting).toEqual({
        text: "Ship the fix",
        attachmentsCount: 1,
        label: "Starting session…",
      });

      // Clears cleanly when navigating back (focused false -> true).
      desktop.focused = true;
      render();
      expect(desktop.lastEmptySession?.starting).toBeNull();

      // Worktree mode uses "Creating worktree…", and errors immediately clear starting preview.
      click("Current checkout");
      let rejectWorktree!: (reason: Error) => void;
      desktop.startSession.mockImplementationOnce(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectWorktree = reject;
          }),
      );
      let failedPromise!: Promise<void>;
      act(() => {
        failedPromise = desktop.lastComposer!.onSend!("Try worktree", []);
      });
      expect(desktop.lastEmptySession?.starting).toEqual({
        text: "Try worktree",
        attachmentsCount: 0,
        label: "Creating worktree…",
      });
      let caughtError: unknown;
      await act(async () => {
        rejectWorktree(new Error("worktree failed"));
        try {
          await failedPromise;
        } catch (reason) {
          caughtError = reason;
        }
      });
      expect(caughtError).toBeInstanceOf(Error);
      expect((caughtError as Error).message).toBe("worktree failed");
      expect(desktop.lastEmptySession?.starting).toBeNull();

      // Chats project uses "Starting chat…" and reducedMotion skips the 180ms floor.
      desktop.reducedMotion = true;
      const chatsProject: Project = {
        id: "~",
        name: "Chats",
        path: "~",
        machine: "desktop",
        branch: "",
        color: "#4c9ef5",
        isChats: true,
        additions: 0,
        deletions: 0,
      };
      act(() =>
        root.render(<ProjectScreen project={chatsProject} sessionId={undefined} />),
      );
      let resolveChat!: (id: string) => void;
      desktop.startSession.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveChat = resolve;
          }),
      );
      let chatPromise!: Promise<void>;
      act(() => {
        chatPromise = desktop.lastComposer!.onSend!("Quick question", []);
      });
      expect(desktop.lastEmptySession?.starting).toEqual({
        text: "Quick question",
        attachmentsCount: 0,
        label: "Starting chat…",
      });
      await act(async () => {
        resolveChat("chat-42");
        await chatPromise;
      });
      expect(desktop.push).toHaveBeenLastCalledWith({
        pathname: "/project/[projectId]/session/[sessionId]",
        params: { projectId: "~", sessionId: "chat-42" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("dismisses back to lead and switches siblings inside the /session sheet when rendered as a child agent modal", () => {
    desktop.sessions = [
      {
        id: "lead-1",
        projectId: project.id,
        title: "Ship billing",
        harness: "codex",
        model: "codex:gpt",
        branch: "main",
        updatedAt: 500,
        orchestration: {
          enabled: true,
          live: true,
          runningCount: 2,
          blockedCount: 0,
          failedCount: 0,
          agents: [
            {
              sessionId: "agent-1",
              name: "builder",
              title: "Builder",
              harness: "codex",
              status: "running",
            },
            {
              sessionId: "agent-2",
              name: "verifier",
              title: "Verifier",
              harness: "claude",
              status: "running",
            },
          ],
        },
      },
    ];

    act(() =>
      root.render(
        <ProjectScreen
          project={project}
          sessionId="agent-1"
          leadId="lead-1"
          sheet
          title="builder"
        />,
      ),
    );

    // Preserves the threaded roster title immediately on frame 1 even before conversation.agentOf loads.
    expect(desktop.lastTitle?.title).toBe("builder");
    expect(desktop.lastToolbar?.childAgent?.name).toBe("builder");

    // Returning to lead from either the toolbar menu or switcher dismisses the sheet via router.back().
    act(() => desktop.lastToolbar?.childAgent?.onBackToLead());
    expect(desktop.back).toHaveBeenCalledTimes(1);
    expect(desktop.navigate).not.toHaveBeenCalled();
    expect(desktop.push).not.toHaveBeenCalled();

    act(() => desktop.lastSwitcher?.onBackToLead?.());
    expect(desktop.back).toHaveBeenCalledTimes(2);

    // Title close button also dismisses the sheet.
    act(() => desktop.lastTitle?.onClose?.());
    expect(desktop.back).toHaveBeenCalledTimes(3);

    // Switching siblings replaces inside the /session modal sheet preserving leadId and sibling title.
    act(() => desktop.lastSwitcher?.onSelectSibling?.("agent-2"));
    expect(desktop.replace).toHaveBeenCalledWith({
      pathname: "/session",
      params: {
        projectId: project.id,
        sessionId: "agent-2",
        leadId: "lead-1",
        title: "verifier",
      },
    });
  });

  it("wires Composer context meter toggle (hiding duplicate ledge trigger) and opens individual ledge agent chips in /session modal sheet", () => {
    desktop.contextUsage = { used: 320_000, window: 1_000_000 };
    desktop.cacheHit = { latestPct: 84, sessionPct: 79, ttlSeconds: 240 };

    // On a new session, Composer receives no context meter or context toggle.
    render();
    expect(desktop.lastComposer?.contextUsage).toBeNull();
    expect(desktop.lastComposer?.onContextPress).toBeUndefined();

    // On an active session, Composer receives contextUsage/cacheHit/onContextPress and ComposerLedge hides its duplicate trigger.
    render("lead-9");
    expect(desktop.lastLedge?.hideContextTrigger).toBe(true);
    expect(desktop.lastComposer?.contextUsage).toEqual({
      used: 320_000,
      window: 1_000_000,
    });
    expect(desktop.lastComposer?.cacheHit).toEqual({
      latestPct: 84,
      sessionPct: 79,
      ttlSeconds: 240,
    });
    expect(desktop.lastComposer?.contextOpen).toBe(false);
    expect(desktop.lastLedge?.activeLedge).toBe("none");

    act(() => desktop.lastComposer?.onContextPress?.());
    expect(desktop.lastComposer?.contextOpen).toBe(true);
    expect(desktop.lastLedge?.activeLedge).toBe("context");

    act(() => desktop.lastComposer?.onContextPress?.());
    expect(desktop.lastComposer?.contextOpen).toBe(false);
    expect(desktop.lastLedge?.activeLedge).toBe("none");

    // Tapping an agent chip with sessionId pushes the /session pop-up sheet with leadId and title without opening AgentsDock.
    act(() =>
      desktop.lastLedge?.onOpenAgentSheet?.({
        sessionId: "worker-7",
        name: "mobile-c",
        title: "Fix composer",
        harness: "antigravity",
        status: "running",
      }),
    );
    expect(desktop.push).toHaveBeenLastCalledWith({
      pathname: "/session",
      params: {
        projectId: project.id,
        sessionId: "worker-7",
        leadId: "lead-9",
        title: "mobile-c",
      },
    });
    expect(desktop.lastLedge?.activeLedge).toBe("none");

    // Blocking approval card suppresses onContextPress while active.
    desktop.approval = {
      requestId: 1,
      title: "Approve tool",
    };
    render("lead-9");
    expect(desktop.lastComposer?.onContextPress).toBeUndefined();
  });
});
