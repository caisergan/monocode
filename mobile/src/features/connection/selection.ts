import { isChatsProject } from "@/features/workspace/types";

export type MobileSelection = { projectIds: string[]; monoIds: string[] };

/**
 * Whether monos can be picked and shown. Off for the first version, as the
 * phone has no good way to talk to them yet; monos picked before are kept in
 * the selection, so they come back when this is turned on.
 */
export const MONOS_ENABLED = true;
export function normalizeSelection(value: unknown): MobileSelection | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (!Array.isArray(item.projectIds) || !Array.isArray(item.monoIds))
    return null;
  const ids = (values: unknown[]) => [
    ...new Set(
      values.filter((value): value is string => typeof value === "string"),
    ),
  ];
  return { projectIds: ids(item.projectIds), monoIds: ids(item.monoIds) };
}
export function selectedWorkspace<
  T extends {
    projects: { id: string; isChats?: boolean }[];
    monos: { id: string }[];
    sessions: { projectId: string; monoId?: string }[];
    agentSessions?: { projectId: string; monoId?: string }[];
  },
>(catalog: T, selection: MobileSelection | null) {
  const projects = new Set(selection?.projectIds ?? []);
  const monos = new Set(MONOS_ENABLED ? (selection?.monoIds ?? []) : []);
  const chats =
    (catalog.projects.find((project) => isChatsProject(project)) as
      | T["projects"][number]
      | undefined) ?? null;
  const matches = (session: { projectId: string; monoId?: string }) =>
    (chats !== null && session.projectId === chats.id) ||
    projects.has(session.projectId) ||
    (!!session.monoId && monos.has(session.monoId));
  return {
    ...catalog,
    chats,
    projects: catalog.projects.filter(
      (project) => !isChatsProject(project) && projects.has(project.id),
    ) as T["projects"],
    monos: catalog.monos.filter((mono) => monos.has(mono.id)) as T["monos"],
    sessions: catalog.sessions.filter(matches) as T["sessions"],
    ...(catalog.agentSessions
      ? {
          agentSessions: catalog.agentSessions.filter(matches) as NonNullable<
            T["agentSessions"]
          >,
        }
      : {}),
  };
}
