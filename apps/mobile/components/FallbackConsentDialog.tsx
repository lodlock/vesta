// The confirmation shown before Vesta switches models mid-turn.
//
// It says four things, and none of them is "this will work":
//
//   what failed      the model the user selected, and the lane it ran on
//   why              the primary failure, in the backend's own words
//   what instead     the exact fallback model and its lane
//   how sure         the profile's own capability label and its reason, plus
//                    any warning the capability label does not imply (a
//                    recorded chipset override, an unconfirmed compute lane)
//
// The strings all come from the proposal the executor assembled out of the
// resolved profile option, so this screen never describes a lane in words of
// its own. The button says "Try fallback", not "Continue": the whole point of
// the capability vocabulary is that Supported and Experimental are not
// promises, and a confident verb here would undo it.
//
// Two answers only, both terminal for this turn. There is no "always do this",
// no remembered choice and no unsafe override — the policy lives in the
// fallback profile's `askBeforeFallback` setting and nowhere else.

import React from "react";
import { Modal, View, Text, StyleSheet, TouchableOpacity, ScrollView } from "react-native";
import { useFallbackConsentStore } from "../lib/store/fallback-consent-store";
import { colors, radii, spacing, typography } from "../lib/theme";

export function FallbackConsentDialog() {
  const pending = useFallbackConsentStore((s) => s.pending);
  const resolve = useFallbackConsentStore((s) => s.resolve);

  if (!pending) return null;
  const { primary, fallback, reason } = pending;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      // Android's back gesture is a decline, like tapping Cancel. Dismissing
      // the dialog must never leave the promise parked.
      onRequestClose={() => resolve(false, pending.runId)}
    >
      <View style={styles.backdrop}>
        <View style={styles.card} testID="fallback-consent-card">
          <Text style={styles.title}>Try a different model?</Text>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            <Row label="Failed" value={`${primary.modelName} · ${primary.laneLabel}`} />
            <Row label="Why" value={reason} />
            <Row
              label="Instead"
              value={`${fallback.modelName} · ${fallback.laneLabel}`}
            />
            <Row label="Confidence" value={fallback.capabilityLabel} />
            <Row label="On what evidence" value={fallback.capabilityReason} />
            {fallback.thinking && <Row label="Thinking" value={fallback.thinking} />}
            {fallback.warnings.map((warning) => (
              <Text key={warning} style={styles.warning}>
                {warning}
              </Text>
            ))}
          </ScrollView>

          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.button, styles.cancel]}
              onPress={() => resolve(false, pending.runId)}
              accessibilityRole="button"
              testID="fallback-consent-cancel"
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.button, styles.confirm]}
              onPress={() => resolve(true, pending.runId)}
              accessibilityRole="button"
              testID="fallback-consent-confirm"
            >
              <Text style={styles.confirmText}>Try fallback</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={styles.rowValue} selectable>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "center",
    padding: spacing.lg,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.lg,
    maxHeight: "80%",
  },
  title: {
    ...typography.body,
    fontWeight: "700",
    color: colors.textPrimary,
    marginBottom: spacing.sm,
  },
  body: { flexGrow: 0 },
  bodyContent: { gap: spacing.sm },
  row: { gap: 2 },
  rowLabel: {
    ...typography.caption,
    color: colors.textMuted,
  },
  rowValue: {
    ...typography.body,
    color: colors.textPrimary,
  },
  warning: {
    ...typography.caption,
    color: colors.warning,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.sm,
    marginTop: spacing.lg,
  },
  button: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.sm,
  },
  cancel: { backgroundColor: colors.accentMuted },
  confirm: { backgroundColor: colors.accent },
  cancelText: { ...typography.button, color: colors.textSecondary },
  confirmText: { ...typography.button, color: "#fff" },
});
