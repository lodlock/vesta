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
import { confirmOption } from "../lib/compute/risk";
import { buildFallbackChoices, FALLBACK_CAPABILITY_LABELS, type FallbackOption } from "../lib/models/fallback-profile";
import {
  describeThreadOrigin,
  optionTarget,
  planTargetLabel,
  type ChatGptPlanThreadTarget,
  resolveThreadTarget,
  threadTargetKey,
  threadTargetLabel,
  threadTargetOptions,
  type ThreadRoutingState,
} from "../lib/models/thread-routing";
import { prepareNpuBackend } from "../lib/models/npu-ready";
import { lastLoadMs } from "../lib/llm/load-times";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";
import type { ExecutionTarget } from "../lib/models/fallback-execution-contract";
import type { ThreadChoiceAdmission } from "../lib/llm/thread-target";
import { pickerModels } from "../lib/chatgpt-plan/models";
import { accountLabel } from "../lib/chatgpt-plan/presentation";
import * as planProfiles from "../lib/chatgpt-plan/profiles";

/** One ChatGPT-plan account's offerable models: its own list, in server order. */
export interface PlanModelGroup {
  profileId: string;
  accountLabel: string;
  models: { slug: string; displayName: string }[];
}

/**
 * Every signed-in profile with plan usage enabled, with the models its account lists. Account-
 * scoped data read from the profile cache — never copied into the shipped model catalog.
 */
export async function loadPlanModelGroups(): Promise<PlanModelGroup[]> {
  const profiles = await planProfiles.listProfiles();
  const usable = profiles.filter((p) => planProfiles.identityConnected(p) && planProfiles.planUsageEnabled(p));
  const groups = await Promise.all(
    usable.map(async (p) => ({
      profileId: p.id,
      accountLabel: accountLabel(p),
      models: pickerModels(await planProfiles.listCachedModels(p.id)).map((m) => ({
        slug: m.slug,
        displayName: m.displayName,
      })),
    })),
  );
  return groups.filter((g) => g.models.length > 0);
}

/** Why a saved plan target cannot run now, or null when it still resolves exactly. */
export function planTargetProblem(target: ChatGptPlanThreadTarget, groups: PlanModelGroup[]): string | null {
  const group = groups.find((g) => g.profileId === target.profileId);
  if (!group) {
    return "This conversation's ChatGPT account is not signed in with plan usage enabled. Nothing was substituted.";
  }
  return group.models.some((m) => m.slug === target.modelSlug)
    ? null
    : `${target.modelSlug} is no longer in that account's model list. Nothing was substituted.`;
}

const planKey = (profileId: string, slug: string) => `chatgpt_plan/${profileId}/${slug}`;

interface Props {
  visible: boolean;
  routing: ThreadRoutingState;
  /** Saves the choice, or says why it cannot. The caller closes on success. */
  onChoose: (target: ExecutionTarget) => Promise<ThreadChoiceAdmission>;
  /** Saves a ChatGPT-plan model as this conversation's remote target, or says why not. */
  onChoosePlan?: (target: ChatGptPlanThreadTarget) => Promise<{ ok: true } | { ok: false; reason: string }>;
  onReturnToDefault: () => void;
  onClose: () => void;
  /** Test seam: the plan groups loader. */
  loadPlanGroups?: () => Promise<PlanModelGroup[]>;
}

