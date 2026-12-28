// In the diagnostics: what the last prompt was made of.

import { StyleSheet, Text, View } from "react-native";
import { lastPromptParts } from "../lib/diagnostics/prompt-parts";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

const NAMES = {
  identity: "prompt.part.identity", noActions: "prompt.part.noActions", format: "prompt.part.format",
  rules: "prompt.part.rules", tools: "prompt.part.tools", closing: "prompt.part.closing",
  memories: "prompt.part.memories", knowledge: "prompt.part.knowledge", writing: "prompt.part.writing",
  own: "prompt.part.own", history: "prompt.part.history", message: "prompt.part.message",
} as const;

export function PromptPartsList() {
  const last = lastPromptParts();
  const row = (label: string, value: number) => (
    <View key={label} style={styles.row}>
      <Text style={styles.text}>{label}</Text>
      <Text style={styles.text}>{value.toLocaleString("en-US")}</Text>
    </View>
  );
  return (
    <View style={styles.list} testID="prompt-parts">
      <Text style={styles.title}>{t("prompt.title")}</Text>
      <Text style={styles.hint}>{t(last ? "prompt.hint" : "prompt.none")}</Text>
      {last?.parts.map((p) => row(p.id in NAMES ? t(NAMES[p.id as keyof typeof NAMES]) : p.id, p.tokens))}
      {last?.total !== undefined && row(t("prompt.total"), last.total)}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.xs, marginTop: spacing.sm },
  row: { flexDirection: "row", justifyContent: "space-between", gap: spacing.md },
  title: { ...typography.body, fontWeight: "700", color: colors.textPrimary },
  text: { ...typography.caption, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
});
