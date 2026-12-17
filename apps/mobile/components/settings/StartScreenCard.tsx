// Which layout the app uses, and so what an ordinary launch opens first. Applies at once: the
// bar changes under the user's finger, and nothing else does.

import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import type { ShellLayout } from "../../lib/navigation/destinations";
import { useShellStore } from "../../lib/navigation/shell-store";
import { shellStrings } from "../../lib/navigation/strings";
import { useChatStore } from "../../lib/store/chat-store";
import { colors, radii, spacing, typography } from "../../lib/theme";

const LAYOUTS: readonly ShellLayout[] = ["assistant", "workspace"];

export function StartScreenCard() {
  const s = shellStrings(useChatStore((st) => st.language));
  const layout = useShellStore((st) => st.layout);
  const setLayout = useShellStore((st) => st.setLayout);

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{s.layoutTitle}</Text>
      <Text style={styles.hint}>{s.layoutHint}</Text>
      <View style={styles.choices} accessibilityRole="radiogroup">
        {LAYOUTS.map((choice) => {
          const on = layout === choice;
          return (
            <Pressable
              key={choice}
              style={[styles.chip, on && styles.chipOn]}
              onPress={() => {
                setLayout(choice).catch(() => Alert.alert(s.layoutTitle, s.layoutSaveFailed));
              }}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              testID={`start-screen-${choice}`}
            >
              <Text style={[styles.chipText, on && styles.chipTextOn]}>{s.layoutName[choice]}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    marginBottom: spacing.xl,
  },
  title: { ...typography.body, fontWeight: "600", color: colors.textPrimary },
  hint: { ...typography.bodySmall, color: colors.textSecondary, marginTop: spacing.xs },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.md },
  chip: {
    minHeight: 48,
    justifyContent: "center",
    paddingHorizontal: spacing.lg,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  chipOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  chipText: { ...typography.button, color: colors.textPrimary },
  chipTextOn: { color: colors.onAccent },
});
