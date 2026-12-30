import { confirmOption } from "../lib/compute/risk";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, View, Text, TouchableOpacity, StyleSheet } from "react-native";
import { gatherModelExecutionSnapshot, type ModelExecutionSnapshot } from "../lib/diagnostics/execution-plan-snapshot";
import { prepareNpuBackend } from "../lib/models/npu-ready";
import { confirmNpuTarget } from "../lib/models/npu-fit-prompt";
import { getFallbackProfile, setFallbackProfile } from "../lib/models/fallback-profile-settings";
import { FALLBACK_LANES, FALLBACK_LANE_LABELS, buildFallbackChoices, defaultFallbackProfile,
  fallbackSelectionLabel, fallbackProvenance, fallbackThinkingSummary, fallbackLane,
  resolveFallbackSelection, sameFallbackSelection, emptyFallbackSlots, fallbackSteps, selectionKey,
  FALLBACK_CAPABILITY_LABELS,
  type FallbackProfile, type FallbackLane, type FallbackOption,
  type FallbackSelection } from "../lib/models/fallback-profile";
import {
  describeThinkingCapability,
  THINKING_PREFERENCE_LABELS,
  thinkingSwitchControl,
} from "../lib/models/thinking-capability";
import { ThinkingBadge } from "../components/ThinkingBadge";
import { t } from "../lib/strings";
import { colors, spacing, radii, typography } from "../lib/theme";

