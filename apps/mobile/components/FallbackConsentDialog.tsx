// The confirmation shown before LODNARB switches models mid-turn.
//
// It says four things, and none of them is "this will work":
//
//   what failed      the model the turn ran on, and the lane it ran on
//   why              the primary failure, in the backend's own words
//   what instead     the exact fallback model and its lane
//   how sure         the profile's own capability label and its reason, plus
//                    any warning the capability label does not imply (a
//                    recorded chipset override, an unconfirmed compute lane)
//
// The strings all come from the proposal the executor assembled out of the
// resolved profile option, so this screen never describes a lane in words of
// its own. The button says "Use suggested for this thread", not "Continue":
// the whole point of the capability vocabulary is that Supported and
// Experimental are not promises, and a confident verb here would undo it — and
// the words "for this thread" say what the choice persists to.
//
// Three ways to say yes, and every one of them is a choice for THIS
// CONVERSATION going forward — it becomes the thread's model (its routing
// override). None of them changes the globally selected model or the fallback
// profile, and the screen says so:
//
//   Use suggested for this thread    the profile's proposal
//   Choose another fallback          every target your fallback profile
//                                    names (listed first), plus any target
//                                    the planner relates to the failed model
//                                    (same model on another lane or
//                                    representation, or a smaller family
//                                    member) — one entry per exact lane
//   Pick another model for this      any other runnable installed model, even
//   thread                           one no profile would propose
//
// Every target offered in the two lists was screened by the executor with the
// contract's own fresh admission before the dialog opened, so nothing is
// offered that the gate would refuse. Neither list is capped: the body
// scrolls. Nothing is downloaded or imported here.

import React, { useState } from "react";
import { Modal, View, Text, StyleSheet, TouchableOpacity, ScrollView } from "react-native";
import {
  fallbackConsentVisibleIn,
  useFallbackConsentStore,
} from "../lib/store/fallback-consent-store";
import type { FallbackConsentCandidate } from "../lib/llm/fallback-executor";
import { colors, radii, spacing, typography } from "../lib/theme";

type Panel = "proposal" | "alternate" | "other-model";

/**
 * Drawn only in the conversation whose turn asked (`conversationId` goes IN,
 * as for the stall-recovery prompt): the answer becomes THAT conversation's
 * thread model. Another conversation draws nothing, and navigating away
 * resolves nothing — the question is still pending, and shown, on return.
 */
