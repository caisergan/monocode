import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { router, Stack } from "expo-router";
import { useState } from "react";
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type {
  OrchestrationInfo,
  SessionDiffTotals,
  SessionSummary,
} from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { ChoiceMenu, type MenuAction } from "@/ui/ChoiceMenu";
import { useContentWidth } from "@/ui/ContentPane";
import { themedStyles, useColors, withAlpha } from "@/ui/theme";

import {
  leadAgentCountLabel,
  leadBlockedLabel,
  leadHasLiveAgents,
  leadRollup,
} from "./agents";
import { confirmStopLeadAndAgents } from "./confirmStopLead";
import { useSessionActions } from "./useSessionActions";

const ORCHESTRATOR_MARK = require("../../../assets/images/orchestrator-mark.png");
const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";

const failed = (title: string) => (reason: unknown) =>
  Alert.alert(title, reason instanceof Error ? reason.message : String(reason));

/** What the back button and the buttons on the right take of the header's
 *  width, with a little gap before them; the changes count's badge overlaps
 *  its button and takes none. Too little left for them and iOS drops a
 *  button rather than squeeze them. */
const HEADER_ITEMS = 210;
// A toolbar custom view cannot shrink when UIKit shares the bar with the
// system status controls. Keep long titles bounded even in a wide pane.
const MAX_TITLE_WIDTH = 280;

export type SessionLineage = {
  leadTitle: string;
  /** True when another sibling agent (not the current child) needs user input. */
  hasOtherBlocked?: boolean;
  /** Opens SiblingSwitcherMenu when tapped. */
  onPress: () => void;
};

export type ChildAgentActions = {
  name: string;
  leadTitle: string;
  busy: boolean;
  offline: boolean;
  onBackToLead: () => void;
  onStop?: () => void;
  onClose?: () => void;
};

/**
 * A session's title on the left of the stack's header, beside the back button
 * rather than centred: its title over its project and branch (or a tappable
 * `#F6CFFF`-tinted parent-lead lineage pill on child agent chats), each cut
 * short before the buttons on the right.
 */
