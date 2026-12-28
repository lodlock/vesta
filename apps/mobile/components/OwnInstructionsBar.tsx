import { StyleSheet, Text, TouchableOpacity } from "react-native";
import { isEdited, type PromptEdit } from "../lib/orchestrator/prompt-edits";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

/** Says above the chat that the user's own instructions apply, and leads to what the model is sent. */
export function OwnInstructionsBar({ edit, onPress }: { edit: PromptEdit | null; onPress: () => void }) {
  if (!isEdited(edit)) return null;
  const own = edit!.own.filter((s) => !edit!.off.includes(s.id)).map((s) => s.text.trim()).join(" · ");
  return (
    <TouchableOpacity style={styles.bar} onPress={onPress} accessibilityRole="button" testID="own-instructions-bar">
      <Text style={styles.text} numberOfLines={2}>{own ? t("prompts.barOwn", { text: own }) : t("prompts.bar")}</Text>
      <Text style={styles.action}>{t("prompts.showSent")}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 48, paddingHorizontal: spacing.lg,
    backgroundColor: colors.surface, borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  text: { ...typography.caption, color: colors.textSecondary, flex: 1 },
  action: { ...typography.button, color: colors.accent },
});
