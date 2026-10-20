// This conversation's model — the thread routing override — chosen directly.
//
// Lists every runnable installed model on every lane, from the same option set
// the fallback profile is built from (`threadTargetOptions`), each with the
// profile's own capability label so an untested lane is never presented as a
// confirmed one. Choosing one makes it THIS conversation's model from the next
// turn on; "Return to default routing" removes the choice. Neither touches the
// globally selected model, the fallback profile, or what is loaded right now —
// the next turn loads the thread's model if it is not resident.
//
// Nothing is downloaded or imported here: a model that is not installed is not
// offered. A saved choice that no longer resolves is shown with its reason,
// and is not replaced by anything that merely resembles it. A choice is only
// SAVED once `onChoose` has re-resolved it and passed the lightweight payload
// check (`thread-target.admitThreadChoice`); a refusal is shown here and the
// picker stays open.

import React, { useEffect, useState } from "react";
import { Modal, View, Text, StyleSheet, TouchableOpacity, ScrollView } from "react-native";
import { gatherModelExecutionSnapshot } from "../lib/diagnostics/execution-plan-snapshot";
import { buildFallbackChoices, FALLBACK_CAPABILITY_LABELS, type FallbackOption } from "../lib/models/fallback-profile";
import {
  describeThreadOrigin,
  optionTarget,
  resolveThreadTarget,
  threadTargetKey,
  threadTargetLabel,
  threadTargetOptions,
  type ThreadRoutingState,
} from "../lib/models/thread-routing";
import { prepareNpuBackend } from "../lib/models/npu-ready";
import { colors, radii, spacing, typography } from "../lib/theme";
import type { ExecutionTarget } from "../lib/models/fallback-execution-contract";
import type { ThreadChoiceAdmission } from "../lib/llm/thread-target";

interface Props {
  visible: boolean;
  routing: ThreadRoutingState;
  /** Saves the choice, or says why it cannot. The caller closes on success. */
  onChoose: (target: ExecutionTarget) => Promise<ThreadChoiceAdmission>;
  onReturnToDefault: () => void;
  onClose: () => void;
}

