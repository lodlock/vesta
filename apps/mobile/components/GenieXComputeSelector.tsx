import { useEffect, useRef, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet } from "react-native";
import type { InstalledModel } from "../lib/models/types";
import type { GenieXComputeUnit } from "../lib/native/npu";
import {
  loadGenieXComputeUnit,
  loadGenieXModelComputeUnit,
  saveGenieXModelComputeUnit,
} from "../lib/models/geniex-compute";
import { genieXLlamaCppBackend } from "../lib/llm/backends/geniex-llamacpp-instance";
import { getModelInfo, loadedBackendId, loadedSession } from "../lib/llm/llm-engine";
import { confirmNpuUse } from "../lib/models/npu-fit-prompt";
import { GENIEX_UNIT_LABELS, isGenieXPathRegistration } from "../lib/models/geniex-gguf-lane";
import { genieXMode, genieXOffers, genieXUnit, resolveMode, type ComputeMode, type Resolved } from "../lib/compute/modes";
import { loadDefaultMode } from "../lib/compute/store";
import { t } from "../lib/strings";
import { automaticNote, ModeList } from "./ComputeModes";
import { useModelStore } from "../lib/store/model-store";
import { colors, spacing, typography } from "../lib/theme";

const LABELS = GENIEX_UNIT_LABELS;

// Selecting a mode only records the choice for this model's NEXT load (see `loadFingerprint`); it
// changes no fallback-profile slot and confirms nothing. A mode becomes Confirmed when it has
// generated successfully under its own exact scope, never because it was selectable.

export function GenieXComputeSelector({ model }: { model: InstalledModel }) {
  if (model.backend !== "geniex_llama_cpp" || model.artifact !== "gguf") return null;
  // A manager-imported row, or (G22-M1) an alternate registration loaded by path.
  if (!model.runtimeModelName && !isGenieXPathRegistration(model)) return null;
  return <ModelComputeSelector key={model.id} model={model} />;
}

function ModelComputeSelector({ model }: { model: InstalledModel }) {
  const byPath = isGenieXPathRegistration(model);
  const offers = genieXOffers(model);
  const [selected, setSelected] = useState<GenieXComputeUnit | null>(null);
  /** What applies without a choice of its own, and why. */
  const [automatic, setAutomatic] = useState<Resolved>({ mode: null, from: "automatic", skipped: null });
  const [read, setRead] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef(false);
  const activating = useModelStore((s) => s.activating);
  const unloading = useModelStore((s) => s.unloading);
  const reloadActive = useModelStore((s) => s.reloadActive);

  useEffect(() => {
    let alive = true;
    (async () => {
      const scoped = await loadGenieXModelComputeUnit(model.id);
      // A path registration never inherits the global default: no choice
      // recorded means none made, and the lane refuses to load it until one is.
      const preset = byPath ? null : await loadDefaultMode();
      const laneDefault = byPath ? null : genieXMode(await loadGenieXComputeUnit());
      const found = resolveMode(null, preset, genieXOffers(model), "geniex_llama_cpp");
      if (alive) {
        setAutomatic(found.from === "default" ? found : { ...found, mode: laneDefault });
        genieXLlamaCppBackend.setModelComputeUnit(model.id, scoped ?? (found.from === "default" ? genieXUnit(found.mode!) : null));
        setSelected(scoped);
        setRead(true);
      }
    })().catch((e) => { if (alive) setError(`Could not read compute mode: ${String(e)}`); });
    return () => { alive = false; };
  }, [model.id]);

  const choose = async (mode: ComputeMode | null) => {
    const unit = mode && genieXUnit(mode);
    const next = unit ?? (automatic.mode && genieXUnit(automatic.mode));
    if (operation.current || !read) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    try {
      if (next && !(await confirmNpuUse(model, next))) return;
      await saveGenieXModelComputeUnit(model.id, unit);
      genieXLlamaCppBackend.setModelComputeUnit(model.id, unit ?? (automatic.from === "default" ? next : null));
      setSelected(unit);
    } catch (e) {
      setError(`Could not save compute mode: ${String(e)}`);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };

  const reload = async () => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    try {
      await reloadActive(model.id);
    } catch (e) {
      setError(`Compute mode saved, but reload failed: ${String(e)}`);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };

  // The session's own row id, not the path: an alternate registration shares
  // its path with the llama.cpp row it came from.
  const sessionId = loadedSession()?.modelId ?? null;
  const resident = model.isActive && loadedBackendId() === "geniex_llama_cpp" &&
    getModelInfo().path === model.filePath && (sessionId === null || sessionId === model.id);
  const loaded = resident ? genieXLlamaCppBackend.getLoadedComputeUnit() : null;
  const disabled = busy || !!activating || !!unloading || !read;
  return (
    <View style={styles.container} testID={`primary-compute-${model.id}`}>
      <Text style={styles.title}>{t("compute.title")}</Text>
      <ModeList id={model.id} offers={offers} selected={selected && genieXMode(selected)} automatic={read ? automaticNote(automatic) : ""}
        hints={{ npu_cpu: t("compute.hint.genieXNpuCpu") }} disabled={disabled} onChoose={choose} />
      {byPath && <Text style={styles.hint}>{t("compute.genieXExperimental")}</Text>}
      {loaded && <Text style={styles.hint}>Loaded: {LABELS[loaded]}</Text>}
      <Text style={styles.hint}>Saved for this model's next load. Selecting a mode is not a claim that it works;
        a mode is confirmed only after it has generated successfully on this device.</Text>
      {resident && (
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Reload selected model" disabled={disabled}
          accessibilityState={{ disabled }} onPress={reload} style={[styles.choice, disabled && styles.disabled]}>
          <Text style={styles.choiceText}>{busy ? "Please wait..." : "Reload selected model"}</Text>
        </TouchableOpacity>
      )}
      {error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginTop: spacing.md, gap: spacing.sm },
  title: { ...typography.bodySmall, color: colors.textPrimary, fontWeight: "600" },
  hint: { ...typography.caption, color: colors.textSecondary },
  choice: { minHeight: 48, justifyContent: "center", padding: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: 8 },
  choiceText: { ...typography.bodySmall, color: colors.textPrimary, flexShrink: 1 },
  disabled: { opacity: 0.5 },
  error: { ...typography.caption, color: colors.error },
});
