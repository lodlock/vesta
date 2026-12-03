/**
 * The assistant-side bubble for a turn that produced no answer.
 *
 * It exists so that a terminal pre-answer failure COMPLETES the turn in the
 * thread. Before it, the red banner at the top of the screen was the only sign:
 * the user's message sat alone with nothing under it, which is exactly what an
 * in-flight generation and a silently dropped turn also look like.
 *
 * Three things it deliberately is not:
 *
 *   - **Not model output.** There was no generation. Nothing here renders
 *     `message.content` (which is empty on such a message) and nothing renders
 *     Markdown, so no prose can arrive looking like an answer. The words come
 *     from `describeTurnFailure`, a pure bilingual renderer over the structured
 *     record, so the same failure reads correctly in either language without a
 *     stored string.
 *   - **Not a receipt.** It states what LODNARB did NOT do — refused to continue,
 *     loaded no fallback model — and prints a cleanup line only when cleanup
 *     was actually reached. A fact the record does not hold prints no line.
 *   - **Not a retry affordance.** The user's next message is the retry, and the
 *     executor's rules decide what happens then. A button here would be a
 *     second path into a run whose cleanup is by definition unaccounted for.
 *
 * An injected failure says so in its own banded line, because the seam works in
 * release builds and an unmarked synthetic failure is indistinguishable from a
 * real fault on the one screen a tester is looking at.
 */

import React, { useMemo, useState } from "react";
import { View, Text, StyleSheet, TouchableOpacity } from "react-native";
import { describeTurnFailure, type TurnFailure } from "../lib/llm/turn-failure";
import type { Language } from "../lib/orchestrator/types";
import { colors, radii, spacing, typography } from "../lib/theme";

interface Props {
  failure: TurnFailure;
  language: Language;
}

export function TurnFailureNotice({ failure, language }: Props) {
  const copy = useMemo(() => describeTurnFailure(failure, language), [failure, language]);
  // The machine facts are collapsed by default: the first two lines are what a
  // user needs, and the verbatim backend error is what a tester needs.
  const [detailsOpen, setDetailsOpen] = useState(false);

  return (
    <View style={styles.card} accessibilityRole="summary">
      {copy.testInjection && (
        <View style={styles.injection}>
          <Text style={styles.injectionText}>{copy.testInjection}</Text>
        </View>
      )}

      <Text style={styles.title}>{copy.title}</Text>
      <Text style={styles.body}>{copy.body}</Text>

      <TouchableOpacity
        onPress={() => setDetailsOpen((v) => !v)}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={language === "it" ? "Dettagli tecnici" : "Technical details"}
      >
        <Text style={styles.disclosure}>
          {detailsOpen
            ? language === "it"
              ? "▾ Dettagli"
              : "▾ Details"
            : language === "it"
              ? "▸ Dettagli"
              : "▸ Details"}
        </Text>
      </TouchableOpacity>
      {detailsOpen &&
        copy.details.map((line) => (
          <Text key={line} style={styles.detail}>
            {line}
          </Text>
        ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.error,
    backgroundColor: colors.errorBg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  injection: {
    marginBottom: spacing.sm,
    paddingBottom: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.warning,
  },
  injectionText: {
    ...typography.caption,
    color: colors.warning,
    fontWeight: "700",
  },
  title: {
    ...typography.bodySmall,
    color: colors.error,
    fontWeight: "700",
    marginBottom: spacing.xs,
  },
  body: {
    ...typography.bodySmall,
    color: colors.assistantText,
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
