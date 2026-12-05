import { Redirect, useLocalSearchParams } from "expo-router";

import { SessionFrame } from "@/features/sessions/SessionScreen";
import { ProjectScreen } from "@/features/workspace/ProjectScreen";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { useNativeHeaderHeight } from "@/ui/useNativeHeaderHeight";

// A session presented as a native modal sheet over the underlying chat (e.g. a
// Mono's session card or a child agent opened from a lead session), as a file
// opens (see the root layout).
export default function SessionSheetRoute() {
  const { projectId, sessionId, leadId, title } = useLocalSearchParams<{
    projectId: string;
    sessionId: string;
    /** Parent lead ID when presenting a child agent inside the modal sheet. */
    leadId?: string;
    /** The card's title, for a session the phone's list leaves out. */
    title?: string;
  }>();
  // A Mono can start one in any of the desktop's projects, picked for the
  // phone or not.
  const { allProjects, chats } = useWorkspace();
  const project = projectForRoute(allProjects, projectId, chats);
  const headerHeight = useNativeHeaderHeight();
  if (!project || !sessionId) return <Redirect href="/" />;
  return (
    <SessionFrame nativeHeaderHeight={headerHeight} keyboardGestureArea={true}>
      <ProjectScreen
        project={project}
        sessionId={sessionId}
        leadId={leadId}
        sheet
        title={title}
      />
    </SessionFrame>
  );
}
