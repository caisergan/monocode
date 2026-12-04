import { router, useGlobalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useConnection, useMonoTools } from "@/features/connection/ConnectionProvider";
import { PixelMascot } from "@/features/mascots/PixelMascot";
import { ProjectMascot } from "@/features/mascots/ProjectMascot";
import {
  filterTopLevelSessions,
  isSessionLive,
  leadAgentCountLabel,
  leadBlockedLabel,
  leadRollup,
  sessionNeedsYou,
  waitingLabel,
} from "@/features/sessions/agents";
import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { Icon } from "@/ui/Icon";
import { Shimmer } from "@/ui/Shimmer";
import {
  contentAlpha,
  radii,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
} from "@/ui/theme";

import { DrawerHostSelector } from "./DrawerHostSelector";
import { relativeTime } from "./relativeTime";
import { projectForRoute } from "./routing";
import { useWorkspace } from "./WorkspaceProvider";

const RECENT_LIMIT = 20;

/**
 * Persistent iPad left Obsidian rail (`#0C0D10`).
 * Shares the exact unified section order with `WorkspaceDrawer`:
 * Host Selector -> Inline Search -> Chats (~) -> Monos -> Projects -> Recent sessions.
 * Reuses the workspace catalog; opening the sidebar never starts a second watch.
 */