export function ThreadModelPicker({ visible, routing, onChoose, onReturnToDefault, onClose }: Props) {
  const [options, setOptions] = useState<FallbackOption[] | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [chooseError, setChooseError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    setOptions(null);
    setReadError(null);
    setChooseError(null);
    (async () => {
      // Establish the Qualcomm runtime first (cached for the process), so its
      // lanes are evaluated rather than shown as "not evaluated".
      await prepareNpuBackend().catch(() => {});
      const snapshot = await gatherModelExecutionSnapshot();
      if (!live) return;
      if (!snapshot.input) {
        setReadError(snapshot.unavailableReason ?? "The installed models could not be read.");
        return;
      }
      const choices = buildFallbackChoices(snapshot.input);
      setOptions(threadTargetOptions(choices));
      setUnavailable(
        routing.kind === "override"
          ? (() => {
              const resolved = resolveThreadTarget(routing.override, choices);
              return resolved.status === "unavailable" ? resolved.reason : null;
            })()
          : null,
      );
    })().catch((err) => live && setReadError(err instanceof Error ? err.message : String(err)));
    return () => {
      live = false;
    };
  }, [visible, routing]);

  if (!visible) return null;
  const currentKey = routing.kind === "override" ? threadTargetKey(routing.override.target) : null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.card} testID="thread-model-picker">
          <Text style={styles.title}>Model for this conversation</Text>
          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            <Text style={styles.label}>Now</Text>
            <Text style={styles.value} testID="thread-model-current">
              {routing.kind === "override"
                ? `${threadTargetLabel(routing.override.target)} — ${describeThreadOrigin(routing.override.origin)}`
                : routing.kind === "unreadable"
                  ? `The saved choice cannot be read: ${routing.reason}`
                  : "Default routing — the globally selected model, with your fallback profile"}
            </Text>
            {unavailable && <Text style={styles.warning}>{unavailable}</Text>}
            <Text style={styles.scope}>
              A choice here applies to this conversation only. The globally selected model and
              the fallback profile are not changed.
            </Text>
            {readError && <Text style={styles.warning}>{readError}</Text>}
            {chooseError && (
              <Text style={styles.warning} testID="thread-model-choose-error">
                {chooseError}
              </Text>
            )}
            {!options && !readError && <Text style={styles.label}>Reading installed models…</Text>}
            {options?.length === 0 && (
              <Text style={styles.label}>No runnable installed model was found.</Text>
            )}
            {options?.map((option) => {
              const target = optionTarget(option);
              const key = threadTargetKey(target);
              return (
                <TouchableOpacity
                  key={key}
                  style={[styles.option, key === currentKey && styles.current]}
                  disabled={choosing !== null}
                  onPress={() => {
                    setChoosing(key);
                    setChooseError(null);
                    void onChoose(target)
                      .then((result) => {
                        if (!result.ok) setChooseError(result.reason);
                      })
                      .catch((err) => setChooseError(err instanceof Error ? err.message : String(err)))
                      .finally(() => setChoosing(null));
                  }}
                  accessibilityRole="button"
                  testID={`thread-model-option-${key}`}
                >
                  <Text style={styles.value}>{threadTargetLabel(target)}</Text>
                  <Text style={styles.label}>
                    {FALLBACK_CAPABILITY_LABELS[option.capability]}
                    {key === currentKey ? " · current" : ""}
                    {key === choosing ? " · checking…" : ""}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
          <View style={styles.actions}>
            {routing.kind !== "default" && (
              <TouchableOpacity
                style={[styles.button, styles.secondary]}
                onPress={onReturnToDefault}
                accessibilityRole="button"
                testID="thread-model-default"
              >
                <Text style={styles.secondaryText}>Return to default routing</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={[styles.button, styles.cancel]}
              onPress={onClose}
              accessibilityRole="button"
              testID="thread-model-close"
            >
              <Text style={styles.cancelText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/**
 * The one-line thread bar: shown only when the conversation HAS its own model
 * (or a saved choice that cannot be read), with the two routes out of it.
 */
export function ThreadModelBar({
  routing,
  onChange,
  onReturnToDefault,
}: {
  routing: ThreadRoutingState;
  onChange: () => void;
  onReturnToDefault: () => void;
}) {
  if (routing.kind === "default") return null;
  return (
    <View style={styles.bar} testID="thread-model-bar">
      <Text style={styles.barText} numberOfLines={1}>
        {routing.kind === "override"
          ? `Thread model: ${threadTargetLabel(routing.override.target)}`
          : "Thread model: saved choice unreadable"}
      </Text>
      <TouchableOpacity onPress={onChange} accessibilityRole="button" testID="thread-model-change">
        <Text style={styles.barAction}>Change</Text>
      </TouchableOpacity>
      <TouchableOpacity
        onPress={onReturnToDefault}
        accessibilityRole="button"
        testID="thread-model-bar-default"
      >
        <Text style={styles.barAction}>Default</Text>
      </TouchableOpacity>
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
  label: { ...typography.caption, color: colors.textMuted },
  value: { ...typography.body, color: colors.textPrimary },
  warning: { ...typography.caption, color: colors.warning },
  scope: { ...typography.caption, color: colors.textSecondary },
  option: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.accentMuted,
    gap: 2,
  },
  current: { borderWidth: 1, borderColor: colors.accent },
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
  secondary: { backgroundColor: colors.accentSoft },
  cancelText: { ...typography.button, color: colors.textSecondary },
  secondaryText: { ...typography.button, color: colors.accent },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingVertical: 6,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.accentMuted,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  barText: { ...typography.caption, color: colors.textSecondary, flex: 1 },
  barAction: { ...typography.caption, color: colors.accent, fontWeight: "600" },
});
