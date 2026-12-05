import { Host, HStack, Label, Menu, Picker, Spacer } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  contentShape,
  frame,
  pickerStyle,
  shapes,
  tag,
} from "@expo/ui/swift-ui/modifiers";
import { router, useGlobalSearchParams, usePathname } from "expo-router";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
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
import { plainText } from "@/features/sessions/markdownParser";
import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { HEADER_GAP, HEADER_HEIGHT } from "@/features/sessions/SessionScreen";
import { MONOCODE_MARK } from "@/ui/brand";
import { ChoiceMenu } from "@/ui/ChoiceMenu";
import { CircleButton } from "@/ui/CircleButton";
import { useWarmDitherLoading } from "@/ui/DitherLoading";
import { GradualBlur } from "@/ui/GradualBlur";
import { Icon, type IconName } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { isModalRoute } from "@/ui/SceneFade";
import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { useDrawerActions, useDrawerOpen } from "@/ui/ScenePager";
import { Shimmer } from "@/ui/Shimmer";
import {
  contentAlpha,
  radii,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
} from "@/ui/theme";

import { DrawerHostSelector } from "./DrawerHostSelector";
import { useUnreadMonos } from "./monoSeen";
import { onMonoCreated } from "./newMono";
import { pickProject } from "./projectPick";
import { relativeTime } from "./relativeTime";
import { projectForRoute, sessionRoute } from "./routing";
import type { Mono, Project, SessionSummary } from "./types";
import { useWorkspace } from "./WorkspaceProvider";

/** How far past the bottom edge the blur keeps fading. */
const FADE = 16;
/** Compact Liquid Glass header action size so Host Selector keeps room. */
const HEADER_ACTION_SIZE = 38;
/** Maximum recent top-level sessions shown in the drawer, matching WorkspaceSidebar. */
const RECENT_LIMIT = 20;
/** The Monocode mark in the header when no host name is available. */
const MARK = 34;
/** A Mono row's mascot, as a chat list's avatar. */
const AVATAR = 40;
/** The rows' inset and their own padding, so a Mono's figure lines up with
 *  the header's controls. */
const LIST_INSET = 6;
const ROW_INSET = 10;
const ROW_GAP = 14;

type Filter = "all" | "unread" | "working";
/** Which kinds the list shows. */
type Show = "both" | "monos" | "projects";

type DrawerRoute = {
  pathname: string;
  projectId: string | undefined;
  sessionId: string | undefined;
  monoId: string | undefined;
};

const EMPTY_ROUTE: DrawerRoute = {
  pathname: "",
  projectId: undefined,
  sessionId: undefined,
  monoId: undefined,
};

/** Subscribes to Expo Router only while the drawer is open so closed-drawer
 *  navigation transitions never reconcile the drawer's lists. */
function DrawerRouteObserver({
  onChange,
}: {
  onChange: (next: DrawerRoute) => void;
}) {
  const pathname = usePathname();
  const params = useGlobalSearchParams<{
    projectId?: string;
    sessionId?: string;
    monoId?: string;
  }>();
  const { projectId, sessionId, monoId } = params;
  useLayoutEffect(() => {
    onChange({ pathname, projectId, sessionId, monoId });
  }, [onChange, pathname, projectId, sessionId, monoId]);
  return null;
}

/**
 * The phone's counterpart of the desktop's rail and iPad's WorkspaceSidebar.
 * Shares the exact unified Obsidian section order:
 * Host Selector -> Inline Search -> Chats (~) -> Monos -> Projects -> Recent sessions.
 * Picking a destination switches the screen under it as the drawer shuts.
 */
export function WorkspaceDrawer() {
  const open = useDrawerOpen();
  const [route, setRoute] = useState<DrawerRoute>(EMPTY_ROUTE);
  const updateRoute = useCallback((next: DrawerRoute) => {
    setRoute((prev) =>
      prev.pathname === next.pathname &&
      prev.projectId === next.projectId &&
      prev.sessionId === next.sessionId &&
      prev.monoId === next.monoId
        ? prev
        : next,
    );
  }, []);
  return (
    <>
      {open ? <DrawerRouteObserver onChange={updateRoute} /> : null}
      <WorkspaceDrawerContent open={open} route={route} />
    </>
  );
}

