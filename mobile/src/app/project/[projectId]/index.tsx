import { Redirect, useLocalSearchParams, useNavigation } from "expo-router";
import { useEffect, useState } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { SessionFrame } from "@/features/sessions/SessionScreen";
import { rememberPlace } from "@/features/workspace/lastPlace";
import { onProjectPick } from "@/features/workspace/projectPick";
import { ProjectScreen } from "@/features/workspace/ProjectScreen";
import { Timed } from "@/ui/Timed";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { useNativeHeaderHeight } from "@/ui/useNativeHeaderHeight";

// A project: a new session, and its sessions beside it, under the stack's
// native header (see ProjectScreen).
export default function ProjectRoute() {
  const { projectId } = useLocalSearchParams<{ projectId: string }>();
  const { projects, chats } = useWorkspace();
  const project = projectForRoute(projects, projectId, chats);
  const headerHeight = useNativeHeaderHeight();
  // The project picker's pick. Its own route, so the pick lands here while
  // the picker is still over it.
  const navigation = useNavigation<{
    setParams: (params: { projectId: string }) => void;
  }>();
  useEffect(
    () => onProjectPick((id) => navigation.setParams({ projectId: id })),
    [navigation],
  );
  // Where the app opens next time. Lock this route instance to the host it
  // mounted on so switching hosts can never record Host A's route (e.g. "~")
  // as Host B's lastPlace.
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const [routeDesktop] = useState(desktop);
  const hostChanged = Boolean(routeDesktop && desktop && routeDesktop !== desktop);
  const placeId = project?.id;
  useEffect(() => {
    if (!hostChanged && placeId) {
      rememberPlace(desktop, { kind: "project", id: placeId });
    }
  }, [desktop, hostChanged, placeId]);
  if (hostChanged) return null;
  if (!project) return <Redirect href="/" />;
  return (
    <Timed id="project screen">
      <SessionFrame nativeHeaderHeight={headerHeight}>
        <ProjectScreen project={project} sessionId={undefined} />
      </SessionFrame>
    </Timed>
  );
}
