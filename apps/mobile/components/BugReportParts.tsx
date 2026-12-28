// Small shared pieces of the bug report screens.

import { StyleSheet, Text, TouchableOpacity } from "react-native";
import { colors, radii, spacing, typography } from "../lib/theme";

export function BugButton({ label, onPress, primary, danger, disabled, selected, testID }: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** Set for one of several choices. */
  selected?: boolean;
  testID: string;
}) {
  const filled = primary || selected;
  return (
    <TouchableOpacity
      style={[bug.button, filled && bug.filled, disabled && bug.disabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled, ...(selected === undefined ? {} : { selected }) }}
      testID={testID}
    >
      <Text style={[bug.buttonText, danger && { color: colors.error }, filled && { color: colors.onAccent }]}>{label}</Text>
    </TouchableOpacity>
  );
}

export const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const bug = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.md },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    padding: spacing.lg, gap: spacing.sm },
  selectedCard: { borderColor: colors.accent, borderWidth: 1.5 },
  heading: { ...typography.body, color: colors.textPrimary, fontWeight: "600" },
  text: { ...typography.bodySmall, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  error: { ...typography.bodySmall, color: colors.error },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 48 },
  grow: { flex: 1 },
  button: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.lg, borderRadius: radii.sm, borderWidth: 1,
    borderColor: colors.border, backgroundColor: colors.surface },
  filled: { backgroundColor: colors.accent, borderColor: colors.accent },
  disabled: { opacity: 0.5 },
  buttonText: { ...typography.bodySmall, color: colors.accent, fontWeight: "600" },
  mono: { ...typography.caption, color: colors.textPrimary, fontFamily: "monospace" },
});
