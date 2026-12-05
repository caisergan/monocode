import { ChangesView } from "@/features/changes/ChangesView";
import { keepDiff } from "@/features/changes/shownDiffs";
import { UsageLimitCard } from "@/features/sessions/UsageLimitCard";
import { router, Stack, useIsFocused } from "expo-router";
import {
  ConnectionNotice,
  ReconnectingStatus,
  useOffline,
} from "@/features/connection/ConnectionNotice";
import { useConnection } from "@/features/connection/ConnectionProvider";
import { hasNativeTranscript } from "@/features/connection/nativeLink";
import { useProjectChanges } from "@/features/connection/useProjectChanges";
import { useProjectWorktrees } from "@/features/connection/useProjectWorktrees";
import {
  agentsRoute,
  sessionRoute,
  sessionSheetRoute,
} from "@/features/workspace/routing";
import {
  isChatsProject,
  type ChangedFile,
  type Harness,
  type LiveSpeedInfo,
  type Project,
  type SessionReview,
  type SessionSummary,
} from "@/features/workspace/types";
import { use, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Alert, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  useDerivedValue,
  useReducedMotion,
  type SharedValue,
} from "react-native-reanimated";

import { useEmptyBackground } from "@/features/background/useEmptyBackground";
import { DEFAULT_ACCESS } from "@/features/models/access";
import {
  effortLabel,
  effortSetting,
  effortWarmTone,
  fastSetting,
  settingValue,
} from "@/features/models/modelChoice";
import type { RuntimeMode } from "@/features/models/types";
import {
  FloatingTelemetryPill,
  type BlockedTelemetryItem,
} from "@/features/models/FloatingTelemetryPill";
import { QuickModelTray } from "@/features/models/QuickModelTray";
import {
  useForgetChoiceOnLeave,
  useSessionChoice,
} from "@/features/models/sessionChoice";
import { reportsProviderUsage } from "@/features/models/useAccountUsage";
import { useModelCatalog } from "@/features/models/useModelCatalog";
import { useOpenSessionAfterStarting } from "@/features/settings/newSessions";
import type { Attachment } from "@/features/sessions/attachments";
import { Composer } from "@/features/sessions/Composer";
import {
  ComposerLedge,
  type ActiveLedge,
} from "@/features/sessions/ComposerLedge";
import {
  agentNeedsYou,
  agentStatusLabel,
  isLeadOrchestrated,
  isSessionLive,
  sessionNeedsYou,
} from "@/features/sessions/agents";
import { AgentsDock } from "@/features/sessions/AgentsDock";
import { ApprovalCard } from "@/features/sessions/ApprovalCard";
import type { DelegatedBriefContext } from "@/features/sessions/DelegatedBriefCard";
import { QuestionCard } from "@/features/sessions/QuestionCard";
import { SiblingSwitcherMenu } from "@/features/sessions/SiblingSwitcherMenu";
import {
  EmptySession,
  type StartingSessionPreview,
} from "@/features/sessions/EmptySession";
import {
  latestSessionError,
  useReportSessionError,
  useSessionErrorNotice,
} from "@/features/sessions/sessionError";
import { LiveSessions } from "@/features/sessions/LiveSessions";
import { NativeTranscript } from "@/features/sessions/NativeTranscript";
import { FileOpener } from "@/features/sessions/Markdown";
import {
  markStartedHere,
  markViewing,
} from "@/features/sessions/activityStore";
import { SessionContent, SessionScreen } from "@/features/sessions/SessionScreen";
import { SessionsPage } from "@/features/sessions/SessionsPage";
import {
  SessionTitle,
  SessionToolbar,
} from "@/features/sessions/SessionToolbar";
import { Transcript, TranscriptLoading } from "@/features/sessions/Transcript";
import {
  ProjectPages,
  ProjectSwitch,
  useProjectPages,
} from "@/features/workspace/ProjectPages";
import {
  useConversation,
  useConversationTurns,
  useWorkspace,
} from "@/features/workspace/WorkspaceProvider";
import {
  WorkspaceLine,
  WorkspaceMenu,
  type Workspace,
} from "@/features/workspace/WorkspaceMenu";
import { ComposerWorkspace } from "@/features/workspace/ComposerWorkspace";
import { UnreadDot, useAnyUnreadMono } from "@/features/workspace/UnreadDot";
import { useSidebarExpanded } from "@/features/workspace/WorkspaceLayout";
import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { Icon } from "@/ui/Icon";
import { androidBackHeader } from "@/ui/AndroidHeader";
import { GlassBlurTarget, LiquidView } from "@/ui/LiquidView";
import {
  useDrawerActions,
  useDrawerSwipe,
  useScenePagerBlock,
} from "@/ui/ScenePager";
import { Timed } from "@/ui/Timed";
import { useColors } from "@/ui/theme";
import { usePushedIn, usePushStarted } from "@/ui/usePushedIn";

const EMPTY_SESSIONS: SessionSummary[] = [];
const EMPTY_CHANGED_FILES: ChangedFile[] = [];

const START_PREVIEW_FLOOR_MS = 180;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const COMPACT_ACCESS_LABELS: Record<RuntimeMode, string> = {
  supervised: "Supervised",
  "auto-accept-edits": "Auto-edit",
  auto: "Auto",
  "full-access": "Full",
};

function blockedKindRank(kind?: "approval" | "question"): number {
  if (kind === "approval") return 0;
  if (kind === "question") return 1;
  return 2;
}

type RankedBlockedItem = {
  item: BlockedTelemetryItem;
  rank: number;
  updatedAt: number;
  order: number;
};