/** Settings only: reads advisory snapshots and writes one preference, never activates. */
export default function FallbackProfileScreen() {
  const [saved, setSaved] = useState<FallbackProfile>(defaultFallbackProfile);
  const [draft, setDraft] = useState<FallbackProfile>(defaultFallbackProfile);
  const [loaded, setLoaded] = useState(false);
  const [snapshot, setSnapshot] = useState<ModelExecutionSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [readinessError, setReadinessError] = useState<string | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const mounted = useRef(true);
  const busy = useRef(false);
  const evidenceBusy = useRef(false);

  const refresh = async () => {
    if (evidenceBusy.current) return;
    evidenceBusy.current = true;
    setRefreshing(true);
    setSnapshot(null);
    setEvidenceError(null);
    setReadinessError(null);
    try {
      // Establish the Qualcomm runtime's state BEFORE reading anything that
      // describes it, exactly as Diagnostics does.
      //
      // gatherModelExecutionSnapshot reads established readiness and
      // deliberately never probes, and an unestablished readiness is all-false
      // -- which means "nobody has asked in this process", not "this device has
      // no runtime". Reading the snapshot without this call reported every
      // QAIRT and GenieX lane as ineligible after a cold start, including lanes
      // with an exact recorded successful generation, and left only the bundled
      // llama.cpp CPU lane standing.
      //
      // Local and cached for the process: a device-info read plus the one-time
      // native probe. No network, no activation, no model load, no download.
      // A failure is reported and does not block the snapshot - the planner
      // still refuses an unestablished scope, which is the honest answer.
      try {
        await prepareNpuBackend();
      } catch (e) {
        if (mounted.current) setReadinessError(`Could not establish runtime readiness: ${String(e)}`);
      }
      const next = await gatherModelExecutionSnapshot();
      if (mounted.current) setSnapshot(next);
    } catch (e) {
      if (mounted.current) setEvidenceError(`Could not read model evidence: ${String(e)}`);
    } finally {
      evidenceBusy.current = false;
      if (mounted.current) setRefreshing(false);
    }
  };
  const readProfile = async () => {
    setProfileError(null);
    try {
      const next = await getFallbackProfile();
      if (mounted.current) { setSaved(next); setDraft(next); setLoaded(true); }
    } catch (e) {
      if (mounted.current) setProfileError(`Could not read saved profile: ${String(e)}`);
    }
  };
  useEffect(() => {
    mounted.current = true;
    // Config uses the existing settings database. Read it before the read-only
    // registry snapshot, which intentionally cannot initialize a database itself.
    void (async () => { await readProfile(); if (mounted.current) await refresh(); })();
    return () => { mounted.current = false; };
  }, []);

  const choices = useMemo(() => buildFallbackChoices(snapshot?.input ?? null), [snapshot]);
  const dirty = JSON.stringify(saved) !== JSON.stringify(draft);
  const disabled = !loaded || saving;
  const slots = draft.mode === "custom" ? draft.custom : choices.recommended;
  const steps = fallbackSteps(draft, choices);
  // A way this phone or app does not have is shown only where something is saved or installed for it.
  // Models left from GenieX do not count where that engine is not in the app: nothing can be chosen there.
  const withoutGenieX = snapshot?.input?.npu.inBuild === false;
  const lanes = FALLBACK_LANES.filter((lane) => lane === "gpu" || lane === "cpu" || slots[lane] ||
    draft.customThen?.[lane] || choices.options[lane].length ||
    (choices.unavailable[lane].length && !(withoutGenieX && (lane === "qairt" || lane === "htp"))));
  const chooseThen = (lane: FallbackLane, value: FallbackSelection | null) => {
    setDraft((p) => ({ ...p, customThen: { ...(p.customThen ?? emptyFallbackSlots()), [lane]: value } }));
    setSaveError(null);
  };
  const choose = (lane: FallbackLane, value: FallbackSelection | null) => {
    setDraft((p) => ({ ...p, custom: { ...p.custom, [lane]: value } }));
    setSaveError(null);
  };
  const save = async () => {
    if (!loaded || !dirty || busy.current) return;
    busy.current = true;
    setSaving(true);
    setSaveError(null);
    const next = draft;
    try {
      await setFallbackProfile(next);
      if (mounted.current) setSaved(next);
    } catch (e) {
      if (mounted.current) setSaveError(`Could not save profile: ${String(e)}`);
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  const unavailable = (lane: FallbackLane, s: FallbackSelection | null) =>
    !!s && !resolveFallbackSelection(lane, s, choices);
  // The stored ON/OFF choice for a candidate row, or nothing.
  //
  // Only printed where the switch can actually reach that model: a stored
  // preference on a lane or artifact that cannot carry it is not in effect,
  // and printing it beside the model's name would say it was. The capability
  // itself is the badge above it, so this line adds the preference and never
  // repeats the state.
  // The primary's own thinking line. Resolved through its OWN lane so the
  // report, the preference and the name are one model's: reading it off
  // another lane's option is how the recommended/selected mix-up happened in
  // the cards above.
  const primaryLane = choices.primary
    ? fallbackLane({ backend: choices.primary.model.backend, computeUnit: choices.primary.computeUnit })
    : null;
  const primaryThinking = primaryLane
    ? fallbackThinkingSummary(primaryLane, choices.primary, choices)
    : null;
  const preferenceLine = (option: FallbackOption): string | null =>
    option.thinkingPreference &&
    // `applied`, not `exposed`: an unattested lane offers no control and
    // still sends a preference stored before it was withdrawn, so hiding it
    // here would drop a choice that is in effect.
    thinkingSwitchControl(option.thinking, option.selection.model.backend).applied
      ? THINKING_PREFERENCE_LABELS[option.thinkingPreference]
      : null;

  return <ScrollView style={styles.container} contentContainerStyle={styles.content}>
    <Text style={styles.title}>Fallback profile</Text>
    <Text style={styles.body}>{t("fallback.intro")}</Text>
    <TouchableOpacity accessibilityRole="checkbox" accessibilityState={{ checked: draft.askBeforeFallback, disabled }}
      disabled={disabled} testID="fallback-ask" style={[styles.control, draft.askBeforeFallback && styles.selected]}
      onPress={() => { setDraft((p) => ({ ...p, askBeforeFallback: !p.askBeforeFallback })); setSaveError(null); }}>
      <Text style={styles.button}>{t("fallback.ask")}</Text>
    </TouchableOpacity>
    {!draft.askBeforeFallback && <Text style={styles.details}>{t("fallback.askOff")}</Text>}
    {profileError && <View><Text style={styles.error}>{profileError}</Text>
      <TouchableOpacity accessibilityRole="button" onPress={() => void readProfile()}><Text style={styles.button}>Retry profile read</Text></TouchableOpacity>
    </View>}
    {!loaded && !profileError && <Text style={styles.body}>Loading saved profile…</Text>}
    <View style={styles.row}>
      {(["recommended", "custom", "off"] as const).map((mode) => <TouchableOpacity key={mode}
        accessibilityRole="radio" accessibilityState={{ checked: draft.mode === mode, disabled }}
        disabled={disabled} style={[styles.control, draft.mode === mode && styles.selected]}
        onPress={() => setDraft((p) => ({ ...p, mode }))}>
        <Text style={styles.button}>{mode === "recommended" ? "LODNARB recommended" : mode === "custom" ? "Custom" : t("fallback.mode.off")}</Text>
      </TouchableOpacity>)}
    </View>
    {draft.mode === "off" && <Text style={styles.body}>{t("fallback.off")}</Text>}
    {draft.mode === "custom" && choices.recommendedSteps.length > 0 && <TouchableOpacity accessibilityRole="button"
      disabled={disabled || refreshing} testID="fallback-copy" style={styles.control} onPress={() => {
        const lists = { 1: emptyFallbackSlots(), 2: emptyFallbackSlots() };
        for (const s of choices.recommendedSteps) lists[s.round][s.lane] = s.selection;
        setDraft((p) => ({ ...p, custom: lists[1], customThen: lists[2] }));
        setSaveError(null);
      }}>
      <Text style={styles.button}>{t("fallback.copy")}</Text>
    </TouchableOpacity>}
    <TouchableOpacity accessibilityRole="button" disabled={refreshing} style={styles.control} onPress={() => void refresh()}>
      <Text style={styles.button}>{refreshing ? "Reading evidence…" : "Refresh model evidence"}</Text>
    </TouchableOpacity>
    {(evidenceError || snapshot?.unavailableReason) && <Text style={styles.error}>{evidenceError ?? snapshot?.unavailableReason}</Text>}
    {readinessError && <Text style={styles.error}>{readinessError}</Text>}
    {snapshot?.computeScope && !snapshot.computeScope.readiness.established &&
      (snapshot.computeScope.readiness.inBuild || snapshot.computeScope.readiness.nativeInBuild) &&
      <Text style={styles.error}>Qualcomm runtime readiness is not established in this process, so Qualcomm lanes are not evaluated. Previously confirmed pairings are shown as such; nothing here says those lanes failed.</Text>}
    {!!snapshot?.computeScope?.unobservable.length &&
      <Text style={styles.details} selectable>Current confirmation pending: {snapshot.computeScope.unobservable.join("; ")}. Recorded successes for this exact model, device and runtime stay historical until these can be read; they are not treated as incompatible.</Text>}
    <Text style={styles.body}>Recommendations use confirmed or supported pairings. Custom also allows Experimental / YMMV choices with a risk of failure or poor performance.
      No recommendation does not mean no available models.
      Models can differ in size between lanes. Selecting a lane choice edits this profile; it does not activate that model.</Text>
    <Text style={styles.body}>{t("fallback.largeNote")}</Text>
    {draft.mode !== "off" && lanes.map((lane) => {
      const current = slots[lane];
      const missing = unavailable(lane, current);
      const label = current ? current.model.displayName : "None";
      const selectedOption = resolveFallbackSelection(lane, current, choices);
      // ONE object per block. The recommendation is read off the option that
      // carries the badge -- the same object `choices.recommended[lane]` was
      // taken from -- so the name, installed ID, provenance, capability and
      // practicality under "Recommended" cannot come from different models.
      //
      // They did. The provenance and practicality lines described `current`,
      // the SELECTED slot, while sitting under the "Recommended:" heading and
      // its name, so a custom CPU slot of Qwen3 1.7B printed its own installed
      // ID, source and practicality directly beneath the recommended HiFi 4B's
      // display name. Both values were correct; only the grouping was a lie.
      const recommendedOption = choices.options[lane].find((o) => o.recommended) ?? null;
      return <View key={lane} testID={`fallback-lane-${lane}`} style={styles.card}>
        <Text style={styles.heading}>{FALLBACK_LANE_LABELS[lane]}</Text>
        {lane === "cpu" && <Text style={styles.details}>{t("fallback.cpuNote")}</Text>}
        <Text style={styles.heading}>Selected:</Text>
        <Text style={styles.body} selectable>{label}{missing ? " — Unavailable" : ""}</Text>
        {selectedOption && <Text style={styles.details}>{FALLBACK_CAPABILITY_LABELS[selectedOption.capability]}</Text>}
        {selectedOption && (
          <ThinkingBadge
            report={selectedOption.thinking}
            backend={selectedOption.selection.model.backend}
            style={styles.badge}
          />
        )}
        {selectedOption && preferenceLine(selectedOption) &&
          <Text style={styles.details}>{preferenceLine(selectedOption)}</Text>}
        {selectedOption && (
          <Text style={styles.details}>
            {describeThinkingCapability(
              selectedOption.thinking,
              selectedOption.selection.model.backend,
            )}
          </Text>
        )}
        {current && <Text style={styles.details} selectable>{fallbackProvenance(current)}</Text>}
        {selectedOption && <Text style={styles.details}>Practicality: {selectedOption.candidate.practicality}</Text>}
        {missing && <Text style={styles.error}>Saved choice unavailable: installation, provenance or lane admission no longer matches. It has been kept; no replacement is selected.</Text>}
        <Text style={styles.heading}>Recommended:</Text>
        {recommendedOption ? <View>
          <Text style={styles.body} selectable>{recommendedOption.selection.model.displayName}</Text>
          <Text style={styles.details}>{FALLBACK_CAPABILITY_LABELS[recommendedOption.capability]}</Text>
          <ThinkingBadge
            report={recommendedOption.thinking}
            backend={recommendedOption.selection.model.backend}
            style={styles.badge}
          />
          {preferenceLine(recommendedOption) &&
            <Text style={styles.details}>{preferenceLine(recommendedOption)}</Text>}
          <Text style={styles.details}>
            {describeThinkingCapability(
              recommendedOption.thinking,
              recommendedOption.selection.model.backend,
            )}
          </Text>
          <Text style={styles.details} selectable>{fallbackProvenance(recommendedOption.selection)}</Text>
          <Text style={styles.details}>Practicality: {recommendedOption.candidate.practicality}</Text>
        </View> : <Text style={styles.body}>No recommendation</Text>}
        <Text style={styles.heading}>Available choices:</Text>
        {refreshing || !snapshot?.input ? <Text style={styles.details}>Model choices unavailable until evidence is read.</Text> : <View accessibilityRole="list">
          {draft.mode === "custom" && <TouchableOpacity accessibilityRole="radio"
            accessibilityLabel={`${FALLBACK_LANE_LABELS[lane]}: None`}
            disabled={disabled || refreshing} accessibilityState={{ selected: current === null, checked: current === null, disabled: disabled || refreshing }}
            testID={`fallback-${lane}-none`} style={[styles.option, current === null && styles.selected]}
            onPress={() => choose(lane, null)}><Text style={styles.body}>None — omit this lane</Text></TouchableOpacity>}
          {choices.options[lane].map((option) => <TouchableOpacity accessibilityRole="radio"
            key={`${option.selection.model.id}/${option.selection.model.backend}/${option.selection.computeUnit}`}
            disabled={disabled || refreshing || draft.mode !== "custom"}
            accessibilityState={{ selected: !!current && sameFallbackSelection(current, option.selection),
              checked: !!current && sameFallbackSelection(current, option.selection), disabled: disabled || refreshing || draft.mode !== "custom" }}
            testID={`fallback-${lane}-${option.selection.model.id}`} style={[styles.option,
              current && sameFallbackSelection(current, option.selection) && styles.selected]}
            onPress={() => void confirmNpuTarget(option.selection.model.id, option.selection.computeUnit)
              .then((ok) => ok && confirmOption(option))
              .then((ok) => { if (ok) choose(lane, option.selection); })
              .catch((err: unknown) => {
                if (mounted.current) setSaveError(err instanceof Error ? err.message : String(err));
              })}>
            <Text style={styles.body}>{option.selection.model.displayName}{option.recommended ? " — Recommended" : ""}</Text>
            <Text style={styles.details}>{FALLBACK_CAPABILITY_LABELS[option.capability]}</Text>
            <ThinkingBadge
              report={option.thinking}
              backend={option.selection.model.backend}
              style={styles.badge}
            />
            {preferenceLine(option) && <Text style={styles.details}>{preferenceLine(option)}</Text>}
            <Text style={styles.details}>
              {describeThinkingCapability(option.thinking, option.selection.model.backend)}
            </Text>
            <Text style={styles.details}>{option.capabilityReason}</Text>
            <Text style={styles.details} selectable>{fallbackProvenance(option.selection)}</Text>
            <Text style={styles.details}>Practicality: {option.candidate.practicality}</Text>
          </TouchableOpacity>)}
          {choices.options[lane].length === 0 && <Text style={styles.body}>No available models</Text>}
          {choices.unavailable[lane].map((option) => <View key={option.selection.model.id} style={styles.option}
            testID={`fallback-${lane}-${option.selection.model.id}-unavailable`}>
            <Text style={styles.body} selectable>{option.selection.model.displayName} — Unavailable</Text>
            <Text style={styles.details}>{option.capabilityReason}</Text>
            <Text style={styles.details} selectable>{fallbackProvenance(option.selection)}</Text>
          </View>)}
        </View>}
      </View>;
    })}
    {draft.mode === "custom" && !!snapshot?.input && <View style={styles.card} testID="fallback-then">
      <Text style={styles.heading}>{t("fallback.then")}</Text>
      <Text style={styles.details}>{t("fallback.thenBody")}</Text>
      {lanes.map((lane) => {
        const current = draft.customThen?.[lane] ?? null;
        return <View key={lane}>
          <Text style={styles.heading}>{FALLBACK_LANE_LABELS[lane]}</Text>
          {unavailable(lane, current) && <Text style={styles.error}>{current!.model.displayName} — Unavailable. It has been kept; no replacement is selected.</Text>}
          <TouchableOpacity accessibilityRole="radio" accessibilityState={{ checked: current === null, disabled }} disabled={disabled}
            testID={`fallback-then-${lane}-none`} style={[styles.option, current === null && styles.selected]}
            onPress={() => chooseThen(lane, null)}><Text style={styles.body}>None</Text></TouchableOpacity>
          {choices.options[lane].map((option) => {
            const checked = !!current && sameFallbackSelection(current, option.selection);
            return <TouchableOpacity key={selectionKey(option.selection)} accessibilityRole="radio"
              accessibilityState={{ checked, disabled }} disabled={disabled}
              testID={`fallback-then-${lane}-${option.selection.model.id}`} style={[styles.option, checked && styles.selected]}
              onPress={() => void confirmNpuTarget(option.selection.model.id, option.selection.computeUnit)
                .then((ok) => ok && confirmOption(option))
                .then((ok) => { if (ok) chooseThen(lane, option.selection); })
                .catch((err: unknown) => {
                  if (mounted.current) setSaveError(err instanceof Error ? err.message : String(err));
                })}>
              <Text style={styles.body}>{option.selection.model.displayName}</Text>
              <Text style={styles.details}>{FALLBACK_CAPABILITY_LABELS[option.capability]}</Text>
            </TouchableOpacity>;
          })}
        </View>;
      })}
    </View>}
    <View style={styles.card}>
      <Text style={styles.heading}>Preview (read only){dirty ? " — unsaved changes" : ""}</Text>
      <Text style={styles.heading}>Primary:</Text>
      <Text style={styles.body} selectable>{choices.primary ? fallbackSelectionLabel(choices.primary)
        : choices.requestedName ? `${choices.requestedName} — primary lane unavailable or unconfirmed`
        : snapshot?.input ? "No primary model selected" : "Primary unavailable: model evidence not available"}</Text>
      {/* The Preview is what a reader checks the SAVED profile against, and it
          used to print a name and a lane only — so the one
          decision-relevant property the rows above spell out was the one thing
          the summary dropped. Each entry now carries the resolved state and,
          where it is in effect, the stored ON/OFF choice. Both come from the
          same formatter the rows use, so a lane's card and this summary cannot
          describe one model two ways. */}
      {choices.primary && primaryThinking &&
        <Text style={styles.details} selectable>{primaryThinking}</Text>}
      <Text style={styles.details}>Primary lane is planner inferred from evidence, not a confirmation of the currently loaded compute setting. LODNARB recommended and Custom describe profile choices, not active models.</Text>
      <Text style={styles.heading}>If unavailable:</Text>
      {lanes.filter((lane) => draft.mode !== "off" && !slots[lane]).map((lane) => <Text key={lane} style={styles.body}>
        {`${FALLBACK_LANE_LABELS[lane]}: ${draft.mode === "custom" ? "None" : "No recommendation"}`}</Text>)}
      {draft.mode === "off" && <Text style={styles.body}>{t("fallback.off")}</Text>}
      {steps.filter(({ selection: s }) => !choices.primary || !sameFallbackSelection(s, choices.primary)).map(({ lane, selection: s, round }) => {
        const thinking = fallbackThinkingSummary(lane, s, choices);
        return <View key={`${round}/${lane}`} testID={`fallback-step-${round}-${lane}`}>
          <Text style={styles.body} selectable>{`${fallbackSelectionLabel(s)}${unavailable(lane, s) ? " — Unavailable; not eligible" : ""}`}</Text>
          {thinking && <Text style={styles.details} selectable>{thinking}</Text>}
        </View>;
      })}
      <Text style={styles.details}>{t("fallback.order")} Load success is not guaranteed.</Text>
      {snapshot?.runtime.runtimeFault && <Text style={styles.error}>Runtime fault: {snapshot.runtime.runtimeFault}</Text>}
      {(snapshot?.runtime.activating || snapshot?.runtime.unloading) && <Text style={styles.body}>Model activation or unloading is in progress; refresh when it finishes.</Text>}
    </View>
    <Text style={styles.body}>Unsaved edits are discarded when you leave this page. Custom choices are retained when changing modes.</Text>
    {saveError && <Text style={styles.error}>{saveError}</Text>}
    {dirty && <View style={styles.row}>
      <TouchableOpacity accessibilityRole="button" disabled={disabled} style={styles.control} onPress={() => void save()}>
        <Text style={styles.button}>{saving ? "Saving…" : "Save profile"}</Text>
      </TouchableOpacity>
      <TouchableOpacity accessibilityRole="button" disabled={disabled} style={styles.control}
        onPress={() => { setDraft(saved); setSaveError(null); }}><Text style={styles.button}>Discard profile changes</Text></TouchableOpacity>
    </View>}
  </ScrollView>;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxl },
  title: { ...typography.heading, color: colors.textPrimary },
  heading: { ...typography.body, fontWeight: "600", color: colors.textPrimary, marginVertical: spacing.sm },
  body: { ...typography.body, color: colors.textPrimary, flexShrink: 1 },
  details: { ...typography.bodySmall, color: colors.textSecondary, marginVertical: spacing.xs },
  error: { ...typography.bodySmall, color: colors.error },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  card: { backgroundColor: colors.surface, borderRadius: radii.lg, padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  control: { padding: spacing.md, minHeight: 48, maxWidth: "100%", justifyContent: "center",
    borderRadius: radii.sm, borderWidth: 1, borderColor: colors.border },
  selected: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  button: { ...typography.button, color: colors.textPrimary, flexShrink: 1 },
  option: { padding: spacing.md, minHeight: 48, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  // Aligned left with the rest of the block rather than stretched: a badge that
  // fills the row width stops reading as a badge.
  badge: { alignSelf: "flex-start", marginVertical: spacing.xs },
});
