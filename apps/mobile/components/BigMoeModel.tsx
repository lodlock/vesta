// The BigMoE engine on the Models screen: adding an expert model to it, and on such a model's
// card how it runs and what the engine is doing.

import { useEffect, useState } from "react";
import { Alert, Modal, StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";
import type { InstalledModel } from "../lib/models/types";
import { bigMoeNative, isBigMoeBuild, type BigMoeProbe } from "../lib/native/bigmoe";
import { bigMoeBackend } from "../lib/llm/backends/bigmoe-instance";
import { computeHint, computeLabel, computeOffers, defaultCompute, denseCheckedOnPhone, layersOnNpu, layersThatFit, mostLayers, placesLayers, sharedCompute, untested,
  type BigMoeCompute, type ComputeOffer, type DenseShape } from "../lib/bigmoe/compute";
import { allowDenseModels, denseModelsAllowed, loadCompute, loadDenseShape, loadNpuCheck, loadNpuWaitSeconds, settleNpuCheck, parseNpuWaitSeconds, saveCompute, wholeOnNpu,
  saveNpuWaitSeconds } from "../lib/bigmoe/settings";
import { forgetFits, loadFits, type Fits } from "../lib/bigmoe/fits";
import { npuMemoryOf } from "../lib/bigmoe/npu-memory-device";
import type { NpuMemory } from "../lib/bigmoe/npu-memory";
import { FormField } from "./KeyboardAwareForm";
import { completeFacts, registrationOffer, type RegistrationPlan } from "../lib/bigmoe/registration";
import { previewTakeover, recoverTakeover, takeOver } from "../lib/bigmoe/takeover";
import { replacesGenieX } from "../lib/bigmoe/variant";
import { useBigMoeActivity } from "../lib/bigmoe/activity";
import { canChangeEngine, runOnLlama } from "../lib/bigmoe/one-entry";
import { fileFacts, gpuState } from "../lib/compute/device";
import { llamaCompute } from "../lib/compute/llama-compute";
import { loadedSession, noteLlamaCompute } from "../lib/llm/llm-engine";
import { bigMoeCompute, bigMoeMode, bigMoeOffers, ggufOffers, isLayerSplit, llamaOffers, resolveMode, withFreeMemory, type ComputeMode, type FileFacts, type ModeOffer } from "../lib/compute/modes";
import { loadDefaultMode } from "../lib/compute/store";
import { askRisk, checkWarning, withCheck, type RiskAnswer } from "../lib/compute/risk";
import { acceptLlamaCheck, forgetLlamaCheck, loadChecks } from "../lib/compute/store";
import type { CheckResult } from "../lib/compute/check";
import { automaticNote, ModeList } from "./ComputeModes";
import type { EnginePhase } from "../lib/bigmoe/engine";
import { CancelLoad } from "./CancelLoad";
import { ModelTest } from "./ModelTest";
import { useModelStore } from "../lib/store/model-store";
import { speedLine } from "../lib/bigmoe/speed-line";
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
      {offers.map(({ compute, reason, warning }) => {
        const off = disabled || reason !== null;
        const note = reason ?? warning ?? computeHint(compute, dense);
        return (
          <TouchableOpacity key={compute} accessibilityRole="radio" accessibilityLabel={computeLabel(compute)}
            accessibilityState={{ checked: selected === compute, disabled: off }} disabled={off}
            onPress={() => void (async () => { if (!warning || await askRisk(computeLabel(compute), warning)) onChoose(compute); })()} testID={`bigmoe-compute-${compute}`}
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
 * On a GGUF that GenieX ran, in the app without GenieX: "Use with the NPU engine". Every other GGUF
 * has the NPU modes on its card (./ComputeModes).
 */
export function BigMoeAction({ model }: { model: InstalledModel }) {
  const installed = useModelStore((s) => s.installed);
  const refresh = useModelStore((s) => s.refresh);
  const activate = useModelStore((s) => s.activate);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<RegistrationPlan | null>(null);
  const [picked, setPicked] = useState<BigMoeCompute | null>(null);
  const [memory, setMemory] = useState<NpuMemory | null>(null);
  const probed = useProbe(plan !== null);
  const offers = probed && plan ? computeOffers(probed.probe, plan.dense, memory) : null;
  const offer = registrationOffer(model, installed, isBigMoeBuild());
  const takeover = offer.show === "takeover";
  useEffect(() => {
    if (!takeover) return;
    recoverTakeover(model).then((changed) => (changed ? refresh() : undefined))
      .catch((err) => console.warn("[bigmoe] takeover not finished:", err));
    // Once per entry: it finishes what a killed app left.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takeover, model.id]);
  const choice = picked ?? (offers ? defaultCompute(offers, plan?.dense ?? null) : null);
  const [takeoverCheck, setTakeoverCheck] = useState<{ modelId: string; choice: BigMoeCompute; check: CheckResult | null } | null>(null);
  useEffect(() => {
    let alive = true;
    if (!plan || !choice || !placesLayers(choice)) return;
    loadNpuCheck(model.id, choice)
      .then((check) => { if (alive) setTakeoverCheck({ modelId: model.id, choice, check }); })
      .catch(() => { if (alive) setTakeoverCheck({ modelId: model.id, choice, check: null }); });
    return () => { alive = false; };
  }, [plan, choice, model.id]);
  const activeTakeoverCheck = takeoverCheck && takeoverCheck.modelId === model.id && takeoverCheck.choice === choice
    ? takeoverCheck.check
    : null;
  if (!takeover) return null;
  const close = () => { setPlan(null); setPicked(null); };
  const refuse = (reason: string) => Alert.alert(t("bigmoe.takeover.refused"), reason);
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
    const verdict = await previewTakeover(model.id);
    if (verdict.ok) {
      setMemory(await npuMemoryOf(model, verdict.dense));
      setPlan(verdict);
    }
    else refuse(verdict.reason);
  });
  const confirm = () => run(async () => {
    if (!choice) return;
    const result = await takeOver(model.id, picked);
    close();
    if (!result.ok) refuse(result.reason);
    await refresh();
    // It was selected and could not run until now.
    if (result.ok && model.isActive) await activate(model.id);
  });
  return (
    <>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("bigmoe.takeover.button")}
        accessibilityState={{ disabled: busy }} disabled={busy} onPress={start}
        style={[styles.button, busy && styles.disabled]} testID={`bigmoe-register-${model.id}`}>
        <Text style={styles.text}>{t(busy ? "bigmoe.register.reading" : "bigmoe.takeover.button")}</Text>
      </TouchableOpacity>
      <Modal visible={plan !== null} transparent animationType="fade" onRequestClose={close}>
        <View style={styles.backdrop}>
          <View style={styles.sheet}>
            <Text style={styles.title}>{t("bigmoe.takeover.title")}</Text>
            <Text style={styles.text}>{t("bigmoe.takeover.body", { model: model.displayName })}</Text>
            {plan && !plan.dense && <Text style={styles.hint}>{expertLine(plan)}</Text>}
            {plan && plan.parts.length > 1 && (
              <Text style={styles.hint}>
                {t("bigmoe.register.parts", { count: plan.parts.length, size: (plan.totalBytes / 1e9).toFixed(1) })}
              </Text>
            )}
            <Text style={styles.hint}>{t("bigmoe.takeover.file")}</Text>
            {plan && plan.facts.fileType === null && <Text style={styles.hint}>{t("bigmoe.takeover.quant")}</Text>}
            {plan && (denseCheckedOnPhone(activeTakeoverCheck)
              ? <Text style={styles.hint}>{t("bigmoe.dense.checked")}</Text>
              : untested(plan.dense) && <Text style={styles.hint}>{t("bigmoe.dense.untested")}</Text>)}
            {offers && !choice && <Text style={styles.hint}>{t("bigmoe.compute.pickCpu")}</Text>}
            {offers && plan && <Choices offers={offers} dense={plan.dense} selected={choice} onChoose={setPicked} />}
            <View style={styles.row}>
              <TouchableOpacity accessibilityRole="button" onPress={close} style={styles.button}>
                <Text style={styles.text}>{t("common.close")}</Text>
              </TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" onPress={confirm} disabled={busy || !choice}
                accessibilityState={{ disabled: busy || !choice }} testID="bigmoe-register-confirm"
                style={[styles.button, (busy || !choice) && styles.disabled]}>
                <Text style={styles.text}>{t("bigmoe.takeover.confirm")}</Text>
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
  let base: string | null;
  switch (phase.phase) {
    case "idle": return null;
    case "loading": base = t(phase.makingRoom ? "bigmoe.phase.makingRoom" : "bigmoe.phase.loading", { seconds: phase.loadSeconds ?? 0 }); break;
    case "reading": {
      const p = phase.promptTokens;
      base = p && p.total > 0
        ? t("bigmoe.phase.readingPart", { percent: Math.min(100, Math.floor((p.done / p.total) * 100)) })
        : t("bigmoe.phase.reading");
      break;
    }
    default: base = t(`bigmoe.phase.${phase.phase}`);
  }
  return phase.detail ? `${base} ${phase.detail}` : base;
}

/** On a model that belongs to the engine: how it runs, and what it is doing. */
export function BigMoeCard({ model }: { model: InstalledModel }) {
  return model.backend === "bigmoe" ? <Card key={model.id} model={model} /> : null;
}

function Card({ model }: { model: InstalledModel }) {
  const probed = useProbe(true);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [layersCheck, setLayersCheck] = useState<CheckResult | null>(null);
  const [shape, setShape] = useState<{ dense: DenseShape | null; whole: boolean; memory: NpuMemory | null } | null>(null);
  const [preset, setPreset] = useState<ComputeMode | null>(null);
  const [llama, setLlama] = useState<{ offers: ModeOffer[]; facts: FileFacts | null } | null>(null);
  // An ordinary model of its own can also run on llama.cpp, which has the GPU modes and the usual CPU mode.
  const free = canChangeEngine(model);
  const own = probed && shape ? withCheck(bigMoeOffers(probed.probe, shape.dense, shape.memory), "npu", check) : null;
  const offers = !own || (free && !llama) ? null : !llama ? own : ggufOffers(llama.offers, own)
    .map((o) => (o.mode === "cpu" && !shape?.dense ? own.find((n) => n.mode === "cpu")! : o));
  const layered = probed && shape ? computeOffers(probed.probe, shape.dense, shape.memory) : null;
  const splitWay = layered?.find((o) => isLayerSplit(o.compute));
  const shared = sharedCompute(shape?.dense ?? null, shape?.memory ?? null);
  const [layersText, setLayersText] = useState<string | null>(null);
  const activity = useBigMoeActivity();
  const activating = useModelStore((s) => s.activating);
  const unloading = useModelStore((s) => s.unloading);
  const reloadActive = useModelStore((s) => s.reloadActive);
  const refresh = useModelStore((s) => s.refresh);
  const [saved, setSaved] = useState<BigMoeCompute | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fits, setFits] = useState<Fits>({ ways: {} });
  const [reading, setReading] = useState(0);
  const { phase: doing } = activity;
  // Read again after a load and after an answer: both leave new figures.
  useEffect(() => {
    let alive = true;
    loadFits(model.id).then((found) => { if (alive) setFits(found); }, () => undefined);
    return () => { alive = false; };
  }, [model.id, activating, doing, reading]);
  useEffect(() => {
    let alive = true;
    if (!free) return;
    Promise.all([gpuState(), fileFacts(model.filePath), loadChecks(model.id)])
      .then(([gpu, facts, checks]) => {
        const split = llamaCompute("gpu_cpu", facts);
        const offers = withCheck(withCheck(llamaOffers(gpu, facts), "gpu", checks.gpu), "gpu_cpu", split && checks[split]);
        if (alive) setLlama({ offers, facts });
      })
      .catch((err) => { if (alive) setError(String(err)); });
    return () => { alive = false; };
  }, [free, model.id, model.filePath, activating]);
  useEffect(() => {
    let alive = true;
    Promise.all([loadCompute(model.id), loadDenseShape(model.id), loadDefaultMode(), wholeOnNpu(model.id), loadNpuCheck(model.id, "npu_only"), loadNpuCheck(model.id, "npu_layers:1")])
      .then(async ([c, dense, forAll, whole, compared, comparedLayers]) => {
        const memory = await npuMemoryOf({ id: model.id, filePath: model.filePath }, dense);
        if (alive) { setCheck(compared); setLayersCheck(comparedLayers); setSaved(c); setShape({ dense, whole, memory }); setPreset(forAll); }
      })
      .catch((err) => { if (alive) setError(String(err)); });
    return () => { alive = false; };
    // Read again after a load: the question about the NPU may have changed the choice.
  }, [model.id, model.filePath, activating]);
  useEffect(() => {
    completeFacts(model.id).then((changed) => (changed ? refresh() : undefined))
      .catch((err) => console.warn("[bigmoe] model file not read:", err));
  }, [model.id, refresh]);

  const resolved = offers ? resolveMode(null, preset, own ?? offers, "bigmoe", shape?.whole) : null;
  const automatic = resolved?.mode ? bigMoeCompute(resolved.mode, isLayerSplit(shared) ? fits.start ?? shared : shared) : null;
  const selected = saved ?? automatic;
  const elsewhere = loadedSession()?.modelId === model.id && loadedSession()?.backend !== "bigmoe";
  const mine = bigMoeBackend.loadedSession()?.modelId === model.id;
  const loaded = mine ? bigMoeBackend.loadedCompute() : null;
  const fewer = mine ? bigMoeBackend.loadedFewer() : null;
  const ran = loaded ?? selected;
  const busy = !!activating || !!unloading;
  const phase = mine || activating === model.id ? phaseText(activity) : null;
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  const choose = (compute: BigMoeCompute | null, answer: RiskAnswer = null) => {
    setError(null);
    settleNpuCheck(model.id, compute, answer).then(() => saveCompute(model.id, compute)).then(async () => {
      const [c, lc] = await Promise.all([loadNpuCheck(model.id, "npu_only"), loadNpuCheck(model.id, "npu_layers:1")]);
      setCheck(c);
      setLayersCheck(lc);
      bigMoeBackend.setCompute(model.id, compute ?? automatic);
      setSaved(compute);
    }).catch(fail);
  };
  const chooseMode = (mode: ComputeMode | null, answer: RiskAnswer) => {
    // The CPU alone: an expert model stays here, where it may be larger than memory.
    const there = free && (mode === "gpu" || mode === "gpu_cpu" || (mode === "cpu" && shape?.dense));
    const compute = there ? llamaCompute(mode, llama?.facts ?? null) : null;
    if (!there) {
      setLayersText(null);
      // The same mode again keeps the number of layers.
      return choose(mode === "npu_cpu" && isLayerSplit(saved) ? saved : mode && bigMoeCompute(mode, shared), answer);
    }
    if (!compute) return;
    setError(null);
    const settle = answer === "anyway" ? acceptLlamaCheck(model.id, compute)
      : answer === "again" ? forgetLlamaCheck(model.id, compute) : Promise.resolve();
    settle.then(() => runOnLlama(model.id, compute)).then(() => { noteLlamaCompute(model.id, compute); return refresh(); }).catch(fail);
  };
  const most = shape?.dense ? mostLayers(shape.dense) : 0;
  const typeLayers = (text: string) => {
    setLayersText(text);
    const layers = /^\d{1,2}$/.test(text) ? Number(text) : 0;
    if (layers >= 1 && layers <= most) choose(`npu_layers:${layers}`);
    else setError(t("compute.layers.invalid", { max: most }));
  };
  const ownLayers = saved && splitWay ? layersOnNpu(saved) : null;
  return (
    <View style={styles.card} testID={`bigmoe-card-${model.id}`}>
      <Text style={styles.title}>{t("compute.title")}</Text>
      {shape && <Text style={styles.hint}>{t(shape.dense ? "compute.engine.npu" : "compute.engine.expert")}</Text>}
      {offers && resolved && (
        <ModeList id={model.id} offers={withFreeMemory(offers, shape?.memory ?? null, saved && isLayerSplit(saved) ? saved : automatic && isLayerSplit(automatic) ? automatic : shared)} selected={saved && bigMoeMode(saved)} automatic={[automaticNote(resolved), automatic && isLayerSplit(automatic) && computeLabel(automatic) + "."].filter(Boolean).join(" ")}
          hints={{ npu_cpu: t(splitWay ? "compute.hint.npuLayers" : "compute.hint.npuCpu"), npu: computeHint("npu_only", shape?.dense ?? null), cpu: free && shape?.dense ? null : computeHint("cpu_only", null),
            gpu: t("compute.hint.gpu"), gpu_cpu: t("compute.hint.gpuCpu") }}
          disabled={busy} onChoose={chooseMode} />
      )}
      {/* A large ordinary model has two ways to share the work between the NPU and the CPU. */}
      {saved && bigMoeMode(saved) === "npu_cpu" && splitWay && (
        <Choices offers={[isLayerSplit(saved) ? { ...splitWay, compute: saved } : splitWay, layered!.find((o) => o.compute === "npu_reads")!]}
          dense={shape?.dense ?? null} selected={saved} disabled={busy} onChoose={choose} />
      )}
      {ownLayers !== null && shape?.dense && (
        <FormField label={t("bigmoe.layers.title")} error={error} value={layersText ?? String(ownLayers)} editable={!busy}
          helper={t("bigmoe.layers.hint", { max: most, fits: layersThatFit(shape.dense, shape.memory?.contextBytes) })}
          onChangeText={typeLayers} keyboardType="number-pad" maxLength={2} testID={`bigmoe-layers-${model.id}`} />
      )}
      {(() => {
        const modeCheck = ran === "npu_only" ? check : ran && layersOnNpu(ran) !== null ? layersCheck : null;
        if (denseCheckedOnPhone(modeCheck)) return <Text style={styles.hint}>{t("bigmoe.dense.checked")}</Text>;
        const warn = modeCheck ? checkWarning(modeCheck) : null;
        if (warn) return <Text style={styles.hint}>{warn}</Text>;
        return shape && untested(shape.dense) ? <Text style={styles.hint}>{t("bigmoe.dense.untested")}</Text> : null;
      })()}
      {fewer && <Text style={styles.hint}>{t("bigmoe.fewer", { got: fewer.got, asked: fewer.asked, reason: fewer.reason })}</Text>}
      {ran && <Text style={styles.hint} testID={`bigmoe-speed-${model.id}`}>{speedLine(ran, fits.ways[ran])}</Text>}
      {(fits.start || Object.keys(fits.ways).length > 0) && (
        <TouchableOpacity accessibilityRole="button" testID={`bigmoe-forget-${model.id}`} style={styles.forget}
          onPress={() => { forgetFits(model.id).then(() => setReading((n) => n + 1)).catch(fail); }}>
          <Text style={styles.link}>{t("bigmoe.speed.forget")}</Text>
        </TouchableOpacity>
      )}
      {shape?.dense && layered && (
        <ModelTest model={model} fits={fits} disabled={busy} onDone={() => setReading((n) => n + 1)}
          reason={(splitWay ?? layered.find((o) => o.compute === "npu_only"))?.reason ?? null} />
      )}
      {phase && <Text style={styles.hint} accessibilityLiveRegion="polite">{phase}</Text>}
      {activating === model.id && <CancelLoad />}
      {(elsewhere || (loaded && selected && loaded !== selected && !fewer)) && (
        <>
          <Text style={styles.hint}>{t("bigmoe.compute.nextLoad")}</Text>
          <TouchableOpacity accessibilityRole="button" disabled={busy} accessibilityState={{ disabled: busy }}
            onPress={() => { setError(null); reloadActive(model.id).catch(fail); }}
            style={[styles.button, busy && styles.disabled]}>
            <Text style={styles.text}>{t("bigmoe.compute.reload")}</Text>
          </TouchableOpacity>
        </>
      )}
      {error && ownLayers === null && <Text style={styles.error}>{error}</Text>}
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
  forget: { minHeight: 48, justifyContent: "center", alignSelf: "flex-start" },
  link: { ...typography.button, color: colors.accent },
  row: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.sm },
  backdrop: { flex: 1, justifyContent: "center", padding: spacing.lg, backgroundColor: colors.overlay },
  sheet: { padding: spacing.lg, gap: spacing.sm, borderRadius: radii.lg, backgroundColor: colors.surface },
});
