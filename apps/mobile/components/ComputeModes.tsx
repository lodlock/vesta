// The choice of processor, looking the same for every engine: on each model's card, and as the
// default in the settings. Every mode is always listed; one that cannot be used says why.

import { useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import type { InstalledModel } from "../lib/models/types";
import { computeHint, sharedCompute } from "../lib/bigmoe/compute";
import { missingEngine } from "../lib/models/engine-in-build";
import { automaticNpuMode, npuPlan, runOnNpu, type NpuPlan } from "../lib/bigmoe/one-entry";
import { askRisk, withCheck, type RiskAnswer } from "../lib/compute/risk";
import { loadNpuCheck, settleNpuCheck } from "../lib/bigmoe/settings";
import { fileFacts, gpuState } from "../lib/compute/device";
import { gpuLayersOf, llamaCompute, llamaMode, type LlamaCompute } from "../lib/compute/llama-compute";
import { defaultOffers } from "../lib/compute/default-offers";
import { bigMoeCompute, bundleOffers, COMPUTE_MODES, ggufOffers, llamaOffers, modeLabel, resolveMode, withFreeMemory,
  type ComputeMode, type FileFacts, type ModeOffer, type Resolved } from "../lib/compute/modes";
import { acceptLlamaCheck, forgetLlamaCheck, loadChecks, loadDefaultMode, loadLlamaCompute, saveDefaultMode, saveLlamaCompute } from "../lib/compute/store";
import { loadedLlamaCompute, loadedSession, noteLlamaCompute } from "../lib/llm/llm-engine";
import { useModelStore } from "../lib/store/model-store";
import { FormField } from "./KeyboardAwareForm";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

/** What "Automatic" means for this model right now. */
export function automaticNote({ mode, from, skipped }: Resolved): string {
  const now = mode === null ? t("compute.automatic.pick")
    : t(from === "default" ? "compute.automatic.default" : "compute.automatic.now", { mode: modeLabel(mode) });
  return skipped?.reason
    ? `${now} ${t("compute.automatic.skipped", { mode: modeLabel(skipped.mode), reason: skipped.reason })}` : now;
}

/** `selected` null is Automatic. */
export function ModeList({ id, offers, selected, automatic, hints = {}, disabled, onChoose }: {
  id: string;
  offers: readonly ModeOffer[];
  selected: ComputeMode | null;
  automatic: string;
  hints?: Partial<Record<ComputeMode, string | null>>;
  disabled?: boolean;
  /** `answer` says how the user took a warning; null when there was none. */
  onChoose: (mode: ComputeMode | null, answer: RiskAnswer) => void;
}) {
  const press = async (mode: ComputeMode | null, label: string, offer?: ModeOffer) => {
    const answer = offer?.warning ? await askRisk(label, offer.warning, offer.recheck) : null;
    if (!offer?.warning || answer) onChoose(mode, answer);
  };
  const row = (mode: ComputeMode | null, label: string, reason: string | null, note: string | null, offer?: ModeOffer) => {
    const off = disabled || reason !== null;
    const chosen = selected === mode;
    return (
      <TouchableOpacity key={mode ?? "automatic"} accessibilityRole="radio" accessibilityLabel={label}
        accessibilityHint={reason ?? note ?? undefined} accessibilityState={{ checked: chosen, disabled: off }} disabled={off}
        onPress={() => void press(mode, label, offer)} testID={`compute-${id}-${mode ?? "automatic"}`}
        style={[styles.choice, chosen && styles.selected, off && styles.disabled]}>
        <Text style={styles.text}>{label}</Text>
        {(reason ?? note) && <Text style={styles.hint}>{reason ?? note}</Text>}
      </TouchableOpacity>
    );
  };
  return (
    <View accessibilityRole="radiogroup" style={styles.choices}>
      {row(null, t("compute.automatic"), null, automatic)}
      {offers.map((o) => row(o.mode, modeLabel(o.mode), o.reason, o.warning ?? hints[o.mode] ?? null, o))}
    </View>
  );
}

/** On the card of a model that llama.rn runs, or of a Qualcomm bundle. */
export function ComputeCard({ model }: { model: InstalledModel }) {
  if (missingEngine(model) || model.role === "embedding") return null;
  if (model.backend === "qualcomm_npu") {
    const offers = bundleOffers();
    return (
      <View style={styles.card}>
        <Text style={styles.title}>{t("compute.title")}</Text>
        <ModeList id={model.id} offers={offers} selected={null}
          automatic={automaticNote(resolveMode(null, null, offers, model.backend))} disabled onChoose={() => undefined} />
      </View>
    );
  }
  return model.backend === "llama_cpp" && model.artifact === "gguf" && model.state === "ready"
    ? <LlamaCard key={model.id} model={model} /> : null;
}

interface Known {
  offers: ModeOffer[];
  facts: FileFacts | null;
  own: LlamaCompute | null;
  preset: ComputeMode | null;
  agreed: string | null;
  /** The offers with what is free now; Automatic is worked out without it. */
  shown: ModeOffer[];
  npu: NpuPlan | null;
}

function LlamaCard({ model }: { model: InstalledModel }) {
  const activating = useModelStore((s) => s.activating);
  const unloading = useModelStore((s) => s.unloading);
  const reloadActive = useModelStore((s) => s.reloadActive);
  const refresh = useModelStore((s) => s.refresh);
  const [known, setKnown] = useState<Known | null>(null);
  const [layersText, setLayersText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(0);
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  useEffect(() => {
    let alive = true;
    (async () => {
      const [gpu, facts, own, preset, checks, npu] = await Promise.all([
        gpuState(), fileFacts(model.filePath), loadLlamaCompute(model.id), loadDefaultMode(), loadChecks(model.id), npuPlan(model)]);
      const check = own ? checks[own] : undefined;
      const split = own && llamaMode(own) === "gpu_cpu" ? own : llamaCompute("gpu_cpu", facts);
      const llama = withCheck(withCheck(llamaOffers(gpu, facts), "gpu", checks.gpu), "gpu_cpu", split && checks[split]);
      const npuCheck = npu && await loadNpuCheck(model.id, "npu_only");
      const offers = ggufOffers(llama, npu ? withCheck(npu.offers, "npu", npuCheck) : null);
      if (alive) setKnown({ offers, shown: withFreeMemory(offers, npu?.memory ?? null, npu ? sharedCompute(npu.dense, npu.memory) : undefined), facts, own, preset, npu,
        agreed: check?.verdict === "passed" ? t("compute.check.passed", { agreed: check.agreed, places: check.places }) : null });
    })().catch((err) => { if (alive) fail(err); });
    return () => { alive = false; };
    // Read again after a load: a question may have changed the choice, and the check has a result.
  }, [model, activating, reading]);
  if (!known) return error ? <Text style={styles.error}>{error}</Text> : null;

  const { own, facts, npu } = known;
  const busy = !!activating || !!unloading;
  const found = resolveMode(null, known.preset, known.offers, model.backend);
  const resolved: Resolved = found.from === "automatic" ? { ...found, mode: automaticNpuMode(npu) ?? found.mode } : found;
  const wanted = own ?? (resolved.mode && llamaCompute(resolved.mode, facts));
  // Another engine may still hold it: then the change also applies at the next load.
  const loaded = loadedSession()?.modelId === model.id ? loadedLlamaCompute() ?? "other" : null;
  const max = facts?.layers ? facts.layers - 1 : 0;
  const save = (compute: LlamaCompute | null, answer: RiskAnswer = null) => {
    setError(null);
    (async () => {
      // Before the choice is saved: saving forgets a failed comparison that was not accepted.
      if (compute && answer === "anyway") await acceptLlamaCheck(model.id, compute);
      if (compute && answer === "again") await forgetLlamaCheck(model.id, compute);
      await saveLlamaCompute(model.id, compute);
    })().then(() => {
      noteLlamaCompute(model.id, compute ?? (resolved.mode && llamaCompute(resolved.mode, facts)));
      setReading((n) => n + 1);
    }).catch(fail);
  };
  const choose = (mode: ComputeMode | null, answer: RiskAnswer) => {
    setLayersText(null);
    const onNpu = mode && bigMoeCompute(mode, npu ? sharedCompute(npu.dense, npu.memory) : undefined);
    const automatic = mode === null && resolved.mode ? bigMoeCompute(resolved.mode) : null;
    if ((onNpu && mode !== "cpu") || (automatic && resolved.mode !== "cpu")) {
      setError(null);
      settleNpuCheck(model.id, onNpu, answer).then(() => runOnNpu(model.id, onNpu)).then((done) => (done.ok ? refresh() : setError(done.reason))).catch(fail);
      return;
    }
    // The same mode again keeps the number of layers and only asks for another try.
    save(mode === null ? null : own && llamaMode(own) === mode ? own : llamaCompute(mode, facts), answer);
  };
  const typeLayers = (text: string) => {
    setLayersText(text);
    const layers = /^\d{1,3}$/.test(text) ? Number(text) : 0;
    if (layers >= 1 && layers <= max) save(`gpu_layers:${layers}`);
    else setError(t("compute.layers.invalid", { max }));
  };
  const layers = own ? gpuLayersOf(own) : null;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("compute.title")}</Text>
      <Text style={styles.hint}>{t("compute.engine.llama")}</Text>
      <ModeList id={model.id} offers={known.shown} selected={own && llamaMode(own)} automatic={[automaticNote(resolved), npu?.ask && t("compute.automatic.ask")].filter(Boolean).join(" ")}
        hints={{ npu_cpu: t("compute.hint.npuCpu"), npu: computeHint("npu_only", npu?.dense ?? null), gpu: t("compute.hint.gpu"), gpu_cpu: t("compute.hint.gpuCpu") }} disabled={busy} onChoose={choose} />
      {layers !== null && (
        <FormField label={t("compute.layers.title")} helper={t("compute.layers.hint", { max })} error={error}
          value={layersText ?? String(layers)} editable={!busy} onChangeText={typeLayers} keyboardType="number-pad"
          maxLength={3} testID={`compute-layers-${model.id}`} />
      )}
      {known.agreed && <Text style={styles.hint}>{known.agreed}</Text>}
      {loaded && wanted && loaded !== wanted && (
        <>
          <Text style={styles.hint}>{t("bigmoe.compute.nextLoad")}</Text>
          <TouchableOpacity accessibilityRole="button" disabled={busy} accessibilityState={{ disabled: busy }}
            onPress={() => { setError(null); reloadActive(model.id).catch(fail); }} testID={`compute-reload-${model.id}`}
            style={[styles.button, busy && styles.disabled]}>
            <Text style={styles.text}>{t("bigmoe.compute.reload")}</Text>
          </TouchableOpacity>
        </>
      )}
      {error && layers === null && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

/** In the settings: the mode for every model without a choice of its own. */
export function ComputeDefault() {
  const [state, setState] = useState<{ offers: ModeOffer[]; selected: ComputeMode | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  useEffect(() => {
    let alive = true;
    (async () => {
      const [offers, selected] = await Promise.all([defaultOffers(), loadDefaultMode()]);
      if (alive) setState({ offers, selected });
    })().catch((err) => { if (alive) fail(err); });
    return () => { alive = false; };
  }, []);
  const choose = (mode: ComputeMode | null) => {
    setError(null);
    saveDefaultMode(mode).then(() => {
      // Which entries follow the default is read again at their next load.
      noteLlamaCompute(null, null);
      setState((s) => s && { ...s, selected: mode });
    }).catch(fail);
  };
  return (
    <View style={styles.card}>
      <Text style={styles.hint}>{t("compute.default.hint")}</Text>
      <ModeList id="default" offers={state?.offers ?? COMPUTE_MODES.map((mode) => ({ mode, reason: null }))}
        selected={state?.selected ?? null} automatic={t("compute.default.automatic")} disabled={!state} onChoose={choose} />
      {error && <Text style={styles.error}>{error}</Text>}
    </View>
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
});
