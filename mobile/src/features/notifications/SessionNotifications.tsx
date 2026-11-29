import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import {
  collectAgentSessions,
  filterTopLevelSessions,
  isSessionLive,
} from "@/features/sessions/agents";
import {
  NOTIFICATION_CATEGORIES,
  useNotificationPreferences,
  type NotificationCategory,
} from "@/features/settings/notifications";
import {
  notificationRoute,
  type NotificationRouteData,
} from "@/features/workspace/routing";
import type { SessionSummary } from "@/features/workspace/types";

// Only for when the app is out of view; one landing as it comes back stays
// in the list.
Notifications.setNotificationHandler({
  handleNotification: async () => {
    const away = AppState.currentState !== "active";
    return {
      shouldShowBanner: away,
      shouldShowList: true,
      shouldPlaySound: away,
      shouldSetBadge: false,
    };
  },
});

type Seen = { live: boolean; waiting?: SessionSummary["waiting"] };
type Data = { projectId: string; sessionId: string; leadId?: string };
/** Further and further apart, for a push token that didn't come. */
const RETRY_MS = [5_000, 15_000, 45_000];
const SESSION_CHANNEL = "sessions";

/**
 * Notifications for the desktop's sessions. A desktop that can sends them
 * by push, so they arrive with the app closed: for sessions the phone
 * started, and whatever a Mono says. The phone registers its push token and
 * the categories it turned off each time it connects.
 *
 * With the older desktop app, they are local, after its own: an agent that
 * finishes, or stops for an approval or a question, from the session list
 * as the phone polls it, so only while the app runs and is out of view.
 * Tapping one opens its session or Mono.
 */
