import { Alert } from "react-native";

/**
 * Asks before stopping a lead together with its agents, wherever the phone
 * offers it: the session's menu and the Now working deck.
 */
export function confirmStopLeadAndAgents(onStop: () => void) {
  Alert.alert(
    "Stop lead and all agents?",
    "This stops the lead and any running child agents.",
    [
      { text: "Cancel", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: onStop },
    ],
  );
}
