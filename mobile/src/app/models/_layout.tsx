import { useMemo } from "react";
import { router, Stack } from "expo-router";

import {
  modalStackOptions,
  sheetScreenLayout,
} from "@/features/files/codeScreen";
import { ModalSheet } from "@/ui/ModalSheet";
import { useColors } from "@/ui/theme";

// The model picker: an adaptive modal sheet with a grabber. Its index screen
// renders the unified Command Deck header (Model + Quota Ring + Inline Search + Done),
// while the pushed `options` screen remains reachable for deep links.
export default function ModelsLayout() {
  const colors = useColors();
  const screenOptions = useMemo(() => modalStackOptions(colors), [colors]);
  const screenLayout = useMemo(
    () => sheetScreenLayout(colors.sheet),
    [colors.sheet],
  );
  return (
    <ModalSheet onClose={() => router.back()}>
      <Stack screenOptions={screenOptions} screenLayout={screenLayout}>
        <Stack.Screen
          name="index"
          options={{
            headerShown: false,
            contentStyle: { backgroundColor: colors.sheet },
          }}
        />
        <Stack.Screen name="options" options={{ title: "Options" }} />
      </Stack>
    </ModalSheet>
  );
}