function collectProjectBlockedItems(
  projectSessions: readonly SessionSummary[],
  projectAgentSessions: readonly SessionSummary[],
  isChats: boolean,
): BlockedTelemetryItem[] {
  const ranked: RankedBlockedItem[] = [];
  const seenSessionIds = new Set<string>();
  const seenAgentIds = new Set<string>();
  let order = 0;

  for (const entry of projectSessions) {
    if (entry.waiting) {
      seenSessionIds.add(entry.id);
      ranked.push({
        item: {
          id: `session:${entry.id}`,
          name: entry.title || (isChats ? "Chat" : "Session"),
          kind: entry.waiting,
          sessionId: entry.id,
        },
        rank: blockedKindRank(entry.waiting),
        updatedAt: entry.updatedAt ?? -Infinity,
        order: order++,
      });
    }

    const orch = entry.orchestration;
    if (!orch) continue;

    let addedLeadBlockedAgent = false;
    for (const agent of orch.agents) {
      if (!agentNeedsYou(agent)) continue;
      addedLeadBlockedAgent = true;
      if (agent.sessionId) seenAgentIds.add(agent.sessionId);
      ranked.push({
        item: {
          id: agent.sessionId
            ? `agent:${agent.sessionId}`
            : `agent:${entry.id}:${agent.name}`,
          name: agent.name || agent.title || entry.title || "Agent",
          kind: agent.waiting,
          sessionId: agent.sessionId,
          leadId: entry.id,
        },
        rank: blockedKindRank(agent.waiting),
        updatedAt: agent.updatedAt ?? entry.updatedAt ?? -Infinity,
        order: order++,
      });
    }

    if (
      !addedLeadBlockedAgent &&
      (orch.blockedCount || 0) > 0 &&
      !seenSessionIds.has(entry.id)
    ) {
      ranked.push({
        item: {
          id: `lead:${entry.id}`,
          name: entry.title || "Lead session",
          leadId: entry.id,
        },
        rank: 2,
        updatedAt: entry.updatedAt ?? -Infinity,
        order: order++,
      });
    }
  }

  for (const agent of projectAgentSessions) {
    if (!agent.waiting || seenAgentIds.has(agent.id)) continue;
    seenAgentIds.add(agent.id);
    ranked.push({
      item: {
        id: `agent:${agent.id}`,
        name: agent.agentOf?.name || agent.title || "Agent",
        kind: agent.waiting,
        sessionId: agent.id,
        leadId: agent.agentOf?.sessionId,
      },
      rank: blockedKindRank(agent.waiting),
      updatedAt: agent.updatedAt ?? -Infinity,
      order: order++,
    });
  }

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.order - b.order;
  });

  return ranked.map((entry) => entry.item);
}

/**
 * A project's screen: a new session, or with `sessionId` one of its sessions.
 * A new session comes first, then the project's sessions and (for git projects)
 * changes to its right; swiping left slides the sessions and changes in (and
 * the composer out with the new session), the header switch following the
 * finger; a swipe right from the new session opens the drawer. The drawer
 * button opens it too, and the button on the right opens settings; a session's
 * right has its changes/agents and a menu of its actions instead. A session, or
 * one just started, is pushed over it as a screen of its own: its chat under
 * the stack's native header (see the session route). With `sheet`, a session
 * is presented over a Mono's chat instead, and closes rather than goes back.
 */
