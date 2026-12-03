/**
 * A ChatGPT-plan turn that did not complete: LODNARB's own sentence, its recovery action(s), and
 * the codes behind it one tap away.
 *
 * Unlike `TurnFailureNotice`, this one does offer a retry: a remote request that failed before
 * or during its stream has no local runtime or cleanup to account for, and the retry re-runs the
 * exact same lane (same profile, same model) — never another one. A usage limit offers Manage
 * usage and an explicit Try again; LODNARB never infers when the limit resets.
 *
 * Never Markdown, and never the model's words: the sentence comes from `describePlanFailure`.
 */

import React, { useState } from "react";
import { View, Text, StyleSheet, TouchableOpacity } from "react-native";
import type { Language } from "../lib/orchestrator/types";
import {
  describePlanFailure,
  PLAN_ACTION_LABELS,
  planFailureActions,
  planFailureDetail,
  type PlanFailureAction,
  type PlanTurnFailure,
} from "../lib/chatgpt-plan/plan-failure";
import { colors, radii, spacing, typography } from "../lib/theme";

interface Props {
  failure: PlanTurnFailure;
  language: Language;
  onAction?: (action: Exclude<PlanFailureAction, null>) => void;
}

export function PlanFailureNotice({ failure, language, onAction }: Props) {
  const [open, setOpen] = useState(false);
  const actions = planFailureActions(failure.kind);
  return (
    <View style={styles.card} testID="plan-failure-notice">
      <Text style={styles.body}>{describePlanFailure(failure, language)}</Text>
      {onAction && actions.length > 0 && (
        <View style={styles.actions}>
          {actions.map((a) => (
            <TouchableOpacity
              key={a}
              style={styles.action}
              onPress={() => onAction(a)}
              accessibilityRole="button"
              testID={`plan-failure-action-${a}`}
            >
              <Text style={styles.actionText}>{PLAN_ACTION_LABELS[a][language]}</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}
      <TouchableOpacity onPress={() => setOpen((v) => !v)} accessibilityRole="button">
        <Text style={styles.disclosure}>{open ? "▾ Details" : "▸ Details"}</Text>
      </TouchableOpacity>
      {open && (
        <Text style={styles.detail} selectable>
          {planFailureDetail(failure)}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warning,
    backgroundColor: colors.accentMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginTop: spacing.xs,
  },
  body: {
    ...typography.bodySmall,
    color: colors.assistantText,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  action: {
    paddingVertical: 6,
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    backgroundColor: colors.accentSoft,
  },
  actionText: {
    ...typography.caption,
    color: colors.accent,
    fontWeight: "700",
  },
  disclosure: {
    ...typography.caption,
    color: colors.textSecondary,
    fontWeight: "600",
    marginTop: spacing.sm,
  },
  detail: {
    ...typography.caption,
    color: colors.textSecondary,
    marginTop: 2,
  },
});
