import React from "react";
import { Text, StyleSheet, type StyleProp, type TextStyle } from "react-native";

import {
  thinkingBadgeLabel,
  type ThinkingCapabilityReport,
} from "../lib/models/thinking-capability";
import { colors, radii } from "../lib/theme";

/**
 * A compact badge for a model's thinking capability, or nothing.
 *
 * Nothing is the normal case, and that is the design. Only CONFIRMED_THINKING
 * and OPTIONAL_THINKING get a badge (`BADGED_CAPABILITIES`):
 *
 *   - "No thinking mode" on every ordinary instruct model would be noise, and
 *     the phrasing reads as a shortcoming rather than as a fact about a chat
 *     template. It is said in the detail line instead, with its qualifier.
 *   - UNKNOWN must stay visually quiet. A badge there would be a claim about a
 *     model nothing has managed to examine.
 *
 * It renders from the resolved CAPABILITY only, never from the evidence items,
 * so a weak file-name hint can never put a badge on screen.
 */
export function ThinkingBadge({
  report,
  style,
}: {
  report: ThinkingCapabilityReport;
  style?: StyleProp<TextStyle>;
}) {
  const label = thinkingBadgeLabel(report.capability);
  if (!label) return null;
  return (
    <Text
      accessibilityRole="text"
      accessibilityLabel={`Reasoning: ${label}`}
      style={[
        styles.badge,
        report.capability === "OPTIONAL_THINKING" ? styles.optional : styles.confirmed,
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
