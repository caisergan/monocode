import { Redirect, useLocalSearchParams } from "expo-router";

import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";

// Legacy /agents modal route: redirects straight into the lead session with
// the half-screen Agents Panel open.
export default function AgentsRoute() {
  const { projectId, sessionId } = useLocalSearchParams<{
    projectId: string;
    sessionId: string;
  }>();
  const { projects, allProjects, chats } = useWorkspace();
  const project =
    projectForRoute(projects, projectId, chats) ??
    projectForRoute(allProjects, projectId, chats);

  if (!project || !sessionId) return <Redirect href="/" />;

  return (
    <Redirect
      href={{
        pathname: "/project/[projectId]/session/[sessionId]",
        params: { projectId: project.id, sessionId, openAgents: "1" },
      }}
    />
  );
}