export function WorkspaceSidebar() {
  const styles = useStyles();
  const colors = useColors();
  const scheme = useScheme();
  const insets = useSafeAreaInsets();
  const { chats, projects, sessions, monos } = useWorkspace();
  const connection = useConnection();
  const tools = useMonoTools();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const hairline =
    typeof contentAlpha === "function"
      ? contentAlpha(scheme, 0.06)
      : (colors.hairline ?? colors.stroke);
  const hasHost = Boolean(
    connection?.pairing?.desktop.name ||
      chats?.machine ||
      connection?.connections?.some((entry) => Boolean(entry.name)),
  );
  const params = useGlobalSearchParams<{ projectId?: string; sessionId?: string; monoId?: string }>();
  const selected = projectForRoute(projects, params.projectId, chats);
  const topLevel = useMemo(() => filterTopLevelSessions(sessions), [sessions]);
  const needsYouProjects = useMemo(() => {
    const ids = new Set<string>();
    for (const session of topLevel) {
      if (sessionNeedsYou(session)) ids.add(session.projectId);
    }
    return ids;
  }, [topLevel]);

  const showChats =
    !!chats &&
    (!needle ||
      [
        "chats",
        "~",
        chats.name,
        chats.machine,
        chats.homePath,
        connection?.pairing?.desktop.name,
      ].some((field) => field?.toLowerCase().includes(needle)));

  const shownMonos = useMemo(
    () =>
      [...monos]
        .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
        .filter((mono) => !needle || mono.name.toLowerCase().includes(needle)),
    [monos, needle],
  );

  const shownProjects = useMemo(
    () =>
      projects.filter(
        (project) => !needle || project.name.toLowerCase().includes(needle),
      ),
    [projects, needle],
  );

  const recent = useMemo(() => {
    const inWorkspace = topLevel
      .filter(
        (session) =>
          (chats !== null && chats !== undefined && session.projectId === chats.id) ||
          projects.some((project) => project.id === session.projectId),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (!needle) return inWorkspace.slice(0, RECENT_LIMIT);

    return inWorkspace
      .filter((session) => {
        const sourceName =
          chats && session.projectId === chats.id
            ? "Chats"
            : projects.find((project) => project.id === session.projectId)?.name;
        return [session.title, sourceName, session.branch, session.modelName].some(
          (field) => field?.toLowerCase().includes(needle),
        );
      })
      .slice(0, RECENT_LIMIT);
  }, [topLevel, chats, projects, needle]);

  const nothingMatches =
    Boolean(needle) &&
    !showChats &&
    shownMonos.length === 0 &&
    shownProjects.length === 0 &&
    recent.length === 0;

  return (
    <View
      testID="workspace-sidebar"
      style={[
        styles.sidebar,
        {
          paddingTop: insets.top,
          paddingLeft: insets.left,
          borderRightColor: hairline,
        },
      ]}
    >
      <View style={styles.header}>
        {hasHost ? (
          <View style={styles.headerHost}>
            <DrawerHostSelector
              fallbackName={chats?.machine}
              onManageConnections={() => router.push("/settings")}
              height={36}
            />
          </View>
        ) : (
          <Text accessibilityRole="header" style={styles.heading}>Projects</Text>
        )}
        {tools ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="New Mono"
            onPress={() => router.push("/mono-new")}
            style={styles.button}
          >
            <Icon name="add" size={20} color={colors.muted} />
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Settings"
          onPress={() => router.push("/settings")}
          style={styles.button}
        >
          <Icon name="settings" size={20} color={colors.muted} />
        </Pressable>
      </View>

      <View style={styles.searchWrap}>
        <View style={styles.searchBox}>
          <Icon name="search" size={15} color={colors.muted} />
          <TextInput
            testID="sidebar-search-input"
            value={query}
            onChangeText={setQuery}
            placeholder="Search"
            placeholderTextColor={colors.muted}
            keyboardAppearance={scheme}
            returnKeyType="search"
            autoCorrect={false}
            clearButtonMode="while-editing"
            accessibilityLabel="Search workspace"
            style={styles.searchInput}
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              onPress={() => setQuery("")}
              hitSlop={6}
              style={styles.searchClear}
            >
              <Icon name="close" size={14} color={colors.muted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[styles.list, { paddingBottom: insets.bottom + 16 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {showChats && chats ? (() => {
          const needsYou = needsYouProjects.has(chats.id);
          return (
            <Pressable
              testID="sidebar-chats-row"
              accessibilityRole="button"
              accessibilityLabel={
                needsYou ? "Open Chats, needs attention" : "Open Chats"
              }
              accessibilityState={{ selected: selected?.id === chats.id }}
              onPress={() =>
                router.navigate({
                  pathname: "/project/[projectId]",
                  params: { projectId: chats.id },
                })
              }
              style={({ pressed }) => [
                styles.row,
                selected?.id === chats.id && styles.selected,
                pressed && styles.pressed,
              ]}
            >
              <Icon name="chat" size={20} color={colors.accent} />
              <Text numberOfLines={1} style={styles.title}>Chats</Text>
              <Text style={styles.tilde}>~</Text>
              {needsYou ? (
                <View
                  testID={`sidebar-project-caution-${chats.id}`}
                  style={[styles.dot, { backgroundColor: colors.caution }]}
                />
              ) : null}
              <Icon name="compose" size={16} color={colors.muted} />
            </Pressable>
          );
        })() : null}

        {shownMonos.length > 0 ? (
          <>
            {showChats ? (
              <View style={[styles.divider, { backgroundColor: hairline }]} />
            ) : null}
            <Text
              accessibilityRole="header"
              style={[styles.section, !showChats && styles.firstSection]}
            >
              Monos
            </Text>
            {shownMonos.map((mono) => {
              const working = mono.status === "working";
              const needsYou = mono.status === "needs-you";
              return (
                <Pressable
                  key={mono.id}
                  testID={`sidebar-mono-${mono.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={
                    needsYou
                      ? `Open mono ${mono.name}, needs attention`
                      : `Open mono ${mono.name}`
                  }
                  accessibilityState={{ selected: params.monoId === mono.id }}
                  onPress={() =>
                    router.navigate({
                      pathname: "/mono/[monoId]",
                      params: { monoId: mono.id },
                    })
                  }
                  style={({ pressed }) => [
                    styles.row,
                    params.monoId === mono.id && styles.selected,
                    pressed && styles.pressed,
                  ]}
                >
                  <PixelMascot
                    name={mono.mascot}
                    color={mono.color}
                    status={mono.status}
                    size={22}
                    centered
                  />
                  <View style={styles.monoText}>
                    <Text numberOfLines={1} style={styles.title}>
                      {mono.name}
                    </Text>
                    {working ? (
                      <Shimmer duration={2.8} style={styles.meta}>
                        Working…
                      </Shimmer>
                    ) : needsYou ? (
                      <Text numberOfLines={1} style={[styles.meta, styles.metaCaution]}>
                        Needs you
                      </Text>
                    ) : null}
                  </View>
                  {needsYou ? (
                    <View style={[styles.dot, { backgroundColor: colors.caution }]} />
                  ) : null}
                </Pressable>
              );
            })}
          </>
        ) : null}

        {(!needle || shownProjects.length > 0) && (hasHost || showChats || shownMonos.length > 0) ? (
          <>
            {showChats || shownMonos.length > 0 ? (
              <View style={[styles.divider, { backgroundColor: hairline }]} />
            ) : null}
            <Text
              accessibilityRole="header"
              style={[
                styles.section,
                !showChats && shownMonos.length === 0 && styles.firstSection,
              ]}
            >
              Projects
            </Text>
          </>
        ) : null}
        {shownProjects.map((project) => {
          const needsYou = needsYouProjects.has(project.id);
          return (
            <Pressable
              key={project.id}
              testID={`sidebar-project-${project.id}`}
              accessibilityRole="button"
              accessibilityLabel={
                needsYou
                  ? `Open project ${project.name}, needs attention`
                  : `Open project ${project.name}`
              }
              accessibilityState={{ selected: selected?.id === project.id }}
              onPress={() =>
                router.navigate({
                  pathname: "/project/[projectId]",
                  params: { projectId: project.id },
                })
              }
              style={({ pressed }) => [
                styles.row,
                selected?.id === project.id && styles.selected,
                pressed && styles.pressed,
              ]}
            >
              <ProjectMascot
                project={project.path}
                name={project.mascot}
                color={project.color}
                size={22}
                active={project.busy}
              />
              <Text numberOfLines={1} style={styles.title}>{project.name}</Text>
              {needsYou ? (
                <View
                  testID={`sidebar-project-caution-${project.id}`}
                  style={[styles.dot, { backgroundColor: colors.caution }]}
                />
              ) : null}
              <Icon name="compose" size={16} color={colors.muted} />
            </Pressable>
          );
        })}
        {!needle && !projects.length ? (
          <Text style={styles.empty}>No projects selected.</Text>
        ) : null}

        {!needle || recent.length > 0 ? (
          <>
            <View style={[styles.divider, { backgroundColor: hairline }]} />
            <Text accessibilityRole="header" style={styles.section}>Recent sessions</Text>
          </>
        ) : null}
        {recent.map((session) => {
          const live = isSessionLive(session);
          const needsYou = sessionNeedsYou(session);
          const rollup = leadRollup(session.orchestration);
          const waiting = waitingLabel(session.waiting);
          const blocked = leadBlockedLabel(session.orchestration);
          const agents = leadAgentCountLabel(session.orchestration);
          const working = !needsYou && (Boolean(session.busy) || rollup.running > 0);
          const statusText =
            waiting ??
            blocked ??
            (session.busy
              ? "Working"
              : rollup.running > 0
                ? `${rollup.running} working`
                : relativeTime(session.updatedAt));
          const sourceName =
            chats && session.projectId === chats.id
              ? "Chats"
              : projects.find((project) => project.id === session.projectId)?.name;
          return (
            <Pressable
              key={session.id}
              accessibilityRole="button"
              accessibilityLabel={`Open session ${session.title || "Untitled session"}`}
              accessibilityState={{ selected: params.sessionId === session.id }}
              onPress={() => {
                if (params.sessionId === session.id) return;
                router.navigate({
                  pathname: "/project/[projectId]/session/[sessionId]",
                  params: { projectId: session.projectId, sessionId: session.id },
                });
              }}
              style={({ pressed }) => [
                styles.row,
                params.sessionId === session.id && styles.selected,
                pressed && styles.pressed,
              ]}
            >
              <ProviderLogo harness={session.harness} size={18} color={colors.muted} />
              <View style={styles.session}>
                <Text numberOfLines={2} style={styles.sessionTitle}>
                  {session.title || "Untitled session"}
                </Text>
                {working ? (
                  <View style={styles.metaRow}>
                    <Text numberOfLines={1} style={styles.meta}>
                      {sourceName}
                      {" · "}
                    </Text>
                    <Shimmer duration={2.8} style={[styles.meta, styles.metaFill]}>
                      {statusText}
                    </Shimmer>
                  </View>
                ) : (
                  <Text numberOfLines={1} style={[styles.meta, needsYou && styles.metaCaution]}>
                    {sourceName}
                    {" · "}
                    {statusText}
                  </Text>
                )}
                {agents || blocked ? (
                  <View style={styles.badges}>
                    {agents ? (
                      <View style={styles.badge}>
                        <Icon
                          name="share"
                          size={10}
                          color={colors.orchFg ?? colors.muted}
                        />
                        <Text style={styles.badgeText} numberOfLines={1}>
                          {agents}
                        </Text>
                      </View>
                    ) : null}
                    {blocked ? (
                      <View style={styles.cautionBadge}>
                        <Text style={styles.cautionBadgeText} numberOfLines={1}>
                          {blocked}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
              {live || needsYou ? (
                <View
                  style={[
                    styles.dot,
                    { backgroundColor: needsYou ? colors.caution : colors.accent },
                  ]}
                />
              ) : null}
            </Pressable>
          );
        })}
        {!needle && !recent.length ? (
          <Text style={styles.empty}>No recent sessions.</Text>
        ) : null}
        {nothingMatches ? (
          <Text style={styles.empty}>Nothing matches.</Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  sidebar: {
    flex: 1,
    backgroundColor: colors.drawer,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: colors.hairline ?? colors.stroke,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 16,
    paddingRight: 8,
    paddingTop: 20,
    minHeight: 60,
    gap: 6,
  },
  headerHost: { flex: 1, minWidth: 0, alignItems: "flex-start" },
  heading: {
    flex: 1,
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
    paddingLeft: 4,
  },
  button: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  searchWrap: {
    paddingHorizontal: 12,
    paddingBottom: 10,
  },
  searchBox: {
    height: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    borderRadius: radii.row,
    borderCurve: "continuous",
    backgroundColor: colors.inkFill06 ?? colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.inkFill10 ?? colors.stroke,
  },
  searchInput: {
    flex: 1,
    height: 36,
    color: colors.content,
    fontSize: 14,
  },
  searchClear: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  list: { paddingHorizontal: 10 },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 10,
    marginTop: 14,
  },
  section: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.3,
    textTransform: "uppercase",
    marginTop: 12,
    marginBottom: 6,
    marginHorizontal: 10,
  },
  firstSection: { marginTop: 6 },
  row: {
    minHeight: 46,
    padding: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderRadius: radii.row,
    borderCurve: "continuous",
    marginBottom: 2,
  },
  selected: { backgroundColor: colors.selection },
  pressed: { backgroundColor: colors.fill },
  monoText: { flex: 1, minWidth: 0, gap: 2 },
  title: { flex: 1, color: colors.content, fontSize: 15, fontWeight: "500" },
  tilde: { color: colors.muted, fontSize: 13, fontWeight: "500" },
  session: { flex: 1, minWidth: 0, gap: 4 },
  sessionTitle: { color: colors.content, fontSize: 14, lineHeight: 19 },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    minWidth: 0,
  },
  meta: {
    color: colors.muted,
    fontSize: 11,
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
  metaFill: {
    flex: 1,
  },
  metaCaution: { color: colors.caution, fontWeight: "600" },
  badges: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    marginTop: 2,
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.orchFill ?? colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.orchBorder ?? colors.stroke,
  },
  badgeText: {
    color: colors.orchFg ?? colors.muted,
    fontSize: 10.5,
    fontWeight: "500",
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
  cautionBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.selection,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.caution,
  },
  cautionBadgeText: {
    color: colors.caution,
    fontSize: 10.5,
    fontWeight: "600",
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  empty: { color: colors.muted, fontSize: 13, marginHorizontal: 10, marginVertical: 12 },
}));
