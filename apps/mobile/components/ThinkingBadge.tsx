import React from "react";
import { Text, StyleSheet, type StyleProp, type TextStyle } from "react-native";

import {
  thinkingStatus,
  thinkingStatusBadgeLabel,
  type ThinkingCapabilityReport,
} from "../lib/models/thinking-capability";
import { colors, radii } from "../lib/theme";

/**
 * A compact badge for a model's thinking STATUS, or nothing.
 *
 * Nothing is the normal case, and that is the design. Only the three statuses
 * that are a positive claim get a badge (`BADGED_STATUSES`):
 *
 *   - "No thinking mode" on every ordinary instruct model would be noise, and
 *     the phrasing reads as a shortcoming rather than as a fact about a chat
 *     template. It is said in the detail line instead, with its qualifier.
 *   - "unknown" must stay visually quiet. A badge there would be a claim about
 *     a model nothing has managed to examine.
 *
 * It renders from the derived STATUS, which is the capability AND the lane's
 * ability to attest a switch — so a QAIRT bundle that has been seen reasoning
 * reads "Thinking observed" rather than claiming a control LODNARB cannot
 * confirm. It never reads the evidence items directly, so a weak file-name
 * hint can never put a badge on screen.
 *
 * `backend` is optional and its absence is an answer: with no lane named
 * nothing can attest a switch, so the badge cannot say "optional".
 */
export function ThinkingBadge({
  report,
  backend,
  style,
}: {
  report: ThinkingCapabilityReport;
  backend?: string;
  style?: StyleProp<TextStyle>;
}) {
  const status = thinkingStatus(report, backend);
  const label = thinkingStatusBadgeLabel(status.status);
  if (!label) return null;
  return (
    <Text
      accessibilityRole="text"
      accessibilityLabel={`Reasoning: ${label}`}
      style={[
        styles.badge,
        // The one state that is a statement about LODNARB's own control is drawn
        // apart from the two that are statements about the model.
        status.status === "optional" ? styles.optional : styles.confirmed,
        style,
      ]}
    >
      {label}
    </Text>
  );
}

const styles = StyleSheet.create({
  badge: {
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radii.full,
    overflow: "hidden",
  },
  confirmed: { color: colors.accent, backgroundColor: colors.accentMuted },
  optional: { color: colors.textSecondary, backgroundColor: colors.accentMuted },
});
