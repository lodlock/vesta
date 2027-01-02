// The provenance line under an assistant message.
//
// Visually secondary on purpose: the answer is the content, this is a footnote
// about how it was produced. It is muted, one size smaller than the smallest
// body text, and it never shows a placeholder — a metric the runtime did not
// report simply has no segment, because a "—" in a tok/s position reads as a
// measurement of zero rather than as an absence.
//
// One component for every producer. A model message has a `generation` record
// and renders exactly as it always has; its `producer` record adds rows to the
// expanded view only when the router was consulted or an action was involved.
// A deterministic or router-handled message has no generation — no model ran —
// and renders its producer record alone: "Deterministic · scheduling parser" /
// "set_timer · executed · router not invoked".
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
  computeChangeNotice,
  fallbackNotice,
  uncheckedNotice,
  fallbackSessionNotice,
  generationMetadataRows,
  remoteModelMismatchNotice,
  threadRoutingNotice,
  type GenerationMetadata,
  type MetadataVisibility,
} from "../lib/llm/generation-metadata";
import {
  messageProducerRows,
  producerAddsToModelRows,
  producerAttributionNotice,
  producerCompactSegments,
  type MessageProducer,
} from "../lib/orchestrator/message-producer";
import type { ActionLifecycle } from "../lib/orchestrator/action-wording";
import { colors, radii, typography } from "../lib/theme";

interface Props {
  /** The model run that generated the message. Absent when no model ran. */
  metadata?: GenerationMetadata;
  /** What handled the turn. The whole record when `metadata` is absent. */
  producer?: MessageProducer;
  /**
   * Where the message's action stands now, from its stored tool result: what became of a
   * proposal the user answered after the producer record was frozen (BUGS #123). Undefined
   * when the message carries no action or it is still awaiting confirmation.
   */
  actionState?: ActionLifecycle;
  visibility: MetadataVisibility;
}