export function SessionTitle({
  title,
  subtitle,
  diffTotals,
  lineage,
  onClose,
}: {
  title: string;
  subtitle: string;
  /** Optional per-session diffstat rendered beside subtitle in tabular `#00D492`/`#FF6467`. */
  diffTotals?: Pick<SessionDiffTotals, "additions" | "deletions"> | null;
  /** Child agent lineage trigger — replaces the muted subtitle with a tappable lead pill. */
  lineage?: SessionLineage;
  /** Presented as a sheet: a close button before the title, in place of back. */
  onClose?: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const width = useContentWidth();
  const insets = useSafeAreaInsets();
  const titleWidth = Math.max(
    // Side controls already occupy the horizontal safe area. Reserve the
    // larger of that inset and the top-bar budget, rather than adding both.
    Math.min(
      width - Math.max((insets.left ?? 0) + (insets.right ?? 0), HEADER_ITEMS),
      MAX_TITLE_WIDTH,
    ),
    80,
  );
  const orchFg = colors.orchFg ?? colors.accent;
  const showDiffTotals =
    !!diffTotals && (diffTotals.additions > 0 || diffTotals.deletions > 0);
  const lineagePill = lineage ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Switch agent or return to ${lineage.leadTitle}`}
      hitSlop={{ top: 4, bottom: 8, left: 4, right: 8 }}
      onPress={lineage.onPress}
      style={({ pressed }) => [styles.lineagePill, pressed && styles.pressed]}
    >
      <Icon name="share" size={12} color={orchFg} />
      <Text
        style={styles.lineageLabel}
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {lineage.leadTitle}
      </Text>
      {lineage.hasOtherBlocked ? (
        <View
          testID="lineage-blocked-dot"
          accessibilityElementsHidden
          style={styles.lineageCautionDot}
        />
      ) : null}
      <Icon name="chevronDown" size={12} color={orchFg} />
    </Pressable>
  ) : null;

  const subtitleNode = showDiffTotals && diffTotals ? (
    <View style={styles.metaRow}>
      <Text style={styles.meta} numberOfLines={1} ellipsizeMode="middle">
        {subtitle}
      </Text>
      <View style={styles.diffInline}>
        <Text style={styles.diffAdd}>+{diffTotals.additions}</Text>
        <Text style={styles.diffDel}>-{diffTotals.deletions}</Text>
      </View>
    </View>
  ) : (
    <Text style={styles.meta} numberOfLines={1} ellipsizeMode="middle">
      {subtitle}
    </Text>
  );

  if (Platform.OS === "android") {
    return (
      <View style={styles.androidTitle}>
        <Text style={styles.name} numberOfLines={1} ellipsizeMode="tail">
          {title}
        </Text>
        {lineagePill ?? subtitleNode}
      </View>
    );
  }
  return (
    <Stack.Toolbar placement="left">
      {onClose ? (
        <Stack.Toolbar.Button
          icon="xmark"
          accessibilityLabel="Close"
          onPress={onClose}
        />
      ) : null}
      <Stack.Toolbar.View hidesSharedBackground>
        <View style={[styles.title, { width: titleWidth }]}>
          <Text style={styles.name} numberOfLines={1}>
            {title}
          </Text>
          {lineagePill ?? subtitleNode}
        </View>
      </Stack.Toolbar.View>
    </Stack.Toolbar>
  );
}

/**
 * A session's buttons on the right of the stack's header: its changes (or,
 * on orchestrated leads, the sticky `#F6CFFF`-tinted Orchestrator mark while
 * Changes moves to the top of the menu); then a menu with the desktop
 * sidebar's actions for it.
 */
export function SessionToolbar({
  projectId,
  sessionId,
  session,
  worktreePath,
  harness,
  changed,
  diffSummary,
  additions,
  deletions,
  hideChanges = false,
  orchestration,
  agentsPanelOpen,
  onOpenAgents,
  onStopLeadAndAgents,
  childAgent,
  onSettings,
}: {
  projectId: string;
  sessionId: string;
  /** Unset until the session is in the catalog; its actions wait for it. */
  session: SessionSummary | undefined;
  worktreePath?: string;
  /** The composer's harness, which writes commit messages and pull requests. */
  harness?: string;
  /** Files changed in the session's working copy. */
  changed: number;
  /** Compact diff summary shown as Changes subtitle inside the lead's ••• menu. */
  diffSummary?: string;
  /** Optional addition count for fallback Changes subtitle when diffSummary is omitted. */
  additions?: number;
  /** Optional deletion count for fallback Changes subtitle when diffSummary is omitted. */
  deletions?: number;
  /** Hides git Changes controls (e.g. for project-independent Chats sessions). */
  hideChanges?: boolean;
  /** Orchestration info when this session is a lead; swaps Changes in place for Agents. */
  orchestration?: OrchestrationInfo | null;
  /** Whether the Agents panel is currently open (for accessibility state). */
  agentsPanelOpen?: boolean;
  /** Toggles the lead's floating Agents panel. */
  onOpenAgents?: () => void;
  /** Stops the lead and all active child agents when live. */
  onStopLeadAndAgents?: () => void;
  /** Child agent controls surfaced at the top of the ••• menu. */
  childAgent?: ChildAgentActions;
  onSettings: () => void;
}) {
  const { archiveSession, deleteSession, renameSession } = useWorkspace();
  const { rename } = useSessionActions(() => {});
  const styles = useStyles();
  const colors = useColors();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState("");
  const isOrchestratedLead =
    !childAgent &&
    !!onOpenAgents &&
    !!orchestration &&
    (orchestration.enabled || orchestration.agents.length > 0);
  const rollup = leadRollup(orchestration);
  const badgeTone =
    rollup.blocked > 0 ? "caution" : rollup.running > 0 ? "accent" : null;
  const badgeCount =
    rollup.blocked > 0
      ? rollup.blocked
      : rollup.running > 0
        ? rollup.running
        : 0;
  const agentsLabel = leadAgentCountLabel(orchestration) ?? "Agents";
  const blockedLabel = leadBlockedLabel(orchestration);
  const agentsA11y = blockedLabel
    ? `Agents, ${agentsLabel}, ${blockedLabel}`
    : `Agents, ${agentsLabel}`;
  const hasDiffCounts = (additions ?? 0) > 0 || (deletions ?? 0) > 0;
  const changesSubtitle =
    diffSummary ??
    (changed > 0
      ? hasDiffCounts
        ? `${changed} ${changed === 1 ? "file" : "files"} · +${additions ?? 0} -${deletions ?? 0}`
        : `${changed} ${changed === 1 ? "file" : "files"}`
      : "No changes");
  const canStopLeadAndAgents =
    isOrchestratedLead &&
    !!onStopLeadAndAgents &&
    (!!session?.busy || leadHasLiveAgents(orchestration));
  const orchFg = colors.orchFg ?? colors.content;

  const openChanges = () =>
    router.push({
      pathname: "/changes",
      params: {
        projectId,
        ...(worktreePath ? { worktreePath } : {}),
        ...(harness ? { harness } : {}),
      },
    });

  const copyId = async () => {
    await Clipboard.setStringAsync(sessionId);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  const confirmStopAll = () => {
    if (onStopLeadAndAgents) confirmStopLeadAndAgents(onStopLeadAndAgents);
  };

  const handleCloseChildAgent = () => {
    if (!childAgent?.onClose) return;
    if (childAgent.busy) {
      Alert.alert(
        "Close running agent?",
        `“${childAgent.name}” is still working. Stopping and closing it removes it from the active roster.`,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Close Agent",
            style: "destructive",
            onPress: childAgent.onClose,
          },
        ],
      );
      return;
    }
    childAgent.onClose();
  };

  // Back to the project first, so the session isn't left on screen as it goes.
  const leaveAnd = (
    remove: (id: string) => Promise<void>,
    title: string,
    target: SessionSummary,
  ) => {
    router.back();
    remove(target.id).catch(failed(title));
  };
  const archive = (target: SessionSummary) =>
    Alert.alert(
      `Archive “${target.title}”?`,
      "It moves to the archive on your desktop.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Archive",
          isPreferred: true,
          onPress: () =>
            leaveAnd(archiveSession, "Could not archive the session", target),
        },
      ],
    );
  const remove = (target: SessionSummary) =>
    Alert.alert(`Delete “${target.title}”?`, "This can’t be undone.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () =>
          leaveAnd(deleteSession, "Could not delete the session", target),
      },
    ]);

  if (Platform.OS === "android") {
    const childSection: MenuAction[] = childAgent
      ? [
          {
            label: "Back to Lead",
            subtitle: childAgent.leadTitle,
            icon: "chevronLeft",
            onPress: childAgent.onBackToLead,
          },
          ...(childAgent.busy && childAgent.onStop
            ? [
                {
                  label: "Stop Agent",
                  icon: "close" as const,
                  disabled: childAgent.offline,
                  onPress: childAgent.onStop,
                },
              ]
            : []),
          ...(childAgent.onClose
            ? [
                {
                  label: "Close Agent",
                  icon: "trash" as const,
                  destructive: true,
                  disabled: childAgent.offline,
                  onPress: handleCloseChildAgent,
                },
              ]
            : []),
        ]
      : [];
    const primarySection: MenuAction[] = [
      ...(isOrchestratedLead && !hideChanges
        ? [
            {
              label: "Changes",
              subtitle: changesSubtitle,
              icon: "source" as const,
              onPress: openChanges,
            },
          ]
        : []),
      {
        label: "Rename",
        icon: "edit",
        disabled: !session,
        onPress: () => {
          if (session) {
            setName(session.title);
            setRenaming(true);
          }
        },
      },
      { label: "Copy Session ID", icon: "copy", onPress: () => void copyId() },
      { label: "Settings", icon: "settings", onPress: onSettings },
    ];
    const stopAllSection: MenuAction[] = canStopLeadAndAgents
      ? [
          {
            label: "Stop Lead & All Agents",
            icon: "close",
            destructive: true,
            onPress: confirmStopAll,
          },
        ]
      : [];
    const destructiveSection: MenuAction[] = [
      {
        label: "Archive",
        icon: "archive",
        disabled: !session,
        onPress: () => session && archive(session),
      },
      {
        label: "Delete",
        icon: "trash",
        destructive: true,
        disabled: !session,
        onPress: () => session && remove(session),
      },
    ];

    return (
      <View style={styles.androidToolbar}>
        <LiquidView borderRadius={24} innerStyle={styles.androidActions}>
          {isOrchestratedLead ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={agentsA11y}
              accessibilityState={
                agentsPanelOpen !== undefined
                  ? { expanded: agentsPanelOpen }
                  : undefined
              }
              onPress={onOpenAgents}
              style={[
                styles.androidButton,
                agentsPanelOpen && styles.androidOrchActive,
              ]}
            >
              <Icon name="share" size={20} color={orchFg} />
            </Pressable>
          ) : !hideChanges ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Changes, ${changed} ${changed === 1 ? "file" : "files"}`}
              onPress={openChanges}
              style={styles.androidButton}
            >
              <Svg width={24} height={24} viewBox="0 0 24 24">
                <Path
                  d="M3 7h8M7 3v8M5 21 19 3M15 17h6"
                  stroke={colors.content}
                  strokeWidth={1.8}
                  strokeLinecap="round"
                />
              </Svg>
            </Pressable>
          ) : null}
          <ChoiceMenu
            label="Session actions"
            title="Session"
            sections={[
              childSection,
              primarySection,
              stopAllSection,
              destructiveSection,
            ]}
          >
            <View style={styles.androidButton}>
              <Svg width={24} height={24} viewBox="0 0 24 24">
                {[4, 12, 20].map((cx) => (
                  <Circle
                    key={cx}
                    cx={cx}
                    cy={12}
                    r={2}
                    fill={colors.content}
                  />
                ))}
              </Svg>
            </View>
          </ChoiceMenu>
        </LiquidView>
        {/* Keep the overhang outside both the pill and the button's clip bounds. */}
        {isOrchestratedLead ? (
          badgeCount > 0 ? (
            <View
              pointerEvents="none"
              style={[
                styles.badge,
                {
                  backgroundColor:
                    badgeTone === "caution" ? colors.caution : colors.accent,
                },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  badgeTone === "caution"
                    ? styles.badgeTextDark
                    : { color: colors.inverse ?? "#ffffff" },
                ]}
              >
                {badgeCount}
              </Text>
            </View>
          ) : null
        ) : !hideChanges && changed > 0 ? (
          <View pointerEvents="none" style={styles.badge}>
            <Text style={styles.badgeText}>{changed}</Text>
          </View>
        ) : null}
        {/* Alert.prompt is iOS-only; keep Android's restored Rename action usable. */}
        <Modal
          visible={renaming}
          transparent
          animationType="fade"
          onRequestClose={() => setRenaming(false)}
        >
          <View style={styles.renameBackdrop}>
            <View style={styles.renameDialog}>
              <Text accessibilityRole="header" style={styles.name}>
                Rename session
              </Text>
              <TextInput
                accessibilityLabel="Session name"
                value={name}
                onChangeText={setName}
                autoFocus
                selectTextOnFocus
                style={styles.renameInput}
              />
              <View style={styles.renameActions}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setRenaming(false)}
                  style={styles.dialogButton}
                >
                  <Text style={styles.name}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={!name.trim()}
                  style={styles.dialogButton}
                  onPress={() => {
                    setRenaming(false);
                    if (session && name.trim() && name.trim() !== session.title)
                      void renameSession(session, name.trim()).catch(
                        failed("Could not rename the session"),
                      );
                  }}
                >
                  <Text style={styles.name}>Rename</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      </View>
    );
  }

  return (
    <Stack.Toolbar placement="right">
      {isOrchestratedLead ? (
        <Stack.Toolbar.Button
          icon={ORCHESTRATOR_MARK}
          iconRenderingMode="template"
          tintColor={orchFg}
          selected={agentsPanelOpen}
          accessibilityLabel={agentsA11y}
          accessibilityHint={
            agentsPanelOpen === undefined
              ? undefined
              : agentsPanelOpen
                ? "Collapse agents panel"
                : "Show agents panel"
          }
          onPress={onOpenAgents}
        >
          {badgeCount > 0 ? (
            <Stack.Toolbar.Badge
              style={{
                backgroundColor:
                  badgeTone === "caution" ? colors.caution : colors.accent,
                color:
                  badgeTone === "caution"
                    ? "#000000"
                    : (colors.inverse ?? "#ffffff"),
              }}
            >
              {String(badgeCount)}
            </Stack.Toolbar.Badge>
          ) : null}
        </Stack.Toolbar.Button>
      ) : !hideChanges ? (
        <Stack.Toolbar.Button
          icon="plus.forwardslash.minus"
          accessibilityLabel={`Changes, ${changed} ${changed === 1 ? "file" : "files"}`}
          onPress={openChanges}
        >
          {changed > 0 ? (
            <Stack.Toolbar.Badge>{String(changed)}</Stack.Toolbar.Badge>
          ) : null}
        </Stack.Toolbar.Button>
      ) : null}
      <Stack.Toolbar.Menu icon="ellipsis" accessibilityLabel="Session actions">
        {childAgent ? (
          <Stack.Toolbar.Menu inline>
            <Stack.Toolbar.MenuAction
              icon="arrow.uturn.backward"
              subtitle={childAgent.leadTitle}
              onPress={childAgent.onBackToLead}
            >
              Back to Lead
            </Stack.Toolbar.MenuAction>
            {childAgent.busy && childAgent.onStop ? (
              <Stack.Toolbar.MenuAction
                icon="stop.circle"
                disabled={childAgent.offline}
                onPress={childAgent.onStop}
              >
                Stop Agent
              </Stack.Toolbar.MenuAction>
            ) : null}
            {childAgent.onClose ? (
              <Stack.Toolbar.MenuAction
                icon="xmark.circle"
                destructive
                disabled={childAgent.offline}
                onPress={handleCloseChildAgent}
              >
                Close Agent
              </Stack.Toolbar.MenuAction>
            ) : null}
          </Stack.Toolbar.Menu>
        ) : null}
        {isOrchestratedLead && !hideChanges ? (
          <Stack.Toolbar.MenuAction
            icon="plus.forwardslash.minus"
            subtitle={changesSubtitle}
            onPress={openChanges}
          >
            Changes
          </Stack.Toolbar.MenuAction>
        ) : null}
        <Stack.Toolbar.MenuAction
          icon="pencil"
          disabled={!session}
          onPress={() => session && rename(session)}
        >
          Rename
        </Stack.Toolbar.MenuAction>
        <Stack.Toolbar.MenuAction
          icon="doc.on.doc"
          onPress={() => void copyId()}
        >
          Copy Session ID
        </Stack.Toolbar.MenuAction>
        <Stack.Toolbar.MenuAction icon="gearshape" onPress={onSettings}>
          Settings
        </Stack.Toolbar.MenuAction>
        {canStopLeadAndAgents ? (
          <Stack.Toolbar.Menu inline>
            <Stack.Toolbar.MenuAction
              icon="stop.circle"
              destructive
              onPress={confirmStopAll}
            >
              Stop Lead & All Agents
            </Stack.Toolbar.MenuAction>
          </Stack.Toolbar.Menu>
        ) : null}
        <Stack.Toolbar.Menu inline>
          <Stack.Toolbar.MenuAction
            icon="archivebox"
            disabled={!session}
            onPress={() => session && archive(session)}
          >
            Archive
          </Stack.Toolbar.MenuAction>
          <Stack.Toolbar.MenuAction
            icon="trash"
            destructive
            disabled={!session}
            onPress={() => session && remove(session)}
          >
            Delete
          </Stack.Toolbar.MenuAction>
        </Stack.Toolbar.Menu>
      </Stack.Toolbar.Menu>
    </Stack.Toolbar>
  );
}

const useStyles = themedStyles((colors) => ({
  androidTitle: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  // Reserve the badge's overhang inside the native header's measured bounds.
  androidToolbar: { paddingTop: 6 },
  androidActions: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    borderRadius: 24,
  },
  androidButton: {
    width: 40,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  androidOrchActive: {
    backgroundColor: colors.orchFill ?? withAlpha(colors.content, 0.08),
    borderRadius: 20,
  },
  badge: {
    position: "absolute",
    top: 0,
    right: 40,
    minWidth: 20,
    height: 20,
    paddingHorizontal: 4,
    borderRadius: 10,
    backgroundColor: colors.signalCrimson ?? "#FF5454",
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    color: "#ffffff",
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  badgeTextDark: { color: "#000000" },
  lineagePill: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 4,
    maxWidth: "100%",
    marginTop: 1,
    paddingLeft: 6,
    paddingRight: 7,
    paddingVertical: 1.5,
    borderRadius: 999,
    backgroundColor:
      colors.orchFill ??
      (colors.accent?.startsWith("#")
        ? withAlpha(colors.accent, 0.14)
        : colors.fill),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.orchBorder ?? colors.stroke,
  },
  lineageLabel: {
    color: colors.orchFg ?? colors.accent,
    fontSize: 12.5,
    fontWeight: "500",
    lineHeight: 16,
    flexShrink: 1,
  },
  lineageCautionDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.caution,
    flexShrink: 0,
  },
  pressed: {
    opacity: 0.65,
  },
  renameBackdrop: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
    backgroundColor: "rgba(0,0,0,0.4)",
  },
  renameDialog: {
    borderRadius: 20,
    borderCurve: "continuous",
    padding: 20,
    gap: 16,
    backgroundColor: colors.sheet,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  renameInput: {
    color: colors.content,
    backgroundColor: colors.fill,
    borderRadius: 8,
    padding: 12,
    fontSize: 16,
  },
  renameActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  dialogButton: { padding: 12 },
  // Pulled back over the gap iOS leaves between bar items, to sit close to
  // the back button.
  title: {
    marginLeft: -8,
  },
  name: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 17,
    fontWeight: "700",
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  meta: {
    color: colors.muted,
    fontSize: 13,
    flexShrink: 1,
  },
  diffInline: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  diffAdd: {
    color: colors.additions ?? "#00D492",
    fontFamily: MONO_FONT,
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  diffDel: {
    color: colors.deletions ?? "#FF6467",
    fontFamily: MONO_FONT,
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
}));
