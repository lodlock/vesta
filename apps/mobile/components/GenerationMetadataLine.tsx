// The provenance line under an assistant message.
//
// Visually secondary on purpose: the answer is the content, this is a footnote
// about how it was produced. It is muted, one size smaller than the smallest
// body text, and it never shows a placeholder — a metric the runtime did not
// report simply has no segment, because a "—" in a tok/s position reads as a
// measurement of zero rather than as an absence.
//
// Historical, never live. Everything rendered here comes from the message's own
// stored record; nothing reads the current model, the loaded backend or the
// diagnostics screen's latest-run slot. A conversation that ran on three
// runtimes shows three different lines, and switching models later changes none
// of them.

import React, { useState } from "react";
import { View, Text, StyleSheet, TouchableOpacity } from "react-native";
import {
  formatCompactMetadata,
  generationMetadataRows,
  type GenerationMetadata,
  type MetadataVisibility,
} from "../lib/llm/generation-metadata";
import { colors, radii, typography } from "../lib/theme";

interface Props {
  metadata: GenerationMetadata;
  visibility: MetadataVisibility;
}

export function GenerationMetadataLine({ metadata, visibility }: Props) {
  // "Detailed" is the setting's answer to how this OPENS, not a lock: the
  // expander still works in both directions from there, so one noisy message
  // can be collapsed without changing a global preference.
  const [expanded, setExpanded] = useState(visibility === "detailed");

  if (visibility === "off") return null;

  const summary = formatCompactMetadata(metadata);
  const rows = expanded ? generationMetadataRows(metadata) : [];

  return (
    <View style={styles.wrap}>
      <TouchableOpacity
        onPress={() => setExpanded((v) => !v)}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={
          expanded ? "Hide generation details" : "Show generation details"
        }
      >
        <Text style={styles.summary} numberOfLines={2}>
          {expanded ? "▾ " : "▸ "}
          {summary}
        </Text>
      </TouchableOpacity>

      {expanded && (
        <View style={styles.details}>
          {rows.map((row) => (
            <View key={row.label} style={styles.row}>
              <Text style={styles.rowLabel}>{row.label}</Text>
              <Text style={styles.rowValue} selectable>
                {row.value}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginTop: 8,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.divider,
  },
  summary: {
    ...typography.caption,
    color: colors.textMuted,
  },
  details: {
    marginTop: 6,
    padding: 8,
    borderRadius: radii.sm,
    backgroundColor: colors.accentMuted,
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
    paddingVertical: 2,
  },
  rowLabel: {
    ...typography.caption,
    color: colors.textMuted,
  },
  rowValue: {
    ...typography.caption,
    color: colors.textSecondary,
    flexShrink: 1,
    textAlign: "right",
  },
});
