// The prompt shown when a generation has produced nothing for three minutes.
//
// It says what LODNARB can observe and nothing more:
//
//   what is silent    the model that is generating, and the lane it is on
//   for how long      this interval, and the whole wait since the dispatch
//   where it is       the engine's own generation cursor, verbatim
//   how many times    which interval this is, and how often Wait was chosen
//
// None of that is a diagnosis. LODNARB does not know whether the lane is stuck
// or merely slow on this device with this model, which is the entire reason
// this is a question rather than a timeout — so the four buttons are offered
// flat, with no recommendation and no default.
//
// Two behaviours that look like omissions and are not:
//
//   DISMISSING RESOLVES NOTHING. Android's back gesture is a no-op here, and
//   leaving the conversation unmounts this component without touching the
//   parked promise. A stall decision is about a native call that is still in
//   flight; silently reading "back" as any of the four answers would either
//   abandon a working prefill or tear down a runtime nobody asked to release.
//   The prompt is still here when the user comes back.
//
//   CONVERSATION-SCOPED. It is drawn only in the thread whose turn owns the
//   stalled generation (`stallRecoveryVisibleIn`). Another conversation shows
//   no prompt, no responding placeholder and — since #71 — no Stop button
//   either: a gesture there cannot answer a question the user has not been
//   shown. The composer still refuses a second send, which is what tells them
//   something is occupying the model.
//
// Try next fallback is disabled when the profile names no further lane, with
// the reason shown rather than a silently dead button.
//
// WHERE IT APPEARS, explicitly. `app/(shell)/index.tsx` stays mounted underneath
// a pushed route (Models, History) and behind another tab (detachInactiveScreens is off), and a React Native `Modal` is its
// own native window, so a prompt that opens while the user is on one of those
// screens is drawn over it. That is deliberate: the decision is about a native
// call that is in flight right now, and the alternative is a question nobody
// is shown until they happen to navigate back. Screen freezing
// (`enableFreeze` / `freezeOnBlur`) would suspend the host screen's tree and
// break that; it is not enabled in this app and must not be turned on for this
// dialog's sake — the fix would be hoisting the modal, not freezing less.

import React from "react";
import { Modal, View, Text, StyleSheet, TouchableOpacity, ScrollView } from "react-native";
import { useStallRecoveryStore } from "../lib/store/stall-recovery-store";
import {
  STALL_RECOVERY_CHOICES,
  describeStallRecoveryChoice,
  stallRecoveryChoiceLabel,
  stallRecoveryElapsed,
  stallRecoveryVisibleIn,
  type StallRecoveryChoice,
} from "../lib/llm/stall-recovery";
import { colors, radii, spacing, typography } from "../lib/theme";

const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;

/**
 * A clock that ticks while the dialog is up, and only while it is up.
 *
 * The prompt's own numbers are frozen at the threshold — the record needs them
 * that way — so the headline would otherwise read "No output for 180s" after
 * the user had been looking at it for ten minutes. Presentation only: nothing
 * here decides anything and the record stays authoritative. Five seconds is
 * fine for a figure rendered in whole seconds and keeps the modal from
 * re-rendering once a second for no reason.
 */
function useTicker(active: boolean): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const handle = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(handle);
  }, [active]);
  return now;
}

export function StallRecoveryDialog({
  conversationId,
}: {
  /** The thread on screen. The prompt is drawn only in its OWN thread. */
  conversationId: string | null;
}) {
  const pending = useStallRecoveryStore((s) => s.pending);
  const respond = useStallRecoveryStore((s) => s.respond);

  // The scoping rule is `lib/llm/stall-recovery.ts`'s, not this screen's, so
  // the dialog, the store's tests and the diagnostics row cannot disagree
  // about where a prompt belongs.
  const visible = stallRecoveryVisibleIn(pending, conversationId);
  // Hooks run unconditionally; the ticker is inert when nothing is drawn.
  const now = useTicker(visible);
  if (!visible || !pending) return null;
  const elapsed = stallRecoveryElapsed(pending, now);

  const canHop = pending.nextCandidate !== null;
  const disabled = (choice: StallRecoveryChoice) => choice === "next-fallback" && !canHop;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      // Deliberately a no-op. See the header: dismissing must not resolve the
      // decision as any of the four answers, and the promise stays parked.
      onRequestClose={() => {}}
    >
      <View style={styles.backdrop}>
        <View style={styles.card} testID="stall-recovery-card">
          <Text style={styles.title}>No output for {seconds(elapsed.totalSilentMs)}</Text>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            <Row label="Silent" value={`${pending.modelName} · ${pending.laneLabel}`} />
            <Row
              label="Waiting"
              value={
                `${seconds(pending.waitedThisIntervalMs)} before this prompt · ` +
                `${seconds(elapsed.promptOpenMs)} since · ` +
                `${seconds(elapsed.totalSilentMs)} in total · interval ` +
                `${pending.intervalNumber}`
              }
            />
            <Row label="Tokens so far" value={`${pending.tokensObserved}`} />
            {/* The engine's own words, not a paraphrase: `lane-dispatch` means
                the runtime has not answered, `lock-wait` means the call never
                got the mutex, and those are different bugs. */}
            <Row label="Engine" value={pending.progress} />
            {pending.waitCount > 0 && (
              <Row
                label="Already waited"
                value={`${pending.waitCount} time(s) on this attempt`}
              />
            )}
            {pending.explicitRecoveryHops > 0 && (
              <Row
                label="Recovery hops so far"
                value={`${pending.explicitRecoveryHops}, each one authorized by you`}
              />
            )}
            <Row
              label="Next fallback"
              value={
                pending.nextCandidate
                  ? `${pending.nextCandidate.modelName} · ${pending.nextCandidate.laneLabel}`
                  : pending.nextCandidateRefusal ?? "none available"
              }
            />
            <Text style={styles.note}>
              LODNARB cannot tell a stuck runtime from a slow one. Nothing has been
              cancelled, released or reloaded while this is open — and if the model
              starts answering, this prompt closes itself and the answer is kept.
            </Text>
          </ScrollView>

          <View style={styles.actions}>
            {STALL_RECOVERY_CHOICES.map((choice) => (
              <TouchableOpacity
                key={choice}
                style={[
                  styles.button,
                  choice === "wait" ? styles.primary : styles.secondary,
                  disabled(choice) && styles.disabled,
                ]}
                onPress={() => respond(choice, pending.promptId)}
                disabled={disabled(choice)}
                accessibilityRole="button"
                accessibilityState={{ disabled: disabled(choice) }}
                testID={`stall-recovery-${choice}`}
              >
                <Text style={choice === "wait" ? styles.primaryText : styles.secondaryText}>
                  {stallRecoveryChoiceLabel(choice)}
                </Text>
                <Text style={styles.buttonHint}>{describeStallRecoveryChoice(choice)}</Text>
              </TouchableOpacity>
            ))}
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
    maxHeight: "88%",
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
  note: {
    ...typography.caption,
    color: colors.textMuted,
    marginTop: spacing.xs,
  },
  actions: {
    gap: spacing.sm,
    marginTop: spacing.lg,
  },
  button: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    gap: 2,
  },
  primary: { backgroundColor: colors.accent },
  secondary: { backgroundColor: colors.accentMuted },
  disabled: { opacity: 0.45 },
  primaryText: { ...typography.button, color: "#fff" },
  secondaryText: { ...typography.button, color: colors.textSecondary },
  buttonHint: {
    ...typography.caption,
    color: colors.textMuted,
  },
});
