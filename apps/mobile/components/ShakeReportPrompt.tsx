// Small prompt shown after shaking the phone while LODNARB is in front.
// Rendered as a Modal so it appears above LODNARB's own dialogs and works with the keyboard open
// without unmounting the underlying screen or clearing typed text.

import React from "react";
import { Modal, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

export interface ShakeReportPromptProps {
  visible: boolean;
  onReport: () => void;
  onNotNow: () => void;
  onTurnOff: () => void;
}

export function ShakeReportPrompt({ visible, onReport, onNotNow, onTurnOff }: ShakeReportPromptProps) {
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onNotNow}
    >
      <View style={styles.backdrop} testID="shake-report-prompt">
        <View style={styles.sheet} accessibilityViewIsModal>
          <Text style={styles.title}>{t("bug.shake.title")}</Text>
          <Text style={styles.body}>{t("bug.shake.body")}</Text>
          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.button, styles.primary]}
              onPress={onReport}
              accessibilityRole="button"
              testID="shake-report-confirm"
            >
              <Text style={[styles.buttonText, styles.primaryText]}>{t("bug.shake.report")}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.button}
              onPress={onNotNow}
              accessibilityRole="button"
              testID="shake-report-not-now"
            >
              <Text style={styles.buttonText}>{t("bug.shake.notNow")}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.linkButton}
              onPress={onTurnOff}
              accessibilityRole="button"
              testID="shake-report-turn-off"
            >
              <Text style={styles.linkText}>{t("bug.shake.turnOff")}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: "center",
    padding: spacing.lg,
  },
  sheet: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  title: {
    ...typography.body,
    fontWeight: "600",
    color: colors.textPrimary,
  },
  body: {
    ...typography.bodySmall,
    color: colors.textSecondary,
  },
  actions: {
    marginTop: spacing.sm,
    gap: spacing.sm,
  },
  button: {
    minHeight: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: spacing.md,
  },
  primary: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  buttonText: {
    ...typography.button,
    color: colors.textPrimary,
  },
  primaryText: {
    color: colors.surface,
  },
  linkButton: {
    minHeight: 44,
    justifyContent: "center",
    alignItems: "center",
  },
  linkText: {
    ...typography.bodySmall,
    color: colors.textSecondary,
  },
});
