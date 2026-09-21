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
  compactMetadataSegments,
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
  // Two DIFFERENT things decide whether this row is open, and collapsing them
  // into one boolean is what broke Detailed -> Compact on device:
  //
  //   the MODE       what the setting says every row should look like. Detailed
  //                  means open, Compact means closed. It changes under the
  //                  component, at any time, for every message at once.
  //   the OVERRIDE   this one row, opened or closed by this user, by tapping
  //                  it. Null when they have not touched it.
  //
  // They were one `useState(visibility === "detailed")`, which reads the mode
  // exactly once — at mount. Every row rendered under Detailed was seeded
  // `true` and then owned that `true` forever: switching to Compact changed the
  // preference and left every existing row expanded, because a later prop
  // cannot reach an initial state. Worse, the forced expansion had silently
  // become per-message state nobody had chosen.
  //
  // So the override is stored and the mode is read, and the override is
  // DISCARDED whenever the mode changes — a new mode is a fresh instruction
  // about every row, and a tap made under the old one is not an answer to it.
  const [override, setOverride] = useState<boolean | null>(null);
  const [modeWhenSet, setModeWhenSet] = useState<MetadataVisibility>(visibility);

  // Adjusting state during render rather than in an effect: React restarts the
  // render with the new value before anything is committed, so the row is never
  // painted expanded for a frame after the user chose Compact. An effect would
  // show exactly that flash.
  if (modeWhenSet !== visibility) {
    setModeWhenSet(visibility);
    setOverride(null);
  }

  // The mode is the default; the override, when there is one, wins.
  const expanded = override ?? visibility === "detailed";

  if (visibility === "off") return null;

  const { modelName, metrics } = compactMetadataSegments(metadata);
  const rows = expanded ? generationMetadataRows(metadata) : [];

  return (
    <View style={styles.wrap}>
      <TouchableOpacity
        onPress={() => setOverride(!expanded)}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={
          expanded ? "Hide generation details" : "Show generation details"
        }
      >
        {/* One row, two texts, and the split matters. The model name is the
            only unbounded part of this line ("Qwen3 4B Instruct 2507 (NPU)"),
            so it is the only part allowed to shrink and ellipsize; the metrics
            are short, fixed in shape, and the reason anyone looks here, so they
            keep their space. One line, always: a wrapped two-line header under
            every reply is louder than the reply. */}
        <View style={styles.summaryRow}>
          <Text style={styles.caret}>{expanded ? "▾" : "▸"}</Text>
          {modelName && (
            <Text style={styles.modelName} numberOfLines={1} ellipsizeMode="tail">
              {modelName}
            </Text>
          )}
          {modelName && metrics && <Text style={styles.separator}>·</Text>}
          {metrics && (
            <Text style={styles.metrics} numberOfLines={1}>
              {metrics}
            </Text>
          )}
        </View>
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
  summaryRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  caret: {
    ...typography.caption,
    color: colors.textMuted,
    marginRight: 4,
  },
  modelName: {
    ...typography.caption,
    color: colors.textMuted,
    // Shrinks first and to nothing if it has to; `flexShrink` alone is not
    // enough on Android, where a Text's min content size otherwise wins and
    // pushes the metrics past the edge.
    flexShrink: 1,
    minWidth: 0,
  },
  separator: {
    ...typography.caption,
    color: colors.textMuted,
    marginHorizontal: 4,
  },
  metrics: {
    ...typography.caption,
    color: colors.textMuted,
    // The numbers do not shrink: they are the point of the line, and they are
    // bounded ("CPU · 49.4s · 25 tok · 9.2 tok/s") in a way a model name is not.
    flexShrink: 0,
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