export function ThreadModelPicker({
  visible,
  routing,
  onChoose,
  onChoosePlan,
  onReturnToDefault,
  onClose,
  loadPlanGroups = loadPlanModelGroups,
}: Props) {
  const [planGroups, setPlanGroups] = useState<PlanModelGroup[] | null>(null);
  const [options, setOptions] = useState<FallbackOption[] | null>(null);
  const [loadTimes, setLoadTimes] = useState<Record<string, number | null>>({});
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
    setPlanGroups(null);
    // The remote group is read independently: a failure here never hides the local models.
    loadPlanGroups()
      .then((groups) => live && setPlanGroups(groups))
      .catch(() => live && setPlanGroups([]));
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
      const found = threadTargetOptions(choices);
      const times = await Promise.all(found.map(({ selection: s }) => lastLoadMs(s.model.id, s.model.backend, s.computeUnit)));
      if (!live) return;
      setLoadTimes(Object.fromEntries(found.map((o, i) => [threadTargetKey(optionTarget(o)), times[i]])));
      setOptions(found);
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
  }, [visible, routing, loadPlanGroups]);

  if (!visible) return null;
  const currentKey =
    routing.kind === "override"
      ? threadTargetKey(routing.override.target)
      : routing.kind === "chatgpt_plan"
        ? planKey(routing.override.target.profileId, routing.override.target.modelSlug)
        : null;
  const planProblem =
    routing.kind === "chatgpt_plan" && planGroups ? planTargetProblem(routing.override.target, planGroups) : null;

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
                : routing.kind === "chatgpt_plan"
                  ? `${planTargetLabel(routing.override.target)} (remote) — ${describeThreadOrigin(routing.override.origin)}`
                  : routing.kind === "unreadable"
                  ? `The saved choice cannot be read: ${routing.reason}`
                  : "Default routing — the globally selected model, with your fallback profile"}
            </Text>
            {unavailable && <Text style={styles.warning}>{unavailable}</Text>}
            {planProblem && (
              <Text style={styles.warning} testID="thread-model-plan-problem">
                {planProblem}
              </Text>
            )}
            <Text style={styles.scope}>
              A choice here applies to this conversation only. The globally selected model and
              the fallback profile are not changed.
            </Text>
            <Text style={styles.scope}>{t("thread.loadNote")}</Text>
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
                    void confirmOption(option)
                      .then((yes) => (yes ? onChoose(target) : null))
                      .then((result) => {
                        if (result && !result.ok) setChooseError(result.reason);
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
                  {option.risk && <Text style={styles.label}>{option.risk}</Text>}
                  <Text style={styles.label}>
                    {loadTimes[key] ? t("thread.loadTime", { seconds: Math.max(1, Math.round(loadTimes[key]! / 1000)) }) : t("thread.loadUnknown")}
                  </Text>
                </TouchableOpacity>
              );
            })}
            {planGroups && planGroups.length > 0 && onChoosePlan && (
              <View style={styles.group} testID="thread-model-plan-group">
                {planGroups.map((group) => (
                  <View key={group.profileId} style={styles.group}>
                    <Text style={styles.groupTitle}>
                      {/* One account: no clutter. Several: say whose list this is. */}
                      {planGroups.length > 1 ? `ChatGPT plan · ${group.accountLabel}` : "ChatGPT plan"}
                    </Text>
                    <Text style={styles.label}>Remote · uses your ChatGPT plan&apos;s Work/Codex usage</Text>
                    {group.models.map((m) => {
                      const key = planKey(group.profileId, m.slug);
                      return (
                        <TouchableOpacity
                          key={key}
                          style={[styles.option, key === currentKey && styles.current]}
                          disabled={choosing !== null}
                          onPress={() => {
                            setChoosing(key);
                            setChooseError(null);
                            void onChoosePlan({ profileId: group.profileId, modelSlug: m.slug, modelDisplayName: m.displayName })
                              .then((result) => {
                                if (!result.ok) setChooseError(result.reason);
                              })
                              .catch((err) => setChooseError(err instanceof Error ? err.message : String(err)))
                              .finally(() => setChoosing(null));
                          }}
                          accessibilityRole="button"
                          testID={`thread-model-option-${key}`}
                        >
                          <Text style={styles.value}>{m.displayName}</Text>
                          <Text style={styles.label}>
                            {m.slug}
                            {key === currentKey ? " · current" : ""}
                            {key === choosing ? " · checking…" : ""}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                ))}
              </View>
            )}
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
          : routing.kind === "chatgpt_plan"
            ? `Thread model: ${planTargetLabel(routing.override.target)}`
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
  group: { gap: spacing.sm },
  groupTitle: { ...typography.body, fontWeight: "700", color: colors.textPrimary, marginTop: spacing.sm },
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
