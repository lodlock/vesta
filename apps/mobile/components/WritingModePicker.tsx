import React from "react";
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { WRITING_PRESETS } from "../lib/llm/chat-sampling";
import { joinSections, withEdit, type PromptEdit } from "../lib/orchestrator/prompt-edits";
import { DEFAULT_WRITING_TEMPERATURE, WRITING_KINDS, writingSections, type WritingMode } from "../lib/orchestrator/writing-prompt";
import type { Language } from "../lib/orchestrator/types";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

/** Turns this conversation's writing mode on or off, and sets what it writes and how freely. */
export function WritingModePicker({
  visible,
  mode,
  chatTemperature,
  language,
  prompt,
  onEditPrompt,
  onChange,
  onClose,
}: {
  visible: boolean;
  mode: WritingMode | null;
  /** Set in this chat's answer style; it then replaces the creativity. */
  chatTemperature?: number;
  language: Language;
  /** The user's own version of the instruction for this kind. */
  prompt: PromptEdit | null;
  onEditPrompt: () => void;
  /** `newCreativity`: the user chose the temperature here, not only the kind. */
  onChange: (mode: WritingMode | null, newCreativity: boolean) => void;
  onClose: () => void;
}) {
  const told = mode && joinSections(mode.kind ?? "mixed", withEdit(writingSections(language, mode.kind), prompt, language));
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.card} testID="writing-mode-picker">
          <Text style={styles.title}>{t("writing.title")}</Text>
          <ScrollView style={styles.body}>
            <Text style={styles.text}>{t("writing.explain")}</Text>
            <Text style={styles.heading}>{t("writing.kind")}</Text>
            <View style={styles.row}>
              {WRITING_KINDS.map((kind) => (
                <TouchableOpacity
                  key={kind}
                  style={[styles.chip, styles.wide, mode?.kind === kind && styles.chipOn]}
                  onPress={() => onChange({ temperature: mode?.temperature ?? DEFAULT_WRITING_TEMPERATURE, kind }, false)}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: mode?.kind === kind }}
                  testID={`writing-kind-${kind}`}
                >
                  <Text style={styles.chipText}>{t(`prompts.kind.${kind}`)}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <Text style={styles.caption}>{t(!mode ? "writing.kindHint" : mode.kind ? `writing.kind.${mode.kind}` : "writing.kind.mixed")}</Text>
            {mode && <>
            <Text style={styles.heading}>{t("writing.creativity")}</Text>
            <View style={styles.row}>
              {WRITING_PRESETS.map(({ temperature: value }) => {
                const selected = chatTemperature === undefined && mode.temperature === value;
                return (
                  <TouchableOpacity
                    key={value}
                    style={[styles.chip, selected && styles.chipOn]}
                    onPress={() => onChange({ ...mode, temperature: value }, true)}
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
            {chatTemperature !== undefined && (
              <Text style={styles.caption} testID="writing-own-temperature">{t("writing.ownTemperature", { value: chatTemperature })}</Text>
            )}
            <Text style={styles.heading}>{t("writing.instruction")}</Text>
            <Text style={styles.caption} selectable testID="writing-told">{told || t("prompts.nothing")}</Text>
            <TouchableOpacity onPress={onEditPrompt} accessibilityRole="button" style={styles.edit} testID="writing-edit-prompt">
              <Text style={styles.buttonText}>{t("writing.edit")}</Text>
            </TouchableOpacity>
            </>}
          </ScrollView>
          <View style={styles.actions}>
            {mode && (
              <TouchableOpacity
                onPress={() => onChange(null, false)}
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
      <Text style={styles.barText}>{mode.kind ? t("writing.barKind", { kind: t(`prompts.kind.${mode.kind}`) }) : t("writing.bar")}</Text>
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
  wide: { paddingHorizontal: spacing.md },
  edit: { minHeight: 48, justifyContent: "center", alignSelf: "flex-start" },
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