export function ProjectScreen({
  project,
  sessionId,
  leadId,
  initialOpenAgents = false,
  sheet = false,
  title,
}: {
  project: Project;
  sessionId: string | undefined;
  /** Parent lead ID when opened via deep-link or Agents panel for a child agent. */
  leadId?: string;
  /** Opens the lead's floating Agents panel immediately on arrival. */
  initialOpenAgents?: boolean;
  sheet?: boolean;
  /** Its title until the session is in the catalog, which may leave it out. */
  title?: string;
}) {
  const {
    sessions = EMPTY_SESSIONS,
    agentSessions = EMPTY_SESSIONS,
    startSession,
    sendMessage,
    stop,
    stopLeadAndAgents,
    stopAgent,
    closeAgent,
    keepReviewAll,
    undoReviewAll,
    findSession,
  } = useWorkspace();
  const isChats = isChatsProject(project);
  const { catalog: connectionCatalog, pairing } = useConnection();
  const hostName = pairing?.desktop.name || project.machine || "";
  const chatsContextBranch = hostName ? `~ · ${hostName}` : "~";
  const orchestratorModes = connectionCatalog?.orchestratorModes === true;
  const [openAfterStarting] = useOpenSessionAfterStarting();
  const colors = useColors();
  const drawer = useDrawerActions();
  const sidebarExpanded = useSidebarExpanded();
  const pagerBlocked = useScenePagerBlock();
  // Read here: the native header's buttons render outside this tree.
  const unread = useAnyUnreadMono();
  // A session is pushed over its project and swipes back; only the project
  // itself swipes the drawer open, and never while iPad's split rail is pinned.
  useDrawerSwipe(!sessionId && !sidebarExpanded);
  const blurTarget = use(GlassBlurTarget);
  // What it runs with, as the model picker, a route over it, sets it.
  const {
    session,
    chosen,
    access,
    startAccess,
    accounts,
    mode: pickedMode,
    pickMode,
  } = useSessionChoice(project, sessionId);
  useForgetChoiceOnLeave(project.id, sessionId);
  // Open, however it was reached, a session is off the finished deck, and
  // stays off it as it finishes in front of the user.
  useEffect(() => (sessionId ? markViewing(sessionId) : undefined), [sessionId]);
  // The session's watch opens as its push starts: its first turns, landing
  // before, would hold the slide back.
  const pushStarted = usePushStarted(!!sessionId);
  const conversation = useConversation(sessionId ?? null, pushStarted);
  const orchestration =
    conversation.orchestration ?? session?.orchestration ?? null;
  const rawAgentParent = conversation.agentOf ?? session?.agentOf ?? null;
  const agentParent = rawAgentParent
    ? rawAgentParent.title
      ? rawAgentParent
      : {
          ...rawAgentParent,
          title: findSession?.(rawAgentParent.sessionId)?.title,
        }
    : leadId
      ? {
          sessionId: leadId,
          name: title || session?.title || "Agent",
          title: findSession?.(leadId)?.title,
        }
      : null;
  const agentRequests = conversation.agentRequests ?? [];
  const orchestratorActive = !!orchestration?.enabled;
  const isLead = !agentParent && isLeadOrchestrated(orchestration);
  const parentLead = agentParent
    ? findSession?.(agentParent.sessionId)
    : undefined;
  const leadTitle =
    agentParent?.title || parentLead?.title || "Lead session";
  const siblings = parentLead?.orchestration?.agents ?? [];
  const hasOtherBlockedSibling =
    !!agentParent &&
    siblings.some(
      (entry) => entry.sessionId !== sessionId && agentNeedsYou(entry),
    );
  const currentSiblingEntry = agentParent
    ? siblings.find(
        (entry) =>
          (sessionId && entry.sessionId === sessionId) ||
          entry.name === agentParent.name,
      )
    : undefined;
  const activeMode = pickedMode ?? conversation.mode ?? "default";
  const showModeToggle =
    orchestratorModes && !agentParent && !orchestratorActive;

  // Strict "One Open Ledge at a Time" state machine (changes | agents | context | slash | quickModels)
  // plus child agent Sibling Switcher, telemetry pill visibility, & review-action busy state.
  const hasLeadBlockingCard = Boolean(
    conversation.approval || conversation.question,
  );
  const [activeLedge, setActiveLedge] = useState<ActiveLedge>(
    initialOpenAgents ? "agents" : "none",
  );
  const [busyReviewAction, setBusyReviewAction] = useState<"keep" | "undo" | null>(
    null,
  );
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [telemetryVisible, setTelemetryVisible] = useState(false);
  const [startingDraft, setStartingDraft] =
    useState<StartingSessionPreview | null>(null);
  const focused = useIsFocused();
  const reducedMotion = useSafeReducedMotion();

  // Where a new session works, shared by the header and expanded composer.
  const [workspace, setWorkspace] = useState<Workspace>({ mode: "current" });
  // Each session, and each new one, starts in the project's checkout, as it
  // would on a screen of its own.
  const scope = `${project.id}\n${sessionId ?? ""}`;
  const [shownScope, setShownScope] = useState(scope);
  const [shownInitialOpenAgents, setShownInitialOpenAgents] =
    useState(initialOpenAgents);
  const [prevBlockingCard, setPrevBlockingCard] = useState(hasLeadBlockingCard);
  const [prevFocused, setPrevFocused] = useState(focused);
  if (shownScope !== scope) {
    setShownScope(scope);
    setShownInitialOpenAgents(initialOpenAgents);
    setPrevBlockingCard(hasLeadBlockingCard);
    setPrevFocused(focused);
    setWorkspace({ mode: "current" });
    setActiveLedge(initialOpenAgents ? "agents" : "none");
    setBusyReviewAction(null);
    setSwitcherOpen(false);
    setStartingDraft(null);
    if (sessionId) setTelemetryVisible(false);
  } else {
    if (shownInitialOpenAgents !== initialOpenAgents) {
      setShownInitialOpenAgents(initialOpenAgents);
      if (initialOpenAgents) setActiveLedge("agents");
    }
    if (prevBlockingCard !== hasLeadBlockingCard) {
      setPrevBlockingCard(hasLeadBlockingCard);
      if (hasLeadBlockingCard && activeLedge !== "none") {
        setActiveLedge("none");
      }
    }
    if (prevFocused !== focused) {
      setPrevFocused(focused);
      // Keep the optimistic preview visible while the empty screen slides out
      // under the pushed session, then reset once focus returns to this screen.
      if (!prevFocused && focused && startingDraft !== null) {
        setStartingDraft(null);
      }
    }
  }
  if (sessionId && telemetryVisible) {
    setTelemetryVisible(false);
  }
  const agentsOpen = activeLedge === "agents";
  const quickTrayOpen = !hasLeadBlockingCard && activeLedge === "quickModels";

  // A session's reads from the desktop wait for its push, so their replies
  // don't re-render it as it slides in; meanwhile it shows the last ones.
  const pushedIn = usePushedIn(!!sessionId);
  const { worktrees, loaded } = useProjectWorktrees(
    project.id,
    isChats ? false : pushedIn,
  );
  const { catalog } = useModelCatalog(
    pushedIn ? project.id : undefined,
    sessionId,
  );
  // Only a new session has pages; a session is the chat alone.
  const pages = useProjectPages(project.id, !sessionId, isChats);
  // Between pages, mid-swipe or springing to one.
  const swiping = useDerivedValue(() => {
    const at = pages.progress.get();
    return Math.abs(at - Math.round(at)) > 0.001;
  });

  // The working copy the composer, Changes and Files show. A new session's is
  // the one the header menu picked; a new worktree has no changes yet and its
  // files are its project's, as it starts off HEAD. A session's is the
  // worktree the desktop says it works in, or else the project's checkout; an
  // older desktop doesn't say, so it goes by the worktree on its branch.
  const fresh = !isChats && !sessionId && workspace.mode === "worktree";
  const sessionBranch = isChats ? "" : session?.branch || project.branch || "";
  const offCheckout =
    !isChats &&
    !!sessionId &&
    !session?.worktreePath &&
    !!sessionBranch &&
    sessionBranch !== project.branch;
  const worktreePath = isChats
    ? undefined
    : sessionId
      ? (session?.worktreePath ??
        (offCheckout
          ? worktrees.find((tree) => tree.name === sessionBranch)?.path
          : undefined))
      : workspace.mode === "existing"
        ? workspace.worktree.path
        : undefined;
  // Read while the screen is up so the switch can mark that there are some,
  // as the desktop's Changes tab does. Guessing from its branch, a session's
  // wait for the worktree list rather than read the checkout's and throw them away.
  const changesState = useProjectChanges(
    project.id,
    isChats
      ? false
      : sessionId
        ? pushedIn && (loaded || !offCheckout)
        : !fresh,
    worktreePath,
  );
  const changes = useMemo(
    () =>
      isChats || fresh
        ? EMPTY_CHANGED_FILES
        : (changesState.result?.files ?? EMPTY_CHANGED_FILES),
    [isChats, fresh, changesState.result?.files],
  );
  const reloadChanges = changesState.reload;
  const branch = isChats
    ? ""
    : sessionId
      ? changesState.result?.branch || sessionBranch
      : fresh
        ? "new worktree"
        : changesState.result?.branch ||
          (workspace.mode === "existing"
            ? workspace.worktree.name
            : project.branch);

  const harness =
    chosen?.pick.harness ?? session?.harness ?? project.defaultHarness;
  const model =
    chosen?.name ??
    session?.modelName ??
    session?.model ??
    project.defaultModelName ??
    project.defaultModel ??
    "";
  // The effort shown by the model's name, read from the desktop's models: for
  // a pick here or in Settings, else what the session or project runs with.
  const effortPick = chosen?.pick ?? catalog?.current;
  const activeCatalogModel = effortPick
    ? catalog?.models.find((entry) => entry.id === effortPick.model)
    : undefined;
  const effort = effortPick ? effortLabel(activeCatalogModel, effortPick) : undefined;
  const activeEffortSetting = effortSetting(activeCatalogModel);
  const effortWarm =
    effortPick && activeEffortSetting
      ? effortWarmTone(settingValue(effortPick, activeEffortSetting))
      : null;
  const activeFastSetting = fastSetting(activeCatalogModel);
  const fastActive = Boolean(
    effortPick &&
      activeFastSetting &&
      settingValue(effortPick, activeFastSetting.setting) === activeFastSetting.on,
  );
  const resolvedAccess = access ?? DEFAULT_ACCESS;
  const fullAccess = harness !== "fx" && resolvedAccess === "full-access";
  const accessLabel =
    harness === "fx" ? undefined : COMPACT_ACCESS_LABELS[resolvedAccess];
  const openModelPicker = useCallback(
    () =>
      router.push({
        pathname: "/models",
        params: {
          projectId: project.id,
          ...(sessionId ? { sessionId } : {}),
        },
      }),
    [project.id, sessionId],
  );

  const start = async (text: string, attachments: Attachment[]) => {
    // When opening the session, show the optimistic bubble + orbital indicator
    // over the ambient canvas with a brief floor so fast local launches never
    // strobe for a single frame while slow worktree/LTE launches stay calm.
    if (openAfterStarting) {
      setStartingDraft({
        text,
        attachmentsCount: attachments.length,
        label: fresh
          ? "Creating worktree…"
          : isChats
            ? "Starting chat…"
            : "Starting session…",
      });
    }
    const floor =
      openAfterStarting && !reducedMotion
        ? new Promise<void>((resolve) => {
            setTimeout(resolve, START_PREVIEW_FLOOR_MS);
          })
        : Promise.resolve();
    try {
      const [started] = await Promise.all([
        startSession(
          project.id,
          text,
          {
            ...chosen?.pick,
            ...(harness && accounts[harness]
              ? { providerAccountId: accounts[harness] }
              : {}),
            // Unpicked here or in Settings, the desktop starts it with its own
            // mode at send time.
            ...(startAccess ? { runtimeMode: startAccess } : {}),
            ...(!isChats && workspace.mode === "worktree"
              ? { workspaceMode: "worktree" as const }
              : {}),
            ...(!isChats && workspace.mode === "existing"
              ? { worktreePath: workspace.worktree.path }
              : {}),
            ...(showModeToggle && activeMode !== "default"
              ? { mode: activeMode }
              : {}),
          },
          attachments,
        ),
        floor,
      ]);
      markStartedHere(started);
      if (openAfterStarting) openSession(started);
    } catch (reason) {
      setStartingDraft(null);
      throw reason;
    }
  };

  const openSession = useCallback(
    (id: string, parentLeadId?: string) => {
      router.push(sessionRoute(project.id, id, parentLeadId));
    },
    [project.id],
  );
  const handleOpenProjectSession = useCallback(
    (entry: SessionSummary) => openSession(entry.id),
    [openSession],
  );

  function toggleAgentsPanel() {
    if (!sessionId) return;
    setActiveLedge((was) => (was === "agents" ? "none" : "agents"));
  }

  // Stable, so the brief card it opens the lead from keeps its memo.
  const parentLeadId = agentParent?.sessionId;
  const openParentLead = useCallback(() => {
    if (!parentLeadId) return;
    if (sheet) {
      router.back();
      return;
    }
    const target = sessionRoute(project.id, parentLeadId);
    if (typeof router.navigate === "function") router.navigate(target);
    else router.push(target);
  }, [parentLeadId, project.id, sheet]);

  function selectSiblingAgent(targetSessionId: string) {
    if (!agentParent) return;
    const target = sheet
      ? sessionSheetRoute(project.id, targetSessionId, {
          leadId: agentParent.sessionId,
          title: siblings.find((s) => s.sessionId === targetSessionId)?.name,
        })
      : sessionRoute(
          project.id,
          targetSessionId,
          agentParent.sessionId,
        );
    if (typeof router.replace === "function") router.replace(target);
    else router.push(target);
  }

  const projectSessions = useMemo(
    () => sessions.filter((entry) => entry.projectId === project.id),
    [sessions, project.id],
  );
  const projectAgentSessions = useMemo(
    () => agentSessions.filter((entry) => entry.projectId === project.id),
    [agentSessions, project.id],
  );
  const needsYouCount = useMemo(
    () => projectSessions.filter((entry) => sessionNeedsYou(entry)).length,
    [projectSessions],
  );
  const activeRunsCount = useMemo(
    () =>
      projectSessions.filter(
        (entry) => isSessionLive(entry) && !sessionNeedsYou(entry),
      ).length,
    [projectSessions],
  );
  const blockedItems = useMemo(
    () =>
      collectProjectBlockedItems(
        projectSessions,
        projectAgentSessions,
        isChats,
      ),
    [projectSessions, projectAgentSessions, isChats],
  );
  const usageCapableHarnesses = useMemo<Harness[]>(() => {
    const ids = catalog?.harnesses?.map((entry) => entry.id) ?? [];
    return ids.filter((id) => reportsProviderUsage(id));
  }, [catalog?.harnesses]);
  const selectedAccounts = useMemo<
    Partial<Record<Harness, string>> | undefined
  >(() => {
    const merged: Partial<Record<Harness, string>> = {
      ...(catalog?.selectedAccounts ?? {}),
    };
    for (const [key, value] of Object.entries(accounts) as [
      Harness,
      string | undefined,
    ][]) {
      if (value !== undefined) merged[key] = value;
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  }, [catalog?.selectedAccounts, accounts]);
  const activeModelId =
    (effortPick?.harness === harness ? effortPick?.model : undefined) ??
    session?.model ??
    project.defaultModel;
  const catalogCurrentHarness = catalog?.current?.harness;
  const catalogCurrentModel = catalog?.current?.model;
  const sessionHarness = session?.harness;
  const sessionModel = session?.model;
  const providerModels = useMemo<
    Partial<Record<Harness, string>> | undefined
  >(() => {
    const map: Partial<Record<Harness, string>> = {};
    if (project.defaultHarness && project.defaultModel) {
      map[project.defaultHarness] = project.defaultModel;
    }
    if (catalogCurrentHarness && catalogCurrentModel) {
      map[catalogCurrentHarness] = catalogCurrentModel;
    }
    if (sessionHarness && sessionModel) {
      map[sessionHarness] = sessionModel;
    }
    if (harness && activeModelId) {
      map[harness] = activeModelId;
    }
    return Object.keys(map).length > 0 ? map : undefined;
  }, [
    project.defaultHarness,
    project.defaultModel,
    catalogCurrentHarness,
    catalogCurrentModel,
    sessionHarness,
    sessionModel,
    harness,
    activeModelId,
  ]);
  const usageSupported = Boolean(
    catalog && (catalog.accounts !== undefined || catalog.usage === true),
  );

  const additions = useMemo(
    () => changes.reduce((sum, file) => sum + file.additions, 0),
    [changes],
  );
  const deletions = useMemo(
    () => changes.reduce((sum, file) => sum + file.deletions, 0),
    [changes],
  );
  const diffTotals =
    !isChats && changes.length > 0 ? { additions, deletions } : null;
  const diffSummary = (() => {
    if (changes.length === 0) return "No changes";
    const filesLabel = `${changes.length} ${changes.length === 1 ? "file" : "files"}`;
    return additions || deletions
      ? `${filesLabel} · +${additions} -${deletions}`
      : filesLabel;
  })();

  const ledgeReview = useMemo<SessionReview | null>(() => {
    if (!sessionId) return null;
    if (conversation.sessionReview) return conversation.sessionReview;
    if (!isChats && changes.length > 0) {
      return {
        files: changes,
        additions,
        deletions,
        canKeepAll: false,
        canUndoAll: false,
      };
    }
    return null;
  }, [
    sessionId,
    conversation.sessionReview,
    isChats,
    changes,
    additions,
    deletions,
  ]);

  const canKeepAllChanges = Boolean(
    sessionId && conversation.sessionReview?.canKeepAll && keepReviewAll,
  );
  const canUndoAllChanges = Boolean(
    sessionId && conversation.sessionReview?.canUndoAll && undoReviewAll,
  );

  const openChanges = useCallback(
    () =>
      router.push({
        pathname: "/changes",
        params: {
          projectId: project.id,
          ...(worktreePath ? { worktreePath } : {}),
          ...(harness ? { harness } : {}),
        },
      }),
    [project.id, worktreePath, harness],
  );

  const handleOpenChangedFile = useCallback((file: ChangedFile) => {
    router.push({ pathname: "/diff", params: { id: keepDiff(file) } });
  }, []);

  const handleKeepAllChanges = useCallback(async () => {
    if (!sessionId || !keepReviewAll || busyReviewAction !== null) return;
    setBusyReviewAction("keep");
    try {
      await keepReviewAll(sessionId);
      reloadChanges?.();
    } catch (reason) {
      Alert.alert(
        "Could not keep changes",
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      setBusyReviewAction((current) => (current === "keep" ? null : current));
    }
  }, [sessionId, keepReviewAll, busyReviewAction, reloadChanges]);

  const handleUndoAllChanges = useCallback(async () => {
    if (!sessionId || !undoReviewAll || busyReviewAction !== null) return;
    setBusyReviewAction("undo");
    try {
      await undoReviewAll(sessionId);
      reloadChanges?.();
    } catch (reason) {
      Alert.alert(
        "Could not undo changes",
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      setBusyReviewAction((current) => (current === "undo" ? null : current));
    }
  }, [sessionId, undoReviewAll, busyReviewAction, reloadChanges]);

  const handlePressBlocked = useCallback(
    (item: BlockedTelemetryItem) => {
      if (item.sessionId) {
        router.push(sessionRoute(project.id, item.sessionId, item.leadId));
        return;
      }
      if (item.leadId) {
        router.push(agentsRoute(project.id, item.leadId));
      }
    },
    [project.id],
  );

  const openUsageDeck = useCallback(
    (providerId: Harness) =>
      router.push({
        pathname: "/models",
        params: {
          projectId: project.id,
          expandUsage: "1",
          usageProvider: providerId,
        },
      }),
    [project.id],
  );

  const sessionNotice = useSessionErrorNotice(sessionId);
  const offline = useOffline();

  const openSettings = useCallback(
    () => router.push({ pathname: "/settings", params: { projectId: project.id } }),
    [project.id],
  );

  const drawerStatusColor = offline
    ? (colors.signalCrimson ?? colors.deletions ?? "#FF5454")
    : needsYouCount > 0 || blockedItems.length > 0
      ? (colors.caution ?? "#F5A524")
      : (colors.signalGreen ?? "#18E642");

  // Native headers render outside the screen's context tree. Carry the page's
  // blur target into each button callback so its glass samples page content.
  const headerSurface = (content: ReactNode) => (
    <GlassBlurTarget value={blurTarget}>{content}</GlassBlurTarget>
  );
  const menuButton = (
    <ProjectHeaderButton
      label={unread ? "Projects and monos, new replies" : "Projects and monos"}
      onPress={drawer.open}
    >
      {/* The drawer's button, as on every screen it opens from. */}
      <Icon name="sidebar" size={20} color={colors.content} />
      <View
        testID="drawer-status-dot"
        pointerEvents="none"
        style={[
          styles.drawerStatusDot,
          {
            backgroundColor: drawerStatusColor,
            borderColor: colors.background ?? "#07080A",
          },
        ]}
      />
      {unread ? <UnreadDot /> : null}
    </ProjectHeaderButton>
  );
  const projectStatusLabel = isChats ? "Chats (~)" : project.name;
  const projectStatusChip = (
    <View
      testID="project-status-chip"
      accessibilityRole="text"
      accessibilityLabel={projectStatusLabel}
      style={[
        styles.projectStatusChip,
        {
          backgroundColor: colors.inkFill06 ?? colors.fill,
          borderColor:
            colors.inkFill10 ?? colors.stroke ?? "rgba(235, 235, 235, 0.10)",
        },
      ]}
    >
      <View
        testID="project-status-dot"
        style={[
          styles.projectStatusDot,
          { backgroundColor: drawerStatusColor },
        ]}
      />
      <Text
        style={[styles.projectStatusLabel, { color: colors.content }]}
        numberOfLines={1}
        ellipsizeMode="tail"
        maxFontSizeMultiplier={1.35}
      >
        {projectStatusLabel}
      </Text>
    </View>
  );
  const leftHeaderControl = sidebarExpanded ? projectStatusChip : menuButton;
  const settingsButton = (
    <ProjectHeaderButton
      label="Settings"
      onPress={openSettings}
    >
      <Icon name="settings" size={20} color={colors.content} />
    </ProjectHeaderButton>
  );

  const sessionTitle = sessionId ? (
    <SessionTitle
      title={
        agentParent
          ? agentParent.name || session?.title || title || "Agent"
          : (session?.title ?? title ?? (isChats ? "Chat" : "Session"))
      }
      subtitle={
        isChats
          ? hostName
            ? `Chats · ${hostName}`
            : "Chats · ~"
          : [project.name, branch].filter(Boolean).join(" · ")
      }
      diffTotals={diffTotals}
      lineage={
        agentParent
          ? {
              leadTitle,
              hasOtherBlocked: hasOtherBlockedSibling,
              onPress: () => setSwitcherOpen(true),
            }
          : undefined
      }
      onClose={sheet ? () => router.back() : undefined}
    />
  ) : null;
  const sessionToolbar = sessionId ? (
    <SessionToolbar
      projectId={project.id}
      sessionId={sessionId}
      session={session}
      worktreePath={worktreePath}
      harness={harness}
      changed={changes.length}
      diffSummary={diffSummary}
      additions={additions}
      deletions={deletions}
      hideChanges={isChats}
      orchestration={orchestration}
      agentsPanelOpen={isLead ? agentsOpen : undefined}
      onOpenAgents={isLead ? toggleAgentsPanel : undefined}
      onStopLeadAndAgents={
        isLead && stopLeadAndAgents
          ? () => {
              void stopLeadAndAgents(sessionId).catch((reason) =>
                Alert.alert(
                  "Could not stop agents",
                  reason instanceof Error ? reason.message : String(reason),
                ),
              );
            }
          : undefined
      }
      childAgent={
        agentParent
          ? {
              name: agentParent.name,
              leadTitle,
              busy: conversation.busy || !!session?.busy,
              offline,
              onBackToLead: openParentLead,
              onStop: stopAgent
                ? () => {
                    void stopAgent(
                      agentParent.sessionId,
                      agentParent.name,
                    ).catch((reason) =>
                      Alert.alert(
                        `Could not stop ${agentParent.name}`,
                        reason instanceof Error
                          ? reason.message
                          : String(reason),
                      ),
                    );
                  }
                : undefined,
              onClose: closeAgent
                ? () => {
                    void closeAgent(agentParent.sessionId, agentParent.name)
                      .then(() => openParentLead())
                      .catch((reason) =>
                        Alert.alert(
                          `Could not close ${agentParent.name}`,
                          reason instanceof Error
                            ? reason.message
                            : String(reason),
                        ),
                      );
                  }
                : undefined,
            }
          : undefined
      }
      onSettings={openSettings}
    />
  ) : null;

  // Rebuilt only when what it shows changes: each new object would draw every
  // turn of the agent's chat again as it streams.
  const briefStatus = currentSiblingEntry
    ? agentStatusLabel(currentSiblingEntry)
    : conversation.busy || session?.busy
      ? "Working"
      : undefined;
  const isAgentChat = !!agentParent;
  const delegatedFrom = useMemo<DelegatedBriefContext | undefined>(
    () =>
      isAgentChat
        ? {
            leadTitle,
            model: model || undefined,
            branch: branch || undefined,
            statusLabel: briefStatus,
            onOpenLead: openParentLead,
          }
        : undefined,
    [isAgentChat, leadTitle, model, branch, briefStatus, openParentLead],
  );

  return (
    <SessionScreen
      // Where a new session will work, under the tabs and in view across its pages.
      below={
        sessionId ? undefined : offline ? (
          // Nothing to pick from while the desktop can't be reached.
          <ReconnectingStatus />
        ) : isChats ? undefined : (
          <WorkspaceMenu
            value={workspace}
            worktrees={worktrees}
            onChange={setWorkspace}
            branch={branch}
            checkoutBranch={project.branch}
            files={changes}
            onOpenChanges={openChanges}
            // A new worktree has nothing to read; the others, until their
            // first changes come in, or fail to.
            loading={!fresh && !changesState.result && !changesState.error}
          />
        )
      }
      // The composer, its blur and all, slides off with the new session's page.
      dockStyle={sessionId ? undefined : pages.slide}
      telemetryVisible={telemetryVisible}
      telemetry={
        sessionId ? undefined : (
          <AnimationsPaused value={!focused}>
            <FloatingTelemetryPill
              key={project.id}
              projectId={project.id}
              activeProvider={harness}
              providers={usageCapableHarnesses}
              providerModels={providerModels}
              selectedAccounts={selectedAccounts}
              usageSupported={usageSupported}
              blockedItems={blockedItems}
              onPressBlocked={handlePressBlocked}
              activeRunsCount={activeRunsCount}
              showActiveRunSlide={pages.view !== "chat"}
              onPressActiveRuns={() => pages.setView("sessions")}
              onOpenUsageDeck={openUsageDeck}
              offline={offline}
              hostName={hostName || project.machine || undefined}
              onPressOffline={openSettings}
              pagerBlocked={pagerBlocked ?? undefined}
              onVisibleChange={setTelemetryVisible}
            />
          </AnimationsPaused>
        )
      }
      composer={
        <>
          {sessionId && isLead && orchestration ? (
            <AgentsDock
              leadId={sessionId}
              orchestration={orchestration}
              requests={agentRequests}
              hasLeadBlockingCard={hasLeadBlockingCard}
              hideDeckTrigger
              open={agentsOpen}
              onOpenChange={(nextOpen) =>
                setActiveLedge((was) =>
                  nextOpen ? "agents" : was === "agents" ? "none" : was,
                )
              }
              onOpenAgent={(agentSessionId) =>
                openSession(agentSessionId, sessionId)
              }
            />
          ) : null}
          {sessionId && conversation.approval ? (
            <ApprovalCard conversationId={sessionId} approval={conversation.approval} />
          ) : null}
          {sessionId && conversation.question ? (
            <QuestionCard conversationId={sessionId} prompt={conversation.question} />
          ) : null}
          {sessionId && conversation.usageLimit ? (
            <UsageLimitCard key={`usage:${sessionId}`} conversationId={sessionId} state={conversation.usageLimit} />
          ) : null}
          {sessionId ? (
            <ComposerLedge
              review={ledgeReview}
              busy={conversation.busy}
              orchestration={isLead ? orchestration : null}
              agentRequests={agentRequests}
              contextUsage={conversation.contextUsage}
              cacheHit={conversation.cacheHit}
              harness={harness}
              hasBlockingCard={hasLeadBlockingCard}
              hideContextTrigger
              activeLedge={activeLedge}
              onActiveLedgeChange={setActiveLedge}
              busyReviewAction={busyReviewAction}
              onReviewChanges={openChanges}
              onKeepAllChanges={canKeepAllChanges ? handleKeepAllChanges : undefined}
              onUndoAllChanges={canUndoAllChanges ? handleUndoAllChanges : undefined}
              onOpenChangedFile={handleOpenChangedFile}
              onOpenAgents={() => setActiveLedge("agents")}
              onOpenAgentSheet={(agent) => {
                if (!agent.sessionId) {
                  setActiveLedge("agents");
                  return;
                }
                router.push(
                  sessionSheetRoute(project.id, agent.sessionId, {
                    leadId: sessionId,
                    title: agent.name || agent.title,
                  }),
                );
              }}
            />
          ) : null}
          <Composer
            key={sessionId ?? project.id}
            active={focused && (sessionId != null || pages.view === "chat")}
            notice={sessionNotice}
            context={isChats ? "Chats" : project.name}
            branch={
              isChats
                ? chatsContextBranch
                : sessionId
                  ? (session?.branch ?? project.branch)
                  : branch
            }
            model={model}
            effort={effort}
            effortWarm={effortWarm}
            fast={fastActive}
            fullAccess={fullAccess}
            accessLabel={accessLabel}
            onAccessPress={accessLabel ? openModelPicker : undefined}
            contextUsage={sessionId ? conversation.contextUsage : null}
            cacheHit={sessionId ? conversation.cacheHit : null}
            contextOpen={sessionId ? activeLedge === "context" : false}
            onContextPress={
              sessionId && !hasLeadBlockingCard
                ? () =>
                    setActiveLedge((was) =>
                      was === "context" ? "none" : "context",
                    )
                : undefined
            }
            harness={harness}
            canSteer={sessionId ? conversation.canSteer : undefined}
            orchestratorActive={sessionId ? orchestratorActive : false}
            onOrchestratorPress={
              sessionId && orchestratorActive ? toggleAgentsPanel : undefined
            }
            mode={showModeToggle ? activeMode : undefined}
            onModeChange={showModeToggle ? pickMode : undefined}
            onModelPress={openModelPicker}
            onModelLongPress={() => {
              if (!hasLeadBlockingCard) setActiveLedge("quickModels");
            }}
            {...(sessionId
              ? {
                  busy: conversation.busy,
                  onStop: () => stop(sessionId),
                  onSend: (text: string, attachments: Attachment[]) => {
                    markStartedHere(sessionId);
                    const sendOptions =
                      showModeToggle && activeMode !== "default"
                        ? { mode: activeMode }
                        : undefined;
                    return sendOptions
                      ? sendMessage(sessionId, text, attachments, sendOptions)
                      : sendMessage(sessionId, text, attachments);
                  },
                  ...(isChats
                    ? {}
                    : {
                        workspace: (
                          <WorkspaceLine
                            current={!worktreePath}
                            branch={branch}
                            files={changes}
                          />
                        ),
                      }),
                }
              : {
                  onSend: start,
                  ...(isChats
                    ? {}
                    : {
                        workspace: (
                          <ComposerWorkspace
                            value={workspace}
                            onChange={setWorkspace}
                            disabled={offline}
                          />
                        ),
                      }),
                })}
          />
          <QuickModelTray
            visible={quickTrayOpen}
            projectId={project.id}
            sessionId={sessionId}
            onClose={() =>
              setActiveLedge((was) => (was === "quickModels" ? "none" : was))
            }
            onOpenAll={() => {
              setActiveLedge((was) => (was === "quickModels" ? "none" : was));
              openModelPicker();
            }}
          />
        </>
      }
    >
      {/* The stack's native header: native items, so the same ones morph
          into place as a session is pushed and back. The project's has the
          picker on the left and its pages' switch for a title; a session's,
          the back button and its title beside it. */}
      <Stack.Screen
        options={
          sessionId
            ? // A session's title is on the left, beside the back button.
              Platform.OS === "android"
              ? {
                  ...androidBackHeader(sessionTitle),
                  headerTitleAlign: "left",
                  headerRight: () => headerSurface(sessionToolbar),
                }
              : { headerTitle: "", headerBackVisible: !sheet }
            : {
                headerTitle: () => {
                  const switchNode = (
                    <ProjectSwitch
                      pages={pages}
                      isChats={isChats}
                      sessionsBadge={needsYouCount > 0 ? needsYouCount : undefined}
                      sessionsUrgent={needsYouCount > 0}
                      changesCount={
                        isChats || fresh
                          ? undefined
                          : changes.length > 0
                            ? changes.length
                            : undefined
                      }
                    />
                  );
                  return Platform.OS === "android"
                    ? headerSurface(switchNode)
                    : switchNode;
                },
                ...(Platform.OS === "android"
                  ? {
                      headerTitleAlign: "center" as const,
                      headerLeft: () => headerSurface(leftHeaderControl),
                      headerRight: () => headerSurface(settingsButton),
                      headerBackVisible: false,
                    }
                  : {}),
              }
        }
      />
      {sessionId ? (
        Platform.OS === "android" ? null : (
          sessionTitle
        )
      ) : Platform.OS === "android" ? null : (
        <Stack.Toolbar placement="left">
          {/* The drawer's menu button on phone, or compact project status chip on iPad. */}
          <Stack.Toolbar.View>{leftHeaderControl}</Stack.Toolbar.View>
        </Stack.Toolbar>
      )}
      {sessionId ? (
        Platform.OS === "android" ? null : (
          sessionToolbar
        )
      ) : Platform.OS === "android" ? null : (
        <Stack.Toolbar placement="right">
          {/* The app's own cog in the bar's glass, as the mascot on the left. */}
          <Stack.Toolbar.View>{settingsButton}</Stack.Toolbar.View>
        </Stack.Toolbar>
      )}
      <SessionContent>
        {sessionId ? (
          <SessionTranscript
            sessionId={sessionId}
            projectId={project.id}
            worktreePath={worktreePath}
            busy={conversation.busy}
            failed={!!conversation.error}
            delegatedFrom={delegatedFrom}
            liveSpeed={conversation.liveSpeed}
          />
        ) : (
          <ProjectPages
            pages={pages}
            isChats={isChats}
            chat={
              <View style={styles.chat}>
                <Timed id="project new-session page">
                  <ProjectEmptySession
                    project={project}
                    inView={focused && pages.view === "chat"}
                    swiping={swiping}
                    starting={startingDraft}
                    onOpen={handleOpenProjectSession}
                  />
                </Timed>
              </View>
            }
            sessions={
              <Timed id="project sessions page">
                <SessionsPage
                  projectId={project.id}
                  active={focused && pages.view === "sessions"}
                  isChats={isChats}
                  worktree={
                    !isChats && workspace.mode === "existing"
                      ? workspace.worktree
                      : undefined
                  }
                  onOpen={handleOpenProjectSession}
                />
              </Timed>
            }
            changes={
              isChats ? undefined : (
                <Timed id="project changes page">
                  <ChangesView
                    projectId={project.id}
                    worktreePath={worktreePath}
                    active={focused && pages.view === "changes"}
                    fresh={fresh}
                    files={changes}
                    loading={!fresh && !changesState.result && !changesState.error}
                    error={changesState.error}
                    onChanged={changesState.reload}
                    harness={harness}
                  />
                </Timed>
              )
            }
          />
        )}
      </SessionContent>
      {sessionId && agentParent ? (
        <SiblingSwitcherMenu
          visible={switcherOpen}
          onClose={() => setSwitcherOpen(false)}
          leadTitle={leadTitle}
          currentAgentId={sessionId}
          siblings={siblings}
          onBackToLead={openParentLead}
          onSelectSibling={selectSiblingAgent}
        />
      ) : null}
      {/* After the content: iOS blurs under the header the scroll view it
          finds first, down each view's first child. */}
      <ConnectionNotice error={conversation.error} />
    </SessionScreen>
  );
}

/**
 * A new session's empty screen over the project's background, read here so a
 * session, which has no empty screen, doesn't load it as it is pushed. Its
 * sessions at work rest on the composer, a tap away.
 */
function ProjectEmptySession({
  project,
  inView,
  swiping,
  starting,
  onOpen,
}: {
  project: Project;
  /** In front, on its own page; the working sessions rest only then. */
  inView: boolean;
  swiping: SharedValue<boolean>;
  starting?: StartingSessionPreview | null;
  onOpen: (session: SessionSummary) => void;
}) {
  const { background, settings } = useEmptyBackground(project.id);
  return (
    <EmptySession
      project={project}
      background={background}
      hasPhoto={!!settings.image}
      inView={inView}
      starting={starting}
      accessory={
        <LiveSessions
          projectId={project.id}
          onOpen={onOpen}
          inView={inView}
          swiping={swiping}
          hidden={!!starting}
        />
      }
    />
  );
}

/**
 * The session's turns, read here rather than by the screen, so a streaming
 * reply re-renders only the transcript and not the header and composer.
 */
function SessionTranscript({
  sessionId,
  projectId,
  worktreePath,
  busy,
  failed,
  delegatedFrom,
  liveSpeed,
}: {
  sessionId: string;
  projectId: string;
  /** The working copy the session's files are read from. */
  worktreePath?: string;
  busy: boolean;
  failed: boolean;
  /** Parent lead context when viewing a child agent session. */
  delegatedFrom?: DelegatedBriefContext;
  /** Live streaming throughput telemetry for active turns. */
  liveSpeed?: LiveSpeedInfo | null;
}) {
  const { turns, hasOlder, loadOlder } = useConversationTurns(sessionId);
  // The latest error, for the composer; the native transcript reports its own.
  useReportSessionError(
    hasNativeTranscript ? undefined : sessionId,
    busy ? undefined : latestSessionError(turns),
  );
  // A file the agent names opens in the file sheet, as written; the desktop
  // finds it when the name is shortened.
  const openFile = useCallback(
    (path: string) =>
      router.push({
        pathname: "/file",
        params: { projectId, path, ...(worktreePath ? { worktreePath } : {}) },
      }),
    [projectId, worktreePath],
  );
  // Mounted with the screen, ahead of the spinner over it, so its scroll
  // view is the one iOS finds to blur under the native header.
  return (
    <FileOpener value={openFile}>
      {hasNativeTranscript ? <NativeTranscript key={sessionId} conversationId={sessionId} delegatedFrom={delegatedFrom} pushed /> : <Transcript
        key={sessionId}
        pushed
        busy={busy}
        turns={turns}
        delegatedFrom={delegatedFrom}
        liveSpeed={liveSpeed}
        hasOlder={hasOlder}
        loadOlder={loadOlder}
      />}
      {!hasNativeTranscript && turns.length === 0 && !failed ? (
        <TranscriptLoading key={`loading:${sessionId}`} />
      ) : null}
    </FileOpener>
  );
}

function ProjectHeaderButton({ label, onPress, children }: {
  label: string;
  onPress: () => void;
  children: ReactNode;
}) {
  if (Platform.OS === "android")
    return (
      <LiquidView
        accessibilityLabel={label}
        onPress={onPress}
        borderRadius={22}
        innerStyle={styles.androidProjectButton}
      >
        {children}
      </LiquidView>
    );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={styles.projectButton}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chat: {
    flex: 1,
  },
  // Symmetric circular Liquid Glass bar button on iOS (38pt).
  projectButton: {
    width: 38,
    height: 38,
    alignItems: "center",
    justifyContent: "center",
  },
  androidProjectButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  drawerStatusDot: {
    position: "absolute",
    bottom: 3,
    right: 3,
    width: 11,
    height: 11,
    borderRadius: 5.5,
    borderWidth: 2,
  },
  projectStatusChip: {
    height: 32,
    maxWidth: 180,
    paddingHorizontal: 11,
    borderRadius: 999,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth ?? 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  projectStatusDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    flexShrink: 0,
  },
  projectStatusLabel: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
});
