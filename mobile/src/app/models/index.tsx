import { router, useLocalSearchParams } from "expo-router";

import { ModelList } from "@/features/models/ModelPicker";

// Unified single-surface model picker with inline search, slidable multi-provider
// usage deck, pinned active configuration deck, and horizontal provider rail.
export default function ModelsScreen() {
  const params = useLocalSearchParams<{
    projectId: string;
    sessionId?: string;
  }>();
  return (
    <ModelList
      projectId={params.projectId}
      sessionId={params.sessionId}
      query=""
      showHeader
      onClose={() => router.back()}
      onOpenOptions={() =>
        router.push({ pathname: "/models/options", params })
      }
    />
  );
}
