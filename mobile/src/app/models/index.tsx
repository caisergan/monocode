import { router, useLocalSearchParams } from "expo-router";

import { ModelList } from "@/features/models/ModelPicker";
import { reportsProviderUsage } from "@/features/models/useAccountUsage";
import type { Harness } from "@/features/workspace/types";

// Unified single-surface model picker with inline search, slidable multi-provider
// usage deck, pinned active configuration deck, and horizontal provider rail.
export default function ModelsScreen() {
  const params = useLocalSearchParams<{
    projectId: string;
    sessionId?: string;
    expandUsage?: string;
    usageProvider?: string;
  }>();
  const initialUsageOpen = params.expandUsage === "1";
  const initialUsageProvider = reportsProviderUsage(params.usageProvider)
    ? (params.usageProvider as Harness)
    : undefined;

  return (
    <ModelList
      projectId={params.projectId}
      sessionId={params.sessionId}
      query=""
      showHeader
      initialUsageOpen={initialUsageOpen}
      initialUsageProvider={initialUsageProvider}
      onClose={() => router.back()}
      onOpenOptions={() =>
        router.push({
          pathname: "/models/options",
          params: {
            projectId: params.projectId,
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          },
        })
      }
    />
  );
}