const WorkspaceDrawerContent = memo(
  function WorkspaceDrawerContent({
    open,
    route,
  }: {
    open: boolean;
    route: DrawerRoute;
  }) {
  const drawer = useDrawerActions();
  // The switch's loading cover, drawn while the drawer is open to be picked from.
  useWarmDitherLoading(open);
  const insets = useSafeAreaInsets();
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const hairline =
    typeof contentAlpha === "function"
      ? contentAlpha(scheme, 0.06)
      : (colors.hairline ?? colors.stroke);
  const { chats, projects, monos: roster, sessions } = useWorkspace();
  const connection = useConnection();
  const pairing = connection?.pairing ?? null;
  const tools = useMonoTools();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [show, setShow] = useState<Show>("both");
  const unread = useUnreadMonos(pairing?.desktop.fingerprint, roster);
  const { pathname, projectId, sessionId, monoId } = route;
  const onMono = pathname.startsWith("/mono/");
  const onProject = pathname.startsWith("/project/");
  const activeMono = onMono ? monoId : undefined;
  const activeProject = onProject
    ? projectForRoute(projects, projectId, chats)?.id
    : undefined;
  const activeSession = onProject ? sessionId : undefined;
  const hasHost = Boolean(
    pairing?.desktop.name ||
      chats?.machine ||
      connection?.connections?.some((entry) => Boolean(entry.name)),
  );

  // The mono heard from last first, as a messaging app's chat list, narrowed
  // by the search and the filter.
  const needle = query.trim().toLowerCase();
  const monos = useMemo(
    () =>
      [...roster]
        .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
        .filter(
          (mono) =>
            (!needle || mono.name.toLowerCase().includes(needle)) &&
            (filter === "all" ||
              (filter === "unread" ? unread.has(mono.id) : mono.status !== "idle")),
        ),
    [roster, needle, filter, unread],
  );
  const topLevelSessions = useMemo(
    () => filterTopLevelSessions(sessions),
    [sessions],
  );
  const needsYouProjects = useMemo(() => {
    const ids = new Set<string>();
    for (const session of topLevelSessions) {
      if (sessionNeedsYou(session)) ids.add(session.projectId);
    }
    return ids;
  }, [topLevelSessions]);
  const chatsSummary = useMemo(() => {
    if (!chats) return { workingCount: 0, latestAt: 0 };
    let workingCount = 0;
    let latestAt = 0;
    for (const session of topLevelSessions) {
      if (session.projectId !== chats.id) continue;
      if (isSessionLive(session)) workingCount++;
      if (session.updatedAt > latestAt) latestAt = session.updatedAt;
    }
    return { workingCount, latestAt };
  }, [chats, topLevelSessions]);
  const chatsNeedsYou = chats ? needsYouProjects.has(chats.id) : false;
  const chatsWorking = Boolean(
    chats && (chats.busy || chatsSummary.workingCount > 0),
  );
  const hostName = pairing?.desktop.name || chats?.machine || "";
  const showChats =
    !!chats &&
    show === "both" &&
    (filter === "all" || (filter === "working" && (chatsWorking || chatsNeedsYou))) &&
    (!needle ||
      [
        "chats",
        "~",
        chats.name,
        chats.machine,
        chats.homePath,
        pairing?.desktop.name,
      ].some((field) => field?.toLowerCase().includes(needle)));
  const shownProjects = projects.filter(
    (project) =>
      (!needle || project.name.toLowerCase().includes(needle)) &&
      // A project has no replies to read, so only "All" and "Working now" keep it.
      (filter === "all" ||
        (filter === "working" &&
          (project.busy || needsYouProjects.has(project.id)))),
  );
  const recentSessions = useMemo(() => {
    if (show === "monos" || filter === "unread") return [];
    const projectIds = new Set(projects.map((project) => project.id));
    const includeChats = show === "both" && chats != null;
    const inWorkspace = topLevelSessions
      .filter((session) => {
        const isChatsSession = includeChats && session.projectId === chats.id;
        const isProjectSession = projectIds.has(session.projectId);
        if (!isChatsSession && !isProjectSession) return false;
        if (
          filter === "working" &&
          !isSessionLive(session) &&
          !sessionNeedsYou(session)
        ) {
          return false;
        }
        if (!needle) return true;
        const sourceName = isChatsSession
          ? "Chats"
          : projects.find((project) => project.id === session.projectId)?.name;
        return [
          session.title,
          sourceName,
          session.branch,
          session.modelName,
        ].some((field) => field?.toLowerCase().includes(needle));
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return inWorkspace.slice(0, RECENT_LIMIT);
  }, [show, filter, chats, projects, topLevelSessions, needle]);

  // The drawer shuts at once over a loading cover, and the next screen is
  // built only once it is shut, so building it can't hitch the motion. Same
  // kind to same kind only swaps the params, so the frame stays mounted.
  const openProject = (id: string) => {
    if (id === activeProject) return drawer.close();
    drawer.closeThen(() => {
      // The project route takes a pick in place; any other screen is replaced.
      if (!pickProject(id))
        router.replace({ pathname: "/project/[projectId]", params: { projectId: id } });
    });
  };
  const openMono = (id: string) => {
    if (id === activeMono) return drawer.close();
    // Mono to Mono only swaps the conversation in the same screen, which is
    // light enough to switch as the drawer shuts.
    if (onMono) {
      drawer.close();
      return router.setParams({ monoId: id });
    }
    drawer.closeThen(() =>
      router.replace({ pathname: "/mono/[monoId]", params: { monoId: id } }),
    );
  };
  const openSession = (session: SessionSummary) => {
    if (session.id === activeSession) return drawer.close();
    drawer.closeThen(() =>
      router.push(sessionRoute(session.projectId, session.id)),
    );
  };
  // Settings rises over the open drawer, which is still there once it's shut.
  const openSettings = () => {
    if (!isModalRoute(pathname)) router.push("/settings");
  };
  // A new Mono from its own sheet, which rises over the open drawer as
  // settings does; once made, the drawer shuts onto its chat.
  const createMono = () => {
    if (!isModalRoute(pathname)) router.push("/mono-new");
  };
  const openCreated = useRef(openMono);
  useEffect(() => {
    openCreated.current = openMono;
  });
  useEffect(() => onMonoCreated((monoId) => openCreated.current(monoId)), []);

  // Each kind under its label, as the filter lets it show.
  const listedMonos = show === "projects" ? [] : monos;
  const listedProjects = show === "monos" ? [] : shownProjects;
  const headerTop = insets.top + HEADER_GAP;
  const bottomPad = Math.max(insets.bottom, 16);
  const nothing =
    !showChats &&
    !listedMonos.length &&
    !listedProjects.length &&
    !recentSessions.length;

  return (
    // A shut drawer's mascots hold still; they move again as it opens.
    <AnimationsPaused value={!open}>
      <View
        testID="workspace-drawer"
        style={[styles.container, { paddingTop: headerTop }]}
      >
        <View style={styles.header}>
          <View style={styles.headerHost}>
            {hasHost ? (
              <DrawerHostSelector
                fallbackName={chats?.machine}
                onManageConnections={openSettings}
                onSwitchHost={drawer.close}
              />
            ) : (
              <Image
                source={MONOCODE_MARK}
                style={[styles.mark, { tintColor: colors.content }]}
                accessibilityIgnoresInvertColors
              />
            )}
          </View>
          <View style={styles.headerActions}>
            <FilterMenu filter={filter} onFilter={setFilter} show={show} onShow={setShow} />
            {/* The older desktop app can't make a Mono from the phone. */}
            {tools ? (
              <CircleButton
                icon="add"
                label="New Mono"
                onPress={createMono}
                size={HEADER_ACTION_SIZE}
              />
            ) : null}
            <CircleButton
              icon="settings"
              label="Settings"
              onPress={openSettings}
              size={HEADER_ACTION_SIZE}
            />
          </View>
        </View>

        <View style={styles.searchWrap}>
          <View style={styles.searchBox}>
            <Icon name="search" size={15} color={colors.muted} />
            <TextInput
              testID="drawer-search-input"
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

        <View style={styles.body}>
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={{ paddingTop: 4, paddingBottom: bottomPad + FADE }}
            scrollIndicatorInsets={{ bottom: bottomPad }}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
          >
            {showChats && chats ? (
              <View style={styles.list}>
                <ChatsRow
                  chats={chats}
                  hostName={hostName}
                  active={chats.id === activeProject}
                  needsYou={chatsNeedsYou}
                  working={chatsWorking}
                  workingCount={chatsSummary.workingCount}
                  latestAt={chatsSummary.latestAt}
                  onPress={openProject}
                />
              </View>
            ) : null}
            {listedMonos.length ? (
              <View style={[styles.list, showChats && styles.section]}>
                {showChats ? (
                  <View style={[styles.sectionDivider, { backgroundColor: hairline }]} />
                ) : null}
                <Text accessibilityRole="header" style={styles.sectionLabel}>
                  Monos
                </Text>
                {listedMonos.map((mono) => (
                  <MonoRow
                    key={mono.id}
                    mono={mono}
                    unread={unread.has(mono.id)}
                    active={mono.id === activeMono}
                    onPress={openMono}
                  />
                ))}
              </View>
            ) : null}
            {listedProjects.length ? (
              <View
                style={[
                  styles.list,
                  (showChats || listedMonos.length > 0) && styles.section,
                ]}
              >
                {showChats || listedMonos.length > 0 ? (
                  <View style={[styles.sectionDivider, { backgroundColor: hairline }]} />
                ) : null}
                <Text accessibilityRole="header" style={styles.sectionLabel}>
                  Projects
                </Text>
                {listedProjects.map((project) => (
                  <ProjectRow
                    key={project.id}
                    project={project}
                    active={project.id === activeProject}
                    needsYou={needsYouProjects.has(project.id)}
                    onPress={openProject}
                  />
                ))}
              </View>
            ) : null}
            {recentSessions.length ? (
              <View
                style={[
                  styles.list,
                  (showChats || listedMonos.length > 0 || listedProjects.length > 0) &&
                    styles.section,
                ]}
              >
                {showChats || listedMonos.length > 0 || listedProjects.length > 0 ? (
                  <View style={[styles.sectionDivider, { backgroundColor: hairline }]} />
                ) : null}
                <Text accessibilityRole="header" style={styles.sectionLabel}>
                  Recent sessions
                </Text>
                {recentSessions.map((session) => {
                  const isChatsSession = Boolean(chats && session.projectId === chats.id);
                  const sourceName = isChatsSession
                    ? "Chats"
                    : projects.find((project) => project.id === session.projectId)?.name;
                  return (
                    <RecentSessionRow
                      key={session.id}
                      session={session}
                      sourceName={sourceName}
                      isChats={isChatsSession}
                      active={session.id === activeSession}
                      onPress={openSession}
                    />
                  );
                })}
              </View>
            ) : null}
            {nothing ? (
              <Text style={styles.empty}>
                {needle || filter !== "all" || show !== "both"
                  ? "Nothing matches."
                  : "No Monos or projects on this phone yet."}
              </Text>
            ) : null}
          </ScrollView>
          {open ? (
            <GradualBlur edge="bottom" height={bottomPad + FADE} color={colors.drawer} />
          ) : null}
        </View>
      </View>
    </AnimationsPaused>
  );
  },
  // Bail out of parent re-renders while closed; open renders stay live.
  (prev, next) => !prev.open && !next.open && prev.route === next.route,
);

// Each with its SF Symbol for the iOS menu and its icon for Android's sheet.
const FILTERS: {
  value: Filter;
  label: string;
  symbol: "tray.full" | "circlebadge" | "bolt";
  icon: IconName;
}[] = [
  { value: "all", label: "All", symbol: "tray.full", icon: "inbox" },
  { value: "unread", label: "Unread", symbol: "circlebadge", icon: "circle" },
  { value: "working", label: "Working now", symbol: "bolt", icon: "automation" },
];

const SHOWS: {
  value: Show;
  label: string;
  symbol: "square.stack" | "person.2" | "folder";
  icon: IconName;
}[] = [
  { value: "both", label: "Monos and projects", symbol: "square.stack", icon: "layers" },
  { value: "monos", label: "Monos", symbol: "person.2", icon: "people" },
  { value: "projects", label: "Projects", symbol: "folder", icon: "folder" },
];

/** The round button beside a new Mono: a native menu of which kinds to show
 *  and which of them. Lit while either narrows the list. */
function FilterMenu({
  filter,
  onFilter,
  show,
  onShow,
}: {
  filter: Filter;
  onFilter: (value: Filter) => void;
  show: Show;
  onShow: (value: Show) => void;
}) {
  const colors = useColors();
  const on = filter !== "all" || show !== "both";
  // The SwiftUI menu has no Android view, so Android groups the same choices in a sheet.
  if (Platform.OS === "android") return (
    <ChoiceMenu label={on ? "Filter, on" : "Filter"} title="Filter" sections={[
      SHOWS.map((option) => ({
        label: option.label,
        icon: option.icon,
        selected: show === option.value,
        onPress: () => onShow(option.value),
      })),
      FILTERS.map((option) => ({
        label: option.label,
        icon: option.icon,
        selected: filter === option.value,
        onPress: () => onFilter(option.value),
      })),
    ]}>
      <LiquidView borderRadius={HEADER_ACTION_SIZE / 2} innerStyle={filterStyles.round}>
        <Icon name="filter" size={18} color={on ? colors.accent : colors.content} />
      </LiquidView>
    </ChoiceMenu>
  );
  return (
    <View>
      <LiquidView borderRadius={HEADER_ACTION_SIZE / 2} innerStyle={filterStyles.round}>
        <Icon name="filter" size={18} color={on ? colors.accent : colors.content} />
      </LiquidView>
      {/* The native menu lies over the glass, its label an invisible box of
          the button's size, as in SessionFilterMenu. */}
      <Host style={StyleSheet.absoluteFill}>
        <Menu
          modifiers={[accessibilityLabel(on ? "Filter, on" : "Filter")]}
          label={
            <HStack modifiers={[frame({ width: HEADER_ACTION_SIZE, height: HEADER_ACTION_SIZE }), contentShape(shapes.circle())]}>
              <Spacer />
            </HStack>
          }
        >
          <Picker
            selection={show}
            onSelectionChange={(next) => onShow(next as Show)}
            modifiers={[pickerStyle("inline")]}
          >
            {SHOWS.map((option) => (
              <Label key={option.value} title={option.label} systemImage={option.symbol} modifiers={[tag(option.value)]} />
            ))}
          </Picker>
          <Picker
            selection={filter}
            onSelectionChange={(next) => onFilter(next as Filter)}
            modifiers={[pickerStyle("inline")]}
          >
            {FILTERS.map((option) => (
              <Label key={option.value} title={option.label} systemImage={option.symbol} modifiers={[tag(option.value)]} />
            ))}
          </Picker>
        </Menu>
      </Host>
    </View>
  );
}

const filterStyles = StyleSheet.create({
  round: {
    width: HEADER_ACTION_SIZE,
    height: HEADER_ACTION_SIZE,
  },
});

/** Pinned project-independent Chats (~) row at the top of the drawer. */
const ChatsRow = memo(function ChatsRow({
  chats,
  hostName,
  active,
  needsYou,
  working,
  workingCount,
  latestAt,
  onPress,
}: {
  chats: Project;
  hostName: string;
  active: boolean;
  needsYou: boolean;
  working: boolean;
  workingCount: number;
  latestAt: number;
  onPress: (id: string) => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  const shown = useDrawerOpen();
  const hostSubtitle = hostName ? `~ · ${hostName}` : "~";
  const workingLabel = workingCount > 1 ? `${workingCount} working` : "Working…";
  const detail = needsYou ? "Needs you" : working ? workingLabel : hostSubtitle;
  return (
    <Pressable
      testID="drawer-chats-row"
      accessibilityRole="button"
      accessibilityLabel={`Chats, ${detail}`}
      accessibilityState={{ selected: active }}
      onPress={() => onPress(chats.id)}
      style={({ pressed }) => [styles.row, (active || pressed) && styles.rowActive]}
    >
      <View style={styles.chatsAvatar}>
        <Icon name="chat" size={20} color={colors.accent} />
      </View>
      <View style={styles.rowText}>
        <View style={styles.rowTop}>
          <Text style={styles.rowLabel} numberOfLines={1}>
            Chats
          </Text>
          {latestAt > 0 ? (
            <Text style={styles.rowTime}>{when(latestAt)}</Text>
          ) : null}
        </View>
        <View style={styles.rowTop}>
          {!needsYou && working && shown ? (
            <Shimmer
              duration={2.8}
              style={[styles.rowDetail, styles.rowDetailFill, styles.chatsWorking]}
            >
              {detail}
            </Shimmer>
          ) : (
            <Text
              style={[
                styles.rowDetail,
                styles.rowDetailFill,
                needsYou && styles.rowNeedsYou,
                !needsYou && working && styles.chatsWorking,
              ]}
              numberOfLines={1}
            >
              {detail}
            </Text>
          )}
          {needsYou ? (
            <View
              testID={`project-caution-${chats.id}`}
              style={styles.projectCautionDot}
            />
          ) : null}
        </View>
      </View>
    </Pressable>
  );
});

/** A Mono as a chat in a messaging app's list: its mascot, its name and when
 *  it was last active, and under them what it is doing or its last line. */
const MonoRow = memo(function MonoRow({
  mono,
  unread,
  active,
  onPress,
}: {
  mono: Mono;
  /** A reply it sent that the user hasn't seen. */
  unread: boolean;
  active: boolean;
  onPress: (id: string) => void;
}) {
  const styles = useStyles();
  // The shimmer only runs where it can be seen.
  const shown = useDrawerOpen();
  const detail =
    mono.status === "working"
      ? "Working…"
      : mono.status === "needs-you"
        ? "Needs you"
        : oneLine(mono.lastMessage) || "No messages yet";
  return (
    <Pressable
      testID={`drawer-mono-${mono.id}`}
      accessibilityRole="button"
      accessibilityLabel={`${mono.name}, ${detail}`}
      accessibilityState={{ selected: active }}
      onPress={() => onPress(mono.id)}
      style={({ pressed }) => [styles.row, (active || pressed) && styles.rowActive]}
    >
      <PixelMascot name={mono.mascot} color={mono.color} status={mono.status} size={AVATAR} centered />
      <View style={styles.rowText}>
        <View style={styles.rowTop}>
          <Text style={styles.rowLabel} numberOfLines={1}>
            {mono.name}
          </Text>
          {mono.lastActiveAt ? (
            <Text style={[styles.rowTime, unread && styles.rowTimeUnread]}>{when(mono.lastActiveAt)}</Text>
          ) : null}
        </View>
        <View style={styles.rowTop}>
          {mono.status === "working" && shown ? (
            <Shimmer duration={2.8} style={[styles.rowDetail, styles.rowDetailFill]}>
              {detail}
            </Shimmer>
          ) : (
            <Text
              style={[styles.rowDetail, styles.rowDetailFill, mono.status === "needs-you" && styles.rowNeedsYou]}
              numberOfLines={1}
            >
              {detail}
            </Text>
          )}
          {unread ? <View style={styles.unread} /> : null}
        </View>
      </View>
    </Pressable>
  );
});

/** When a Mono was last active, as a chat list dates its rows: the time
 *  today, Yesterday, else the day. */
export function when(at: number) {
  const date = new Date(at);
  const today = new Date();
  if (date.toDateString() === today.toDateString())
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** The start of a message as one plain line: its markdown read for its
 *  words, so **bold** shows as bold rather than its asterisks. Only as much
 *  as one line can show is read. */
export function oneLine(text: string) {
  // A reply that is only a reaction, as the chat shows it, by its emoji.
  const reaction = text.trim().match(/^<reaction>\s*(.{1,16}?)\s*<\/reaction>$/su);
  if (reaction) return `Reacted ${reaction[1]}`;
  return plainText(text.slice(0, 600));
}

/** A project as a row of the list, under the Monos: its mascot and name. */
const ProjectRow = memo(function ProjectRow({
  project,
  active,
  needsYou,
  onPress,
}: {
  project: Project;
  active: boolean;
  needsYou: boolean;
  onPress: (id: string) => void;
}) {
  const styles = useStyles();
  return (
    <Pressable
      testID={`drawer-project-${project.id}`}
      accessibilityRole="button"
      accessibilityLabel={needsYou ? `${project.name}, needs attention` : project.name}
      accessibilityState={{ selected: active }}
      onPress={() => onPress(project.id)}
      style={({ pressed }) => [styles.projectRow, (active || pressed) && styles.rowActive]}
    >
      <View style={styles.projectIcon}>
        <ProjectMascot
          project={project.path}
          name={project.mascot}
          color={project.color}
          size={24}
          active={project.busy}
        />
      </View>
      <Text style={[styles.rowLabel, styles.rowText]} numberOfLines={1}>
        {project.name}
      </Text>
      {needsYou ? (
        <View
          testID={`project-caution-${project.id}`}
          style={styles.projectCautionDot}
        />
      ) : null}
    </Pressable>
  );
});

/** A recent top-level session row at the bottom of the drawer, matching WorkspaceSidebar. */
const RecentSessionRow = memo(function RecentSessionRow({
  session,
  sourceName,
  isChats,
  active,
  onPress,
}: {
  session: SessionSummary;
  sourceName: string | undefined;
  isChats: boolean;
  active: boolean;
  onPress: (session: SessionSummary) => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  const shown = useDrawerOpen();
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
      ? "Working…"
      : rollup.running > 0
        ? `${rollup.running} working`
        : relativeTime(session.updatedAt));
  const sourceLabel = [
    sourceName,
    !isChats && session.branch ? session.branch : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Pressable
      testID={`drawer-session-${session.id}`}
      accessibilityRole="button"
      accessibilityLabel={`Open session ${session.title || "Untitled session"}`}
      accessibilityState={{ selected: active }}
      onPress={() => onPress(session)}
      style={({ pressed }) => [styles.sessionRow, (active || pressed) && styles.rowActive]}
    >
      <View style={styles.projectIcon}>
        <ProviderLogo harness={session.harness} size={18} color={colors.muted} />
      </View>
      <View style={styles.sessionBody}>
        <Text numberOfLines={2} style={styles.sessionTitle}>
          {session.title || "Untitled session"}
        </Text>
        {working && shown ? (
          <View style={styles.sessionMetaRow}>
            {sourceLabel ? (
              <Text numberOfLines={1} style={styles.sessionMeta}>
                {sourceLabel}
                {" · "}
              </Text>
            ) : null}
            <Shimmer duration={2.8} style={[styles.sessionMeta, styles.rowDetailFill]}>
              {statusText}
            </Shimmer>
          </View>
        ) : (
          <Text
            numberOfLines={1}
            style={[styles.sessionMeta, needsYou && styles.sessionMetaCaution]}
          >
            {sourceLabel ? `${sourceLabel} · ${statusText}` : statusText}
          </Text>
        )}
        {agents || blocked ? (
          <View style={styles.sessionBadges}>
            {agents ? (
              <View style={styles.sessionBadge}>
                <Icon
                  name="share"
                  size={10}
                  color={colors.orchFg ?? colors.muted}
                />
                <Text style={styles.sessionBadgeText} numberOfLines={1}>
                  {agents}
                </Text>
              </View>
            ) : null}
            {blocked ? (
              <View style={styles.sessionCautionBadge}>
                <Text style={styles.sessionCautionBadgeText} numberOfLines={1}>
                  {blocked}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
      {live || needsYou ? (
        <View
          testID={needsYou ? `drawer-session-caution-${session.id}` : undefined}
          style={[
            styles.sessionDot,
            { backgroundColor: needsYou ? colors.caution : colors.accent },
          ]}
        />
      ) : null}
    </Pressable>
  );
});

const useStyles = themedStyles((colors) => ({
  container: {
    flex: 1,
    backgroundColor: colors.drawer,
  },
  header: {
    minHeight: HEADER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingBottom: 10,
    gap: 8,
  },
  headerHost: {
    flex: 1,
    minWidth: 0,
    alignItems: "flex-start",
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  mark: {
    width: MARK,
    height: MARK,
  },
  searchWrap: {
    paddingHorizontal: 14,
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
  body: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  section: {
    marginTop: 14,
  },
  sectionDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: ROW_INSET,
    marginBottom: 12,
  },
  // Dimmed heading over each kind, inset like the rows' text.
  sectionLabel: {
    paddingHorizontal: ROW_INSET,
    marginBottom: 4,
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.3,
    textTransform: "uppercase",
  },
  pressed: {
    opacity: 0.6,
  },
  list: {
    paddingHorizontal: LIST_INSET,
    gap: 2,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: ROW_GAP,
    minHeight: 64,
    paddingLeft: ROW_INSET,
    // Clear of the scene's edge, which the drawer meets on the right.
    paddingRight: ROW_INSET + 12,
    paddingVertical: 10,
    borderRadius: radii.card - 6,
    borderCurve: "continuous",
  },
  projectRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: ROW_GAP,
    minHeight: 52,
    paddingLeft: ROW_INSET,
    paddingRight: ROW_INSET + 12,
    paddingVertical: 8,
    borderRadius: radii.row,
    borderCurve: "continuous",
  },
  projectCautionDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.caution,
  },
  // The width of a Mono's figure, so the logo above centres on it either way.
  projectIcon: {
    width: AVATAR,
    alignItems: "center",
  },
  chatsAvatar: {
    width: AVATAR,
    height: AVATAR,
    borderRadius: 12,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.inkFill06 ?? withAlpha(colors.accent, 0.16),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.inkFill10 ?? withAlpha(colors.accent, 0.28),
  },
  chatsWorking: {
    color: colors.accent,
  },
  rowActive: {
    backgroundColor: colors.selection,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  rowLabel: {
    flex: 1,
    color: colors.content,
    fontSize: 17,
    fontWeight: "600",
  },
  rowTime: {
    color: colors.muted,
    fontSize: 13,
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
  rowTimeUnread: {
    color: colors.accent,
  },
  rowDetail: {
    color: colors.muted,
    fontSize: 15,
  },
  rowDetailFill: {
    flex: 1,
  },
  rowNeedsYou: {
    color: colors.caution,
  },
  unread: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.accent,
  },
  empty: {
    paddingHorizontal: LIST_INSET + ROW_INSET,
    paddingTop: 12,
    color: colors.muted,
    fontSize: 15,
  },
  sessionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: ROW_GAP,
    minHeight: 52,
    paddingLeft: ROW_INSET,
    paddingRight: ROW_INSET + 12,
    paddingVertical: 8,
    borderRadius: radii.row,
    borderCurve: "continuous",
  },
  sessionBody: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  sessionTitle: {
    color: colors.content,
    fontSize: 14.5,
    lineHeight: 19,
    fontWeight: "500",
  },
  sessionMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    minWidth: 0,
  },
  sessionMeta: {
    color: colors.muted,
    fontSize: 12,
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
  sessionMetaCaution: {
    color: colors.caution,
    fontWeight: "600",
  },
  sessionBadges: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    marginTop: 2,
  },
  sessionBadge: {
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
  sessionBadgeText: {
    color: colors.orchFg ?? colors.muted,
    fontSize: 10.5,
    fontWeight: "500",
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
  sessionCautionBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.selection,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.caution,
  },
  sessionCautionBadgeText: {
    color: colors.caution,
    fontSize: 10.5,
    fontWeight: "600",
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
  sessionDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
}));
