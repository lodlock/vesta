import React from "react";
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { WRITING_PRESETS } from "../lib/llm/chat-sampling";
import { buildWritingPrompt, type WritingMode } from "../lib/orchestrator/writing-prompt";
import type { Language } from "../lib/orchestrator/types";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

/** Turns this conversation's writing mode on or off and sets how freely it writes. */
export function WritingModePicker({
  visible,
  mode,
  chatTemperature,
  language,
  onChange,
  onClose,
}: {
  visible: boolean;
  mode: WritingMode | null;
  /** Set in this chat's answer style; it then replaces the creativity. */
  chatTemperature?: number;
  language: Language;
  onChange: (mode: WritingMode | null) => void;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.card} testID="writing-mode-picker">
          <Text style={styles.title}>{t("writing.title")}</Text>
          <ScrollView style={styles.body}>
            <Text style={styles.text}>{t("writing.explain")}</Text>
            <Text style={styles.heading}>{t("writing.creativity")}</Text>
            <View style={styles.row}>
              {WRITING_PRESETS.map(({ temperature: value }) => {
                const selected = chatTemperature === undefined && mode?.temperature === value;
                return (
                  <TouchableOpacity
                    key={value}
                    style={[styles.chip, selected && styles.chipOn]}
                    onPress={() => onChange({ temperature: value })}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    testID={`writing-temperature-${value}`}
                  >
                    <Text style={styles.chipText}>{value.toFixed(1)}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            <Text style={styles.caption}>{t("writing.creativityHint")}</Text>
            {mode && chatTemperature !== undefined && (
              <Text style={styles.caption} testID="writing-own-temperature">{t("writing.ownTemperature", { value: chatTemperature })}</Text>
            )}
            <Text style={styles.heading}>{t("writing.instruction")}</Text>
            <Text style={styles.caption} selectable>{buildWritingPrompt(language)}</Text>
          </ScrollView>
          <View style={styles.actions}>
            {mode && (
              <TouchableOpacity
                onPress={() => onChange(null)}
                accessibilityRole="button"
                style={styles.button}
                testID="writing-mode-off"
              >
                <Text style={styles.buttonText}>{t("writing.turnOff")}</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={onClose}
              accessibilityRole="button"
              style={styles.button}
              testID="writing-mode-close"
            >
              <Text style={styles.buttonText}>{t("writing.close")}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** Says above the chat that the mode is on, because actions do not run while it is. */
export function WritingModeBar({ mode, onPress }: { mode: WritingMode | null; onPress: () => void }) {
  if (!mode) return null;
  return (
    <TouchableOpacity style={styles.bar} onPress={onPress} accessibilityRole="button" testID="writing-mode-bar">
      <Text style={styles.barText}>{t("writing.bar")}</Text>
      <Text style={styles.barAction}>{t("writing.change")}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "center", padding: spacing.lg },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.lg, maxHeight: "85%" },
  title: { ...typography.body, fontWeight: "700", color: colors.textPrimary, marginBottom: spacing.sm },
  body: { flexGrow: 0 },
  text: { ...typography.body, color: colors.textPrimary },
  heading: { ...typography.body, fontWeight: "700", color: colors.textPrimary, marginTop: spacing.md, marginBottom: spacing.sm },
  caption: { ...typography.caption, color: colors.textSecondary },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginBottom: spacing.sm },
  chip: {
    minWidth: 56,
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.accentMuted,
  },
  chipOn: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  chipText: { ...typography.body, color: colors.textPrimary },
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: spacing.sm, marginTop: spacing.lg },
  button: {
    minHeight: 48,
    justifyContent: "center",
    paddingHorizontal: spacing.lg,
    borderRadius: radii.sm,
    backgroundColor: colors.accentMuted,
  },
  buttonText: { ...typography.button, color: colors.accent },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.accentMuted,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  barText: { ...typography.caption, color: colors.textSecondary, flex: 1 },
  barAction: { ...typography.caption, color: colors.accent, fontWeight: "600" },
});
