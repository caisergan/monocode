import { Redirect, router, Stack, useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { StyleSheet } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import { HeaderBlur, HeaderButton } from "@/features/files/codeScreen";
import { AgentRoster } from "@/features/sessions/AgentRoster";
import { SheetLayout } from "@/features/sessions/SessionScreen";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { useColors } from "@/ui/theme";

// An orchestrator lead's agent roster, presented as a native modal sheet.
export default function AgentsRoute() {
  const { projectId, sessionId } = useLocalSearchParams<{
    projectId: string;
    sessionId: string;
  }>();
  const { projects, allProjects } = useWorkspace();
  const project =
    projectForRoute(projects, projectId) ??
    projectForRoute(allProjects, projectId);
  const headerHeight = useHeaderHeight();
  const colors = useColors();

  if (!project || !sessionId) return <Redirect href="/" />;

  return (
    <GestureHandlerRootView style={styles.root}>
      <Stack.Screen
        options={{
          title: "Agents",
          headerLeft: () => (
            <HeaderButton
              icon="close"
              label="Close"
              onPress={() => router.back()}
            />
          ),
        }}
      />
      <SheetLayout top={headerHeight}>
        <AgentRoster projectId={project.id} sessionId={sessionId} />
      </SheetLayout>
      <HeaderBlur color={colors.sheet} />
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});