export function FallbackConsentDialog({ conversationId }: { conversationId: string | null }) {
  const pending = useFallbackConsentStore((s) => s.pending);
  const resolve = useFallbackConsentStore((s) => s.resolve);
  // Which list is open. Keyed to the proposal so a new run never opens on the
  // previous run's list.
  const [panel, setPanel] = useState<{ runId: string; panel: Panel } | null>(null);

  if (!pending || !fallbackConsentVisibleIn(pending, conversationId)) return null;
  const { primary, fallback, reason } = pending;
  const alternates = pending.alternates ?? [];
  const otherModels = pending.otherModels ?? [];
  const open: Panel = panel?.runId === pending.runId ? panel.panel : "proposal";
  const show = (next: Panel) => setPanel({ runId: pending.runId, panel: next });

  const choose = (choice: "alternate" | "other-model", candidate: FallbackConsentCandidate) =>
    resolve({ granted: true, choice, key: candidate.key }, pending.runId);

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      // Android's back gesture steps back out of a list first, and only from
      // the proposal itself is it a decline, like tapping Cancel. Dismissing
      // the dialog must never leave the promise parked.
      onRequestClose={() =>
        open === "proposal" ? resolve(false, pending.runId) : show("proposal")
      }
    >
      <View style={styles.backdrop}>
        <View style={styles.card} testID="fallback-consent-card">
          <Text style={styles.title}>
            {open === "proposal"
              ? "Try a different model?"
              : open === "alternate"
                ? "Choose another fallback"
                : "Pick another model for this thread"}
          </Text>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            <Row label="Failed" value={`${primary.modelName} · ${primary.laneLabel}`} />
            {open === "proposal" && (
              <>
                <Row label="Why" value={reason} />
                <Row
                  label="Suggested by your fallback profile"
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
              </>
            )}
            {open !== "proposal" && (
              <CandidateList
                candidates={open === "alternate" ? alternates : otherModels}
                testIDPrefix={open === "alternate" ? "fallback-alternate" : "fallback-other-model"}
                onChoose={(c) => choose(open, c)}
              />
            )}
            <Text style={styles.scope} testID="fallback-consent-scope">
              Whichever you choose becomes this conversation&apos;s model from now on. The
              globally selected model and your fallback profile are not changed.
            </Text>
          </ScrollView>

          {open === "proposal" ? (
            <View style={styles.stack}>
              <TouchableOpacity
                style={[styles.button, styles.confirm]}
                onPress={() => resolve({ granted: true, choice: "suggested" }, pending.runId)}
                accessibilityRole="button"
                testID="fallback-consent-confirm"
              >
                <Text style={styles.confirmText}>Use suggested for this thread</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.button, styles.secondary, !alternates.length && styles.disabled]}
                onPress={() => show("alternate")}
                disabled={!alternates.length}
                accessibilityRole="button"
                accessibilityState={{ disabled: !alternates.length }}
                testID="fallback-consent-alternates"
              >
                <Text style={styles.secondaryText}>
                  {alternates.length
                    ? `Choose another fallback (${alternates.length})`
                    : "No other eligible fallback right now"}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.button, styles.secondary, !otherModels.length && styles.disabled]}
                onPress={() => show("other-model")}
                disabled={!otherModels.length}
                accessibilityRole="button"
                accessibilityState={{ disabled: !otherModels.length }}
                testID="fallback-consent-other-models"
              >
                <Text style={styles.secondaryText}>
                  {otherModels.length
                    ? `Pick another model for this thread (${otherModels.length})`
                    : "No other runnable model installed"}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.button, styles.cancel]}
                onPress={() => resolve(false, pending.runId)}
                accessibilityRole="button"
                testID="fallback-consent-cancel"
              >
                <Text style={styles.cancelText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.actions}>
              <TouchableOpacity
                style={[styles.button, styles.cancel]}
                onPress={() => show("proposal")}
                accessibilityRole="button"
                testID="fallback-consent-back"
              >
                <Text style={styles.cancelText}>Back</Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
}

function CandidateList({
  candidates,
  testIDPrefix,
  onChoose,
}: {
  candidates: FallbackConsentCandidate[];
  testIDPrefix: string;
  onChoose: (candidate: FallbackConsentCandidate) => void;
}) {
  return (
    <View style={styles.list}>
      {candidates.map((c) => (
        <TouchableOpacity
          key={c.key}
          style={styles.candidate}
          onPress={() => onChoose(c)}
          accessibilityRole="button"
          testID={`${testIDPrefix}-${c.key}`}
        >
          <Text style={styles.rowValue}>{`${c.modelName} · ${c.laneLabel}`}</Text>
          {c.inProfile && <Text style={styles.rowLabel}>In your fallback profile</Text>}
          <Text style={styles.rowLabel}>{c.capabilityLabel}</Text>
          {c.thinking && <Text style={styles.rowLabel}>{c.thinking}</Text>}
        </TouchableOpacity>
      ))}
    </View>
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
    maxHeight: "85%",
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
  scope: {
    ...typography.caption,
    color: colors.textSecondary,
    marginTop: spacing.xs,
  },
  list: { gap: spacing.xs },
  candidate: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.accentMuted,
    gap: 2,
  },
  stack: {
    gap: spacing.sm,
    marginTop: spacing.lg,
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
    alignItems: "center",
  },
  cancel: { backgroundColor: colors.accentMuted },
  confirm: { backgroundColor: colors.accent },
  secondary: { backgroundColor: colors.accentSoft },
  disabled: { opacity: 0.5 },
  cancelText: { ...typography.button, color: colors.textSecondary },
  confirmText: { ...typography.button, color: "#fff" },
  secondaryText: { ...typography.button, color: colors.accent },
});
