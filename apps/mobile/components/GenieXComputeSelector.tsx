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
import { getModelInfo, loadedBackendId } from "../lib/llm/llm-engine";
import { useModelStore } from "../lib/store/model-store";
import { colors, spacing, typography } from "../lib/theme";

const LABELS: Record<GenieXComputeUnit, string> = {
  npu: "HTP / NPU only",
  hybrid: "HTP + CPU hybrid",
  gpu: "Adreno GPU (OpenCL)",
  cpu: "CPU (GenieX llama.cpp)",
};

/**
 * Every compute unit the EXISTING GenieX llama.cpp lane can actually be asked
 * for, in the order they are offered.
 *
 * All four are aliases the native side already accepts and validates against
 * the SDK's own `ComputeUnitValue` before building `LlmCreateInput` - no new
 * runtime path, no invented mode, and nothing that bypasses the per-model load
 * lifecycle. Two of them were simply not reachable from here: `gpu` and `cpu`
 * were listed in LABELS and understood by the parser and the stored
 * preference, while this radio group hard-coded `npu` and `hybrid`. GPU was
 * therefore impossible to select as a model's PRIMARY execution mode, so no
 * GPU run could ever produce evidence for it.
 *
 * Selecting one still only records the choice for this model's NEXT load (see
 * `loadFingerprint`); it changes no fallback-profile slot and confirms nothing.
 * A mode becomes Confirmed when it has generated successfully under its own
 * exact scope, and never because it was selectable.
 */
const PRIMARY_COMPUTE_MODES = ["npu", "hybrid", "gpu", "cpu"] as const;

export function GenieXComputeSelector({ model }: { model: InstalledModel }) {
  if (model.backend !== "geniex_llama_cpp" || model.artifact !== "gguf" || !model.runtimeModelName) return null;
  return <ModelComputeSelector key={model.id} model={model} />;
}

function ModelComputeSelector({ model }: { model: InstalledModel }) {
  const [selected, setSelected] = useState<GenieXComputeUnit | null>(null);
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
      const unit = scoped ?? await loadGenieXComputeUnit();
      if (alive) {
        genieXLlamaCppBackend.setModelComputeUnit(model.id, scoped);
        setSelected(unit);
      }
    })().catch((e) => { if (alive) setError(`Could not read compute mode: ${String(e)}`); });
    return () => { alive = false; };
  }, [model.id]);

  const choose = async (unit: GenieXComputeUnit) => {
    if (operation.current || !selected) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    try {
      await saveGenieXModelComputeUnit(model.id, unit);
      genieXLlamaCppBackend.setModelComputeUnit(model.id, unit);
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

  const resident = model.isActive && loadedBackendId() === "geniex_llama_cpp" && getModelInfo().path === model.filePath;
  const loaded = resident ? genieXLlamaCppBackend.getLoadedComputeUnit() : null;
  const disabled = busy || !!activating || !!unloading || selected === null;
  return (
    <View style={styles.container} testID={`primary-compute-${model.id}`}>
      <Text style={styles.title}>Primary compute mode</Text>
      <Text style={styles.hint}>Selected: {selected ? LABELS[selected] : "Reading saved mode..."}</Text>
      <View accessibilityRole="radiogroup" style={styles.choices}>
        {PRIMARY_COMPUTE_MODES.map((unit) => (
          <TouchableOpacity
            key={unit}
            accessibilityRole="radio"
            accessibilityLabel={LABELS[unit]}
            accessibilityState={{ checked: selected === unit, disabled }}
            disabled={disabled}
            onPress={() => choose(unit)}
            style={[styles.choice, selected === unit && styles.selected, disabled && styles.disabled]}
          >
            <Text style={styles.choiceText}>{LABELS[unit]}</Text>
          </TouchableOpacity>
        ))}
      </View>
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
  choices: { gap: spacing.sm },
  choice: { minHeight: 48, justifyContent: "center", padding: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: 8 },
  selected: { backgroundColor: colors.accentMuted, borderColor: colors.accent },
  choiceText: { ...typography.bodySmall, color: colors.textPrimary, flexShrink: 1 },
  disabled: { opacity: 0.5 },
  error: { ...typography.caption, color: colors.error },
});
