import React from "react";
import { Text, StyleSheet, TouchableOpacity, View, type StyleProp, type ViewStyle } from "react-native";

import {
  THINKING_PREFERENCE_LABELS,
  type ThinkingPreference,
  type ThinkingSwitchControl,
} from "../lib/models/thinking-capability";
import { colors, radii, spacing, typography } from "../lib/theme";

/**
 * The per-model reasoning control, or nothing.
 *
 * Nothing is the normal case. It renders ONLY when `thinkingSwitchControl`
 * says the switch can actually reach the model AND the lane can show what the
 * runtime did with it — the capability is OPTIONAL_THINKING, a switch variable
 * was read from THIS artifact's own chat template, the lane passes the value
 * to the runtime, and the lane is attested. A value that is demonstrably sent
 * but whose effect nothing can observe is not a reliable user-facing control,
 * which is why both GenieX lanes render no switch. Deciding that here
 * would be the wrong place twice over: the rule is pure and belongs with the
 * evidence, and a component that decides its own existence is a component that
 * can be given a reason and ignore it.
 *
 * ## Why three choices and not a two-way toggle
 *
 * "Model default" is a real, distinct answer and the one every model starts
 * at: LODNARB sends NOTHING to the runtime for it, so the model's own template
 * default stands rather than LODNARB's restatement of what it believes that
 * default to be. A two-state toggle would have to pick one of them as the
 * initial position, which would silently make every switchable model LODNARB's
 * choice on first render.
 */
export function ThinkingSwitch({
  control,
  preference,
  onChange,
  disabled,
  style,
}: {
  control: ThinkingSwitchControl;
  preference: ThinkingPreference;
  onChange: (next: ThinkingPreference) => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  if (!control.exposed) return null;
  const options: { value: ThinkingPreference; label: string }[] = [
    { value: null, label: "Model default" },
    { value: "on", label: THINKING_PREFERENCE_LABELS.on },
    { value: "off", label: THINKING_PREFERENCE_LABELS.off },
  ];
  return (
    <View style={[styles.wrap, style]}>
      <View style={styles.row} accessibilityRole="radiogroup">
        {options.map((option) => {
          const selected = preference === option.value;
          return (
            <TouchableOpacity
              key={option.label}
              accessibilityRole="radio"
              accessibilityLabel={`Reasoning: ${option.label}`}
              accessibilityState={{ checked: selected, selected, disabled: !!disabled }}
              testID={`thinking-pref-${option.value ?? "default"}`}
              disabled={disabled}
              style={[styles.pill, selected && styles.pillSelected, disabled && styles.pillDisabled]}
              onPress={() => onChange(option.value)}
              activeOpacity={0.7}
            >
              <Text style={[styles.pillText, selected && styles.pillTextSelected]}>{option.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {/* What it does and what LODNARB can and cannot say about it — including,
          on a GenieX lane, that the runtime reports nothing back. */}
      <Text style={styles.note} selectable>
        {control.note} Applies to the next message; the model is not reloaded,
        and the first turn after a change re-reads the prompt once.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.xs, marginTop: spacing.xs },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs },
  pill: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    minHeight: 36,
    justifyContent: "center",
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
  },
  pillSelected: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  pillDisabled: { opacity: 0.5 },
  pillText: { ...typography.bodySmall, color: colors.textSecondary },
  pillTextSelected: { color: colors.textPrimary, fontWeight: "600" },
  note: { ...typography.bodySmall, color: colors.textSecondary },
});