export function SessionNotifications() {
  const connection = useConnection();
  const preferences = useNotificationPreferences();
  const current = useRef(preferences);
  // Read by the effects below; kept up to date ahead of them.
  useEffect(() => {
    current.current = preferences;
  });
  // Each session (and child agent) as last seen; null until a list from the
  // desktop itself arrives, as the one cached from last time is no news.
  const seen = useRef<Map<string, Seen> | null>(null);
  // Avoid re-handling the same tapped notification response on re-renders.
  const handledResponse = useRef<string | null>(null);
  const anyOn = NOTIFICATION_CATEGORIES.some(({ id }) =>
    preferences.enabled(id),
  );
  // Android has no push credentials yet (FCM), so it keeps local alerts.
  const push = connection.catalog.push === true && Platform.OS === "ios";
  const disabled = NOTIFICATION_CATEGORIES.filter(
    ({ id }) => !preferences.enabled(id),
  )
    .map(({ id }) => id)
    .join(",");
  // Bumped once the permission prompt is answered, and on coming back from
  // system settings, where notifications may have been turned on or off.
  const [permissionCheck, setPermissionCheck] = useState(0);
  const command = useRef(connection.command);
  useEffect(() => {
    command.current = connection.command;
  });
  // Whether the desktop holds this phone's token; until it does, the phone
  // goes on posting its own alerts.
  const registered = useRef(false);

  // Ask after pairing, only when alerts are enabled and the OS allows asking.
  useEffect(() => {
    if (!anyOn || !connection.pairing) return;
    const prepare = async () => {
      // Android needs a channel before its permission prompt can appear.
      if (Platform.OS === "android") {
        await Notifications.setNotificationChannelAsync(SESSION_CHANNEL, {
          name: "Session alerts",
          importance: Notifications.AndroidImportance.DEFAULT,
        });
      }
      const settings = await Notifications.getPermissionsAsync();
      const shouldRequest =
        Platform.OS === "ios"
          ? settings.ios?.status ===
            Notifications.IosAuthorizationStatus.NOT_DETERMINED
          : settings.status !== "granted";
      if (shouldRequest && settings.canAskAgain) {
        await Notifications.requestPermissionsAsync();
      }
      setPermissionCheck((count) => count + 1);
    };
    void prepare().catch((reason) =>
      console.warn("Could not enable session notifications", reason),
    );
  }, [anyOn, connection.pairing]);

  useEffect(() => {
    if (!push) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setPermissionCheck((count) => count + 1);
    });
    return () => subscription.remove();
  }, [push]);

  // Tell the desktop where to push, or that it no longer can.
  useEffect(() => {
    if (!push || !connection.connected) return;
    let cancelled = false;
    const register = async () => {
      const settings = await Notifications.getPermissionsAsync();
      const token = settings.granted
        ? (
            await Notifications.getExpoPushTokenAsync({
              projectId: Constants.expoConfig?.extra?.eas?.projectId,
            })
          ).data
        : null;
      if (cancelled) return;
      await command.current("device.push", {
        token,
        disabled: disabled ? disabled.split(",") : [],
      });
      registered.current = token !== null;
    };
    // A token can fail to come, say while offline: try again a few times.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = (tries: number) =>
      void register().catch((reason) => {
        if (cancelled) return;
        if (tries < RETRY_MS.length) {
          timer = setTimeout(() => attempt(tries + 1), RETRY_MS[tries]);
        } else {
          console.warn("Could not register for push notifications", reason);
        }
      });
    attempt(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [push, connection.connected, disabled, permissionCheck]);

  useEffect(() => {
    if (!connection.connected) {
      seen.current = null;
      return;
    }
    const topLevel = filterTopLevelSessions(connection.catalog.sessions);
    const agents = collectAgentSessions(
      connection.catalog.sessions,
      connection.catalog.agentSessions,
    );
    const tracked = [...topLevel, ...agents];
    const before = seen.current;
    seen.current = new Map(
      tracked.map((session) => [
        session.id,
        { live: isSessionLive(session), waiting: session.waiting },
      ]),
    );
    if (!before) return;
    // In front of the user, the app itself shows what changed; the desktop
    // that pushes sends the rest.
    if (AppState.currentState === "active" || (push && registered.current))
      return;
    const preferences = current.current;
    const projects = connection.catalog.projects;
    const notified = new Set<string>();
    for (const session of tracked) {
      if (notified.has(session.id)) continue;
      const last = before.get(session.id);
      const isAgent = !!session.agentOf;
      const liveNow = isSessionLive(session);
      const needsInputNow = !!session.waiting && session.waiting !== last?.waiting;
      const finishedNow =
        !isAgent && !!last?.live && !liveNow && !session.waiting;
      const category: NotificationCategory | null = needsInputNow
        ? "agentInput"
        : finishedNow
          ? "agentFinished"
          : null;
      if (!category || !preferences.enabled(category)) continue;
      notified.add(session.id);
      const project = projects.find((entry) => entry.id === session.projectId);
      const leadId = session.agentOf?.sessionId;
      void Notifications.scheduleNotificationAsync({
        content: {
          title: isAgent
            ? `Agent ${session.agentOf!.name}`
            : session.title || "Session",
          subtitle: isAgent
            ? [project?.name, session.agentOf?.title].filter(Boolean).join(" · ") ||
              undefined
            : project?.name,
          body:
            category === "agentFinished"
              ? "Finished"
              : session.waiting === "approval"
                ? "Needs your approval"
                : "Has a question for you",
          data: {
            projectId: session.projectId,
            sessionId: session.id,
            ...(leadId ? { leadId } : {}),
          } satisfies Data,
        },
        trigger: Platform.OS === "android" ? { channelId: SESSION_CHANNEL } : null,
      });
    }
  }, [connection.connected, connection.catalog, push]);

  // A tap opens the session, child agent, or Mono, the app's last one too if it launched it.
  const response = Notifications.useLastNotificationResponse();
  useEffect(() => {
    if (response?.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER)
      return;
    const id = response.notification.request.identifier;
    if (id && handledResponse.current === id) return;
    if (id) handledResponse.current = id;
    const data = response.notification.request.content.data as
      NotificationRouteData | undefined;
    void Notifications.clearLastNotificationResponseAsync?.();
    const target = notificationRoute(data);
    if (target) router.push(target);
  }, [response]);

  return null;
}

/** Whether notifications are turned off for the app; checked again each
 *  time the app comes back from system settings. */
export function useNotificationsBlocked() {
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const check = () =>
      void Notifications.getPermissionsAsync().then((settings) =>
        setBlocked(settings.status === "denied" && !settings.canAskAgain),
      );
    check();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    return () => subscription.remove();
  }, []);
  return blocked;
}