export function GenerationMetadataLine({ metadata, producer, actionState, visibility }: Props) {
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

  // A message no model generated is described by its producer alone. A model producer with no
  // generation record has nothing to summarize, and nothing is invented in its place.
  const producerOnly = !metadata && producer ? producerCompactSegments(producer, actionState) : null;
  if (!metadata && !producerOnly) return null;

  const { modelName, metrics } = metadata
    ? compactMetadataSegments(metadata)
    : { modelName: producerOnly!.title, metrics: producerOnly!.detail };
  const producerRows =
    expanded && producer && (!metadata || producerAddsToModelRows(producer))
      ? messageProducerRows(producer, actionState)
      : [];
  const rows = expanded ? [...(metadata ? generationMetadataRows(metadata) : []), ...producerRows] : [];
  // Shown in BOTH modes, because the model named above is not the one the user
  // selected and nothing else on a collapsed line would say so. Null on every
  // ordinary turn, which is almost all of them.
  const fallback = metadata ? fallbackNotice(metadata) : null;
  // The quieter sibling: this turn did not switch models, it ran on a session
  // an earlier turn's fallback opened and nothing has reloaded since. At most
  // one of the two is ever non-null (`fallbackSessionNotice` returns null when
  // `fallback` is set), so a message never carries both.
  const fallbackSession = metadata ? fallbackSessionNotice(metadata) : null;
  // The conversation's own model choice, when it has one. Independent of the
  // two above: a thread's target can itself have fallen back.
  const threadRouting = metadata ? threadRoutingNotice(metadata) : null;
  // A remote server that answered with a different model than requested: both are named.
  const unchecked = metadata ? uncheckedNotice(metadata) : null;
  const computeChange = metadata ? computeChangeNotice(metadata) : null;
  const modelMismatch = metadata ? remoteModelMismatchNotice(metadata) : null;
  // Shown in BOTH modes, like the fallback notice: the model named above ran, but the sentence
  // in the bubble is LODNARB's own (a guard refused what the model proposed). Without it the
  // collapsed line credits the model with a refusal it never wrote (BUGS #118).
  const attribution = metadata && producer ? producerAttributionNotice(producer) : null;

  const spoken = [modelName, metrics, fallback, fallbackSession, threadRouting, unchecked, computeChange, attribution, modelMismatch]
    .filter((t): t is string => !!t)
    .join(". ");

  return (
    <View style={styles.wrap}>
      <TouchableOpacity
        onPress={() => setOverride(!expanded)}
        activeOpacity={0.7}
        accessibilityRole="button"
        // The label is the WHOLE summary, untruncated, so a screen reader announces the action
        // status, refusal and notices in full even where the model name is cut visually
        // (BUGS #122). What a tap does is the hint, and whether it is open is the state.
        accessibilityLabel={spoken}
        accessibilityHint={
          metadata
            ? expanded ? "Hides generation details" : "Shows generation details"
            : expanded ? "Hides turn details" : "Shows turn details"
        }
        accessibilityState={{ expanded }}
        testID="metadata-summary-button"
      >
        {/* Two lines, not one row of two halves.

            The first version put the name and the metrics side by side and let
            the name shrink, assuming the metrics were bounded. On a narrow
            phone they are not — "Hexagon HTP / NPU · 3.78s · 59 tok ·
            21.9 tok/s" is wider than the bubble by itself — so the name
            collapsed to "…" AND the numbers still ran past the right edge.
            Two halves cannot share a line that one of them already overflows.

            Now each line gets the full width inside the caret column, and the
            COMPUTE LABEL is what shrinks (to "CPU" / "NPU" — see
            shortComputeLabel), which removes width instead of redistributing
            it. The name is ellipsized only if the name alone cannot fit.

            What may be cut and what may not (BUGS #122): only the MODEL NAME
            and a model's PERFORMANCE summary are bounded to one line. Every
            line that states an outcome — a deterministic or routed action's
            status, a refusal, an attribution, a fallback or model-mismatch
            notice — wraps in full at any width and font scale, because a
            refusal reason or an action status that ends in "…" is not
            readable at all. */}
        <View style={styles.summaryRow} testID="metadata-summary-row">
          <Text style={styles.caret}>{expanded ? "▾" : "▸"}</Text>
          {/* `minWidth: 0` beside `flex: 1` is what actually bounds this column
              on Android: without it a child Text's intrinsic width wins and the
              column grows past the bubble instead of ellipsizing inside it. */}
          <View style={styles.summaryLines} testID="metadata-summary-lines">
            {modelName && (
              <Text style={styles.modelName} numberOfLines={1} ellipsizeMode="tail">
                {modelName}
              </Text>
            )}
            {metrics &&
              (metadata ? (
                // A model's performance summary: compact, and nothing essential is lost if
                // it is cut (the expanded rows carry every number).
                <Text style={styles.metrics} numberOfLines={1} ellipsizeMode="tail" testID="metadata-metrics">
                  {metrics}
                </Text>
              ) : (
                // A deterministic or routed turn: this line IS the action's status. Wraps.
                <Text style={styles.metrics} testID="metadata-action-status">
                  {metrics}
                </Text>
              ))}
            {fallback && (
              <Text style={styles.fallback} testID="metadata-fallback-notice">
                {fallback}
              </Text>
            )}
            {fallbackSession && (
              <Text style={styles.fallbackSession} testID="metadata-fallback-session-notice">
                {fallbackSession}
              </Text>
            )}
            {threadRouting && (
              <Text style={styles.fallbackSession} testID="metadata-thread-routing-notice">
                {threadRouting}
              </Text>
            )}
            {unchecked && <Text style={styles.fallback} testID="metadata-unchecked-notice">{unchecked}</Text>}
            {computeChange && <Text style={styles.fallback} testID="metadata-compute-change-notice">{computeChange}</Text>}
            {attribution && (
              <Text style={styles.fallback} testID="metadata-attribution-notice">
                {attribution}
              </Text>
            )}
            {modelMismatch && (
              <Text style={styles.fallback} testID="metadata-model-mismatch-notice">
                {modelMismatch}
              </Text>
            )}
          </View>
        </View>
      </TouchableOpacity>

      {expanded && (
        <View style={styles.details}>
          {rows.map((row, i) => (
            // Indexed: a model message's rows and its producer rows are two lists, and a label
            // may legitimately appear in both ("Model" vs "Action" never does today, but a key
            // collision would silently drop a row).
            <View key={`${i}:${row.label}`} style={[styles.row, row.label === "Model" && styles.modelRow]}>
              <Text style={styles.rowLabel}>{row.label}</Text>
              <Text style={[styles.rowValue, row.label === "Model" && styles.modelValue]} selectable>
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
    alignSelf: "stretch",
    marginTop: 8,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.divider,
  },
  summaryRow: {
    flexDirection: "row",
    // Top, not centre: the caret belongs beside the first line, not floating
    // in the middle of a two-line block.
    alignItems: "flex-start",
    flexShrink: 1,
  },
  caret: {
    ...typography.caption,
    color: colors.textMuted,
    marginRight: 4,
    // Fixed: the caret is one glyph and must never be what shrinks.
    flexShrink: 0,
  },
  summaryLines: {
    // Use flexShrink (flexBasis: "auto"), NOT flex: 1 (flexBasis: 0).
    // Inside a shrink-wrapped auto-width bubble (e.g. under a short answer like
    // "Lantern"), flexBasis: 0 causes Yoga to measure wrapped italic text at a
    // different width than it is drawn, overflowing out the bottom of the bubble.
    flexShrink: 1,
    minWidth: 0,
  },
  modelName: {
    ...typography.caption,
    color: colors.textMuted,
  },
  metrics: {
    ...typography.caption,
    color: colors.textMuted,
  },
  // Warm amber rather than muted grey: a turn answered by a different model
  // than the one selected is the news on this line, and the rest of it is
  // deliberately quiet.
  fallback: {
    ...typography.caption,
    color: colors.warning,
  },
  // Muted, not amber. The switch itself was the warning; this is a standing
  // statement of fact on every later turn, and a line that shouts on every
  // message of a long conversation is a line that stops being read.
  fallbackSession: {
    ...typography.caption,
    color: colors.textMuted,
    fontStyle: "italic",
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
    minWidth: 0,
    textAlign: "right",
  },
  modelRow: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 2,
  },
  modelValue: {
    textAlign: "left",
    minWidth: 0,
  },
});
