import { Redirect, useLocalSearchParams } from "expo-router";
import { useState } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { SessionFrame } from "@/features/sessions/SessionScreen";
import { ProjectScreen } from "@/features/workspace/ProjectScreen";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { useNativeHeaderHeight } from "@/ui/useNativeHeaderHeight";

// One of a project's sessions, pushed over the project: the stack's native,
// translucent header over its chat, which runs under it, and its own composer,
// so the whole screen slides in and out with the push (see ProjectScreen).
export default function SessionRoute() {
  const { projectId, sessionId, leadId, openAgents } = useLocalSearchParams<{
    projectId: string;
    sessionId: string;
    leadId?: string;
    openAgents?: string;
  }>();
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const [routeDesktop] = useState(desktop);
  const hostChanged = Boolean(routeDesktop && desktop && routeDesktop !== desktop);
  const { projects, chats } = useWorkspace();
  const project = projectForRoute(projects, projectId, chats);
  const headerHeight = useNativeHeaderHeight();
  if (hostChanged) return null;
  if (!project) return <Redirect href="/" />;
  return (
    <SessionFrame nativeHeaderHeight={headerHeight}>
      <ProjectScreen
        project={project}
        sessionId={sessionId}
        leadId={leadId}
        initialOpenAgents={openAgents === "1"}
      />
    </SessionFrame>
  );
}
