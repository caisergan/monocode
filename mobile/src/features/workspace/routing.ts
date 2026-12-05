/** Desktop project IDs are encoded paths. Expo Router also decodes local route
 * params, so a navigated project can arrive as its original filesystem path.
 * Resolve it back to the catalog entry and keep its canonical ID for RPCs. */
export function projectForRoute<T extends { id: string; path: string }>(
  projects: readonly T[],
  projectId: string | undefined,
  chats?: T | null,
): T | undefined {
  if (
    projectId !== undefined &&
    chats &&
    (chats.id === projectId || chats.path === projectId)
  ) {
    return chats;
  }
  return (
    projects.find((project) => project.id === projectId) ??
    projects.find((project) => project.path === projectId)
  );
}

/** Route target for opening a session or child agent, preserving lead context when present. */
export function sessionRoute(
  projectId: string,
  sessionId: string,
  leadId?: string,
  options?: { openAgents?: boolean },
) {
  return {
    pathname: "/project/[projectId]/session/[sessionId]" as const,
    params: {
      projectId,
      sessionId,
      ...(leadId ? { leadId } : {}),
      ...(options?.openAgents ? { openAgents: "1" } : {}),
    },
  };
}

/** Route target for opening a lead session with its Agents panel open. */
export function agentsRoute(projectId: string, sessionId: string) {
  return sessionRoute(projectId, sessionId, undefined, { openAgents: true });
}

/** Route target for opening a session or child agent inside the native pop-up modal sheet. */
export function sessionSheetRoute(
  projectId: string,
  sessionId: string,
  options?: { leadId?: string; title?: string },
) {
  return {
    pathname: "/session" as const,
    params: {
      projectId,
      sessionId,
      ...(options?.leadId ? { leadId: options.leadId } : {}),
      ...(options?.title ? { title: options.title } : {}),
    },
  };
}

export type NotificationRouteData = {
  projectId?: string;
  sessionId?: string;
  monoId?: string;
  leadId?: string;
};

/** Resolves a push or local notification payload into an Expo Router target. */
export function notificationRoute(data: NotificationRouteData | undefined) {
  if (!data) return null;
  if (data.monoId && data.projectId && data.sessionId) {
    return {
      pathname: "/session" as const,
      params: { projectId: data.projectId, sessionId: data.sessionId },
    };
  }
  if (data.monoId) {
    return {
      pathname: "/mono/[monoId]" as const,
      params: { monoId: data.monoId },
    };
  }
  if (!data.projectId || !data.sessionId) return null;
  return sessionRoute(data.projectId, data.sessionId, data.leadId);
}
