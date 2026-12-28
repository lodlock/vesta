// The BigMoE engine on the Models screen: adding an expert model to it, and on such a model's
// card how it runs and what the engine is doing.

import { useEffect, useState } from "react";
import { Alert, Modal, StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";
import type { InstalledModel } from "../lib/models/types";
import { bigMoeNative, isBigMoeBuild, type BigMoeProbe } from "../lib/native/bigmoe";
import { bigMoeBackend } from "../lib/llm/backends/bigmoe-instance";
import { computeHint, computeLabel, computeOffers, defaultCompute, untested,
  type BigMoeCompute, type ComputeOffer, type DenseShape } from "../lib/bigmoe/compute";
import { allowDenseModels, denseModelsAllowed, loadCompute, loadDenseShape, loadNpuWaitSeconds, parseNpuWaitSeconds, saveCompute, wholeOnNpu,
  saveNpuWaitSeconds } from "../lib/bigmoe/settings";
import { FormField } from "./KeyboardAwareForm";
import { completeFacts, previewRegistration, registerModel, registrationOffer, type RegistrationPlan } from "../lib/bigmoe/registration";
import { previewTakeover, recoverTakeover, takeOver } from "../lib/bigmoe/takeover";
import { replacesGenieX } from "../lib/bigmoe/variant";
import { useBigMoeActivity } from "../lib/bigmoe/activity";
import { bigMoeCompute, bigMoeMode, bigMoeOffers, isLayerSplit, resolveMode, type ComputeMode } from "../lib/compute/modes";
import { loadDefaultMode } from "../lib/compute/store";
import { automaticNote, ModeList } from "./ComputeModes";
import type { EnginePhase } from "../lib/bigmoe/engine";
import { useModelStore } from "../lib/store/model-store";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

/** Null until the phone has been asked. */
function useProbe(active: boolean): { probe: BigMoeProbe | null } | null {
  const [result, setResult] = useState<{ probe: BigMoeProbe | null } | null>(null);
  useEffect(() => {
    let alive = true;
    if (!active) return;
    Promise.resolve(bigMoeNative()?.probe() ?? null)
      .catch((): BigMoeProbe | null => null)
      .then((probe) => { if (alive) setResult({ probe }); });
    return () => { alive = false; };
  }, [active]);
  return result;
}

function Choices({ offers, dense, selected, disabled, onChoose }: {
  offers: readonly ComputeOffer[];
  dense: DenseShape | null;
  selected: BigMoeCompute | null;
  disabled?: boolean;
  onChoose: (compute: BigMoeCompute) => void;
}) {
  return (
    <View accessibilityRole="radiogroup" style={styles.choices}>
      {offers.map(({ compute, reason }) => {
        const off = disabled || reason !== null;
        const note = reason ?? computeHint(compute, dense);
        return (
          <TouchableOpacity key={compute} accessibilityRole="radio" accessibilityLabel={computeLabel(compute)}
            accessibilityState={{ checked: selected === compute, disabled: off }} disabled={off}
            onPress={() => onChoose(compute)} testID={`bigmoe-compute-${compute}`}
            style={[styles.choice, selected === compute && styles.selected, off && styles.disabled]}>
            <Text style={styles.text}>{computeLabel(compute)}</Text>
            {note && <Text style={styles.hint}>{note}</Text>}
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

/**
 * On a downloaded or imported GGUF: "Run with BigMoE". On one that GenieX ran, in the app without
 * GenieX: "Use with the new NPU engine". Nothing in a build without the engine.
 */
export function BigMoeAction({ model }: { model: InstalledModel }) {
  const installed = useModelStore((s) => s.installed);
  const refresh = useModelStore((s) => s.refresh);
  const activate = useModelStore((s) => s.activate);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<RegistrationPlan | null>(null);
  const [picked, setPicked] = useState<BigMoeCompute | null>(null);
  const probed = useProbe(plan !== null);
  const offers = probed && plan ? computeOffers(probed.probe, plan.dense) : null;
  const offer = registrationOffer(model, installed, isBigMoeBuild());
  const takeover = offer.show === "takeover";
  useEffect(() => {
    if (!takeover) return;
    recoverTakeover(model).then((changed) => (changed ? refresh() : undefined))
      .catch((err) => console.warn("[bigmoe] takeover not finished:", err));
    // Once per entry: it finishes what a killed app left.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takeover, model.id]);
  if (offer.show === "none") return null;
  if (offer.show === "already") {
    return <Text style={styles.hint}>{t("bigmoe.register.already", { model: offer.name })}</Text>;
  }
  const choice = picked ?? (offers ? defaultCompute(offers, plan?.dense ?? null) : null);
  const close = () => { setPlan(null); setPicked(null); };
  const refuse = (reason: string) => Alert.alert(t(takeover ? "bigmoe.takeover.refused" : "bigmoe.register.refused"), reason);
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } catch (err) {
      refuse(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const start = () => run(async () => {
    const verdict = await (takeover ? previewTakeover : previewRegistration)(model.id);
    if (verdict.ok) setPlan(verdict);
    else refuse(verdict.reason);
  });
  const confirm = () => run(async () => {
    if (!choice) return;
    const result = await (takeover ? takeOver : registerModel)(model.id, picked);
    close();
    if (!result.ok) refuse(result.reason);
    await refresh();
    // It was selected and could not run until now.
    if (takeover && result.ok && model.isActive) await activate(model.id);
  });
  const word = takeover ? "takeover" : "register";
  return (
    <>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t(`bigmoe.${word}.button`)}
        accessibilityState={{ disabled: busy }} disabled={busy} onPress={start}
        style={[styles.button, busy && styles.disabled]} testID={`bigmoe-register-${model.id}`}>
        <Text style={styles.text}>{t(busy ? "bigmoe.register.reading" : `bigmoe.${word}.button`)}</Text>
      </TouchableOpacity>
      <Modal visible={plan !== null} transparent animationType="fade" onRequestClose={close}>
        <View style={styles.backdrop}>
          <View style={styles.sheet}>
            <Text style={styles.title}>{t(`bigmoe.${word}.title`)}</Text>
            <Text style={styles.text}>{t(takeover ? "bigmoe.takeover.body" : plan?.dense ? "bigmoe.dense.body" : "bigmoe.register.body", { model: model.displayName })}</Text>
            {plan && !plan.dense && <Text style={styles.hint}>{expertLine(plan)}</Text>}
            {plan && plan.parts.length > 1 && (
              <Text style={styles.hint}>
                {t("bigmoe.register.parts", { count: plan.parts.length, size: (plan.totalBytes / 1e9).toFixed(1) })}
              </Text>
            )}
            <Text style={styles.hint}>{t(takeover ? "bigmoe.takeover.file" : "bigmoe.register.shared")}</Text>
            {plan && plan.facts.fileType === null && <Text style={styles.hint}>{t("bigmoe.takeover.quant")}</Text>}
            {plan && untested(plan.dense) && <Text style={styles.hint}>{t("bigmoe.dense.untested")}</Text>}
            {offers && !choice && <Text style={styles.hint}>{t("bigmoe.compute.pickCpu")}</Text>}
            {offers && plan && <Choices offers={offers} dense={plan.dense} selected={choice} onChoose={setPicked} />}
            <View style={styles.row}>
              <TouchableOpacity accessibilityRole="button" onPress={close} style={styles.button}>
                <Text style={styles.text}>{t("common.close")}</Text>
              </TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" onPress={confirm} disabled={busy || !choice}
                accessibilityState={{ disabled: busy || !choice }} testID="bigmoe-register-confirm"
                style={[styles.button, (busy || !choice) && styles.disabled]}>
                <Text style={styles.text}>{t(`bigmoe.${word}.confirm`)}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

function expertLine({ facts }: RegistrationPlan): string {
  return facts.expertUsedCount
    ? t("bigmoe.facts.experts", { used: facts.expertUsedCount, count: facts.expertCount })
    : t("bigmoe.facts.expertsShort", { count: facts.expertCount });
}

export function phaseText(phase: EnginePhase): string | null {
  switch (phase.phase) {
    case "idle": return null;
    case "loading": return t("bigmoe.phase.loading", { seconds: phase.loadSeconds ?? 0 });
    case "reading": {
      const p = phase.promptTokens;
      return p && p.total > 0
        ? t("bigmoe.phase.readingPart", { percent: Math.min(100, Math.floor((p.done / p.total) * 100)) })
        : t("bigmoe.phase.reading");
    }
    default: return t(`bigmoe.phase.${phase.phase}`);
  }
}

/** On a model that belongs to the engine: how it runs, and what it is doing. */
export function BigMoeCard({ model }: { model: InstalledModel }) {
  return model.backend === "bigmoe" ? <Card key={model.id} model={model} /> : null;
}

function Card({ model }: { model: InstalledModel }) {
  const probed = useProbe(true);
  const [shape, setShape] = useState<{ dense: DenseShape | null; whole: boolean } | null>(null);
  const [preset, setPreset] = useState<ComputeMode | null>(null);
  const offers = probed && shape ? bigMoeOffers(probed.probe, shape.dense) : null;
  const layered = probed && shape ? computeOffers(probed.probe, shape.dense).find((o) => isLayerSplit(o.compute)) : null;
  const activity = useBigMoeActivity();
  const activating = useModelStore((s) => s.activating);
  const unloading = useModelStore((s) => s.unloading);
  const reloadActive = useModelStore((s) => s.reloadActive);
  const refresh = useModelStore((s) => s.refresh);
  const [saved, setSaved] = useState<BigMoeCompute | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    Promise.all([loadCompute(model.id), loadDenseShape(model.id), loadDefaultMode(), wholeOnNpu(model.id)])
      .then(([c, dense, forAll, whole]) => { if (alive) { setSaved(c); setShape({ dense, whole }); setPreset(forAll); } })
      .catch((err) => { if (alive) setError(String(err)); });
    return () => { alive = false; };
    // Read again after a load: the question about the NPU may have changed the choice.
  }, [model.id, activating]);
  useEffect(() => {
    completeFacts(model.id).then((changed) => (changed ? refresh() : undefined))
      .catch((err) => console.warn("[bigmoe] model file not read:", err));
  }, [model.id, refresh]);

  const resolved = offers ? resolveMode(null, preset, offers, "bigmoe", shape?.whole) : null;
  const automatic = resolved?.mode ? bigMoeCompute(resolved.mode) : null;
  const selected = saved ?? automatic;
  const mine = bigMoeBackend.loadedSession()?.modelId === model.id;
  const loaded = mine ? bigMoeBackend.loadedCompute() : null;
  const busy = !!activating || !!unloading;
  const phase = mine || activating === model.id ? phaseText(activity) : null;
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  const choose = (compute: BigMoeCompute | null) => {
    setError(null);
    saveCompute(model.id, compute).then(() => {
      bigMoeBackend.setCompute(model.id, compute ?? automatic);
      setSaved(compute);
    }).catch(fail);
  };
  return (
    <View style={styles.card} testID={`bigmoe-card-${model.id}`}>
      <Text style={styles.title}>{t("compute.title")}</Text>
      {offers && resolved && (
        <ModeList id={model.id} offers={offers} selected={saved && bigMoeMode(saved)} automatic={automaticNote(resolved)}
          hints={{ npu_cpu: t("compute.hint.npuCpu"), npu: computeHint("npu_only", shape?.dense ?? null), cpu: computeHint("cpu_only", null) }}
          disabled={busy} onChoose={(mode) => choose(mode && bigMoeCompute(mode))} />
      )}
      {/* A large ordinary model has two ways to share the work between the NPU and the CPU. */}
      {saved && bigMoeMode(saved) === "npu_cpu" && layered && (
        <Choices offers={[{ compute: "npu_reads", reason: layered.reason }, isLayerSplit(saved) ? { ...layered, compute: saved } : layered]}
          dense={shape?.dense ?? null} selected={saved} disabled={busy} onChoose={choose} />
      )}
      {shape && untested(shape.dense) && <Text style={styles.hint}>{t("bigmoe.dense.untested")}</Text>}
      {phase && <Text style={styles.hint} accessibilityLiveRegion="polite">{phase}</Text>}
      {loaded && selected && loaded !== selected && (
        <>
          <Text style={styles.hint}>{t("bigmoe.compute.nextLoad")}</Text>
          <TouchableOpacity accessibilityRole="button" disabled={busy} accessibilityState={{ disabled: busy }}
            onPress={() => { setError(null); reloadActive(model.id).catch(fail); }}
            style={[styles.button, busy && styles.disabled]}>
            <Text style={styles.text}>{t("bigmoe.compute.reload")}</Text>
          </TouchableOpacity>
        </>
      )}
      {error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

/** Lets ordinary models be added too. Nothing without the engine, or where they need no switch. */
export function BigMoeDenseSwitch() {
  const inBuild = isBigMoeBuild() && !replacesGenieX();
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    if (inBuild) denseModelsAllowed().then((v) => { if (alive) setOn(v); }).catch(() => undefined);
    return () => { alive = false; };
  }, [inBuild]);
  if (!inBuild) return null;
  const change = (next: boolean) => {
    allowDenseModels(next).then(() => setOn(next))
      .catch((err) => Alert.alert(t("bigmoe.dense.title"), err instanceof Error ? err.message : String(err)));
  };
  return (
    <View style={styles.switchRow}>
      <View style={styles.grow}>
        <Text style={styles.text}>{t("bigmoe.dense.title")}</Text>
        <Text style={styles.hint}>{t("bigmoe.dense.hint")}</Text>
      </View>
      <Switch value={on} onValueChange={change} accessibilityLabel={t("bigmoe.dense.title")} testID="bigmoe-dense-switch" />
    </View>
  );
}

/** How long the engine may wait on the NPU. Every valid value is saved as it is typed. */
export function BigMoeWaitLimit() {
  const inBuild = isBigMoeBuild();
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (inBuild) {
      loadNpuWaitSeconds().then((v) => { if (alive) setText(String(v)); })
        .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    }
    return () => { alive = false; };
  }, [inBuild]);
  if (!inBuild) return null;
  const change = (next: string) => {
    setText(next);
    const seconds = parseNpuWaitSeconds(next);
    setError(seconds === null ? t("bigmoe.wait.invalid") : null);
    if (seconds !== null) {
      saveNpuWaitSeconds(seconds).catch((err) => setError(err instanceof Error ? err.message : String(err)));
    }
  };
  return (
    <FormField label={t("bigmoe.wait.title")} helper={t("bigmoe.wait.hint")} error={error} value={text ?? ""}
      editable={text !== null} onChangeText={change} keyboardType="number-pad" maxLength={5} testID="bigmoe-npu-wait" />
  );
}

const styles = StyleSheet.create({
  card: { marginTop: spacing.md, gap: spacing.sm },
  title: { ...typography.bodySmall, color: colors.textPrimary, fontWeight: "600" },
  text: { ...typography.bodySmall, color: colors.textPrimary, flexShrink: 1 },
  hint: { ...typography.caption, color: colors.textSecondary },
  error: { ...typography.caption, color: colors.error },
  choices: { gap: spacing.sm },
  choice: { minHeight: 48, justifyContent: "center", padding: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radii.md },
  selected: { backgroundColor: colors.accentMuted, borderColor: colors.accent },
  disabled: { opacity: 0.5 },
  button: { marginTop: spacing.sm, minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.md,
    borderWidth: 1, borderColor: colors.border, borderRadius: radii.md },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.md, marginTop: spacing.lg },
  grow: { flex: 1 },
  row: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.sm },
  backdrop: { flex: 1, justifyContent: "center", padding: spacing.lg, backgroundColor: colors.overlay },
  sheet: { padding: spacing.lg, gap: spacing.sm, borderRadius: radii.lg, backgroundColor: colors.surface },
});
