// Ends the load of a model on the NPU engine, which may wait for Android to free memory. The other
// engines cannot be stopped in the middle of a load, so there the button is not shown.

import { StyleSheet, Text, TouchableOpacity } from "react-native";
import { useBigMoeActivity } from "../lib/bigmoe/activity";
import { bigMoeBackend } from "../lib/llm/backends/bigmoe-instance";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

export function CancelLoad() {
  const { phase } = useBigMoeActivity();
  if (phase !== "starting" && phase !== "loading") return null;
  const cancel = async () => {
    // So that the chat does not start the next load by itself.
    if (!(await bigMoeBackend.cancelLoad())) return;
    const { useChatStore } = require("../lib/store/chat-store") as typeof import("../lib/store/chat-store");
    useChatStore.setState({ modelResting: "cancelled" });
  };
  return (
    <TouchableOpacity accessibilityRole="button" onPress={() => { cancel().catch((err) => console.warn("[bigmoe] load not cancelled:", err)); }}
      style={styles.button} testID="cancel-load">
      <Text style={styles.text}>{t("load.cancel")}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  button: { minHeight: 48, justifyContent: "center", alignSelf: "flex-start", paddingRight: spacing.lg },
  text: { ...typography.button, color: colors.accent },
});
