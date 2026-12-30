// Switch and sensitivity controls for shake-to-report, shared by Settings and Bug Reports.

import React, { useEffect, useState } from "react";
import { StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";
import {
  DEFAULT_SETTINGS,
  getSettings,
  setSettings,
  SHAKE_SENSITIVITIES,
  subscribeBugReportSettings,
  type BugReportSettings,
  type ShakeSensitivity,
} from "../../lib/bug-reports/store";
import { t } from "../../lib/strings";
import { colors, radii, spacing, typography } from "../../lib/theme";

function readSafe(): BugReportSettings {
  try {
    return getSettings();
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function ShakeReportSettings({ showReset = false }: { showReset?: boolean }) {
  const [settings, setState] = useState<BugReportSettings>(readSafe);

  useEffect(() => subscribeBugReportSettings((next) => setState(next)), []);

  const update = (next: BugReportSettings) => {
    try {
      setSettings(next);
      setState(next);
    } catch {
      // Keep current state if the bug report database is unreadable.
    }
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.switchRow}>
        <View style={styles.grow}>
          <Text style={styles.label}>{t("bug.options.shake")}</Text>
          <Text style={styles.hint}>{t("bug.options.shakeHint")}</Text>
        </View>
        <Switch
          value={settings.shakeToReport}
          onValueChange={(shakeToReport) => update({ ...settings, shakeToReport })}
          accessibilityLabel={t("bug.options.shake")}
          testID="bug-option-shakeToReport"
        />
      </View>
      <Text style={styles.label}>{t("bug.options.shakeStrength")}</Text>
      <View style={styles.row} accessibilityRole="radiogroup">
        {SHAKE_SENSITIVITIES.map((strength: ShakeSensitivity) => {
          const selected = settings.shakeSensitivity === strength;
          return (
            <TouchableOpacity
              key={strength}
              style={[styles.chip, selected && styles.chipSelected]}
              onPress={() => update({ ...settings, shakeSensitivity: strength })}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              testID={`bug-option-shake-${strength}`}
            >
              <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                {t(`bug.shake.${strength}`)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {showReset && (
        <TouchableOpacity
          style={styles.resetButton}
          onPress={() => update({
            ...settings,
            shakeToReport: DEFAULT_SETTINGS.shakeToReport,
            shakeSensitivity: DEFAULT_SETTINGS.shakeSensitivity,
          })}
          accessibilityRole="button"
          testID="bug-shake-reset"
        >
          <Text style={styles.chipText}>{t("bug.options.reset")}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.sm, marginTop: spacing.sm },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  grow: { flex: 1, gap: 2 },
  label: { ...typography.bodySmall, color: colors.textPrimary, fontWeight: "500" },
  hint: { ...typography.caption, color: colors.textSecondary },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  chip: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    justifyContent: "center",
    alignItems: "center",
  },
  chipSelected: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  chipText: { ...typography.bodySmall, color: colors.textPrimary },
  chipTextSelected: { color: colors.accent, fontWeight: "600" },
  resetButton: {
    alignSelf: "flex-start",
    minHeight: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    justifyContent: "center",
  },
});
