// G22-M1: "Run with GenieX (experimental)" on an installed llama.cpp GGUF, and
// the facts line shown on the alternate registration it creates.
//
// Registering reads the GGUF's own metadata, then asks the user to choose the
// compute mode explicitly (CPU or GPU, the two every readable GGUF is offered).
// HTP and hybrid, where the quantization has Hexagon kernels, are chosen later
// in the row's compute selector. Nothing is copied, moved or downloaded; the
// original row is left exactly as it is.

import { useState } from "react";
import { Alert, Text, TouchableOpacity, StyleSheet, View } from "react-native";
import type { InstalledModel } from "../lib/models/types";
import { isNpuBuild } from "../lib/native/npu";
import { isGenieXPathRegistration } from "../lib/models/geniex-gguf-lane";
import { useModelStore } from "../lib/store/model-store";
import { colors, spacing, typography } from "../lib/theme";

/**
 * What a row shows for this action. Pure.
 *
 * - `none`: the action does not apply to this kind of row at all (a build
 *   without GenieX, a QAIRT or manager-imported row, an alternate itself, an
 *   embedding or router model). Nothing is drawn.
 * - `action`: the button.
 * - `reason`: an installed llama.cpp chat GGUF that cannot be registered right
 *   now. The sentence is drawn instead of the button, so the function is never
 *   silently missing from a row that would otherwise qualify.
 *
 * The full eligibility (models directory, GGUF metadata, filename/metadata
 * agreement) is decided by `alternateEligibility` when the button is tapped;
 * its refusals are shown then.
 */
export type GenieXAlternateOffer =
  | { show: "none" }
  | { show: "action" }
  | { show: "reason"; reason: string };

export function genieXAlternateOffer(model: InstalledModel, installed: readonly InstalledModel[],
  inBuild: boolean): GenieXAlternateOffer {
  if (!inBuild) return { show: "none" };
  if (model.backend !== "llama_cpp" || model.artifact !== "gguf") return { show: "none" };
  if (model.runtimeModelName || model.sharedArtifactOf || model.role !== "primary") return { show: "none" };
  const existing = installed.find((m) => m.id !== model.id && m.backend === "geniex_llama_cpp" &&
    (m.sharedArtifactOf === model.id || m.filePath === model.filePath));
  if (existing) {
    return { show: "reason", reason: `GenieX: already registered as "${existing.displayName}" (listed under Installed).` };
  }
  if (model.state !== "ready") {
    return { show: "reason", reason: "Run with GenieX (experimental) is offered once this model is ready." };
  }
  return { show: "action" };
}

/** Whether the button itself is drawn for `model`. Pure. */
export function offersGenieXAlternate(model: InstalledModel, installed: readonly InstalledModel[],
  inBuild: boolean): boolean {
  return genieXAlternateOffer(model, installed, inBuild).show === "action";
}

export function GenieXAlternateAction({ model }: { model: InstalledModel }) {
  const installed = useModelStore((s) => s.installed);
  const preview = useModelStore((s) => s.previewGenieXAlternate);
  const register = useModelStore((s) => s.registerGenieXAlternate);
  const [busy, setBusy] = useState(false);
  const offer = genieXAlternateOffer(model, installed, isNpuBuild());
  if (offer.show === "none") return null;
  if (offer.show === "reason") {
    return <Text style={styles.hint} testID={`geniex-alternate-reason-${model.id}`}>{offer.reason}</Text>;
  }

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const verdict = await preview(model.id);
      if (!verdict.ok) {
        Alert.alert("Cannot run with GenieX", verdict.reason);
        return;
      }
      const quant = verdict.quant ?? "not declared";
      const hexagon = verdict.quant && ["Q4_0", "Q4_1", "Q8_0", "IQ4_NL", "MXFP4_MOE"].includes(verdict.quant);
      Alert.alert(
        "Run with GenieX (experimental)",
        [
          `Adds a second entry for the same file, run by the Qualcomm GenieX llama.cpp runtime. ` +
            `The file is not copied or moved, and ${model.displayName} stays as it is.`,
          `Quantization (from the file's GGUF metadata): ${quant}.`,
          hexagon
            ? "Offered: CPU and Adreno GPU now; HTP and HTP + CPU hybrid can be chosen afterwards."
            : "Offered: CPU and Adreno GPU. HTP and hybrid are not offered: this quantization has no Hexagon kernels.",
          ...verdict.warnings,
          "Every mode is experimental until it has generated successfully on this device. " +
            "Nothing falls back to llama.cpp CPU automatically. Choose the compute mode:",
        ].join("\n\n"),
        [
          { text: "Cancel", style: "cancel" },
          { text: "CPU", onPress: () => { register(model.id, "cpu").catch(() => {}); } },
          { text: "GPU (OpenCL)", onPress: () => { register(model.id, "gpu").catch(() => {}); } },
        ],
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <TouchableOpacity accessibilityRole="button" accessibilityLabel="Run with GenieX (experimental)"
      accessibilityState={{ disabled: busy }} disabled={busy} onPress={start}
      style={[styles.btn, busy && styles.disabled]} testID={`geniex-alternate-${model.id}`}>
      <Text style={styles.btnText}>{busy ? "Reading GGUF metadata..." : "Run with GenieX (experimental)"}</Text>
    </TouchableOpacity>
  );
}

/** The facts line for an alternate registration; nothing for any other row. */
export function GenieXAlternateFacts({ model }: { model: InstalledModel }) {
  const installed = useModelStore((s) => s.installed);
  if (!isGenieXPathRegistration(model)) return null;
  const original = installed.find((m) => m.id === model.sharedArtifactOf);
  return (
    <View testID={`geniex-alternate-facts-${model.id}`}>
      <Text style={styles.hint}>Backend: GenieX llama.cpp · EXPERIMENTAL</Text>
      <Text style={styles.hint}>
        Quantization (GGUF metadata): {model.quant ?? "not declared"}
        {model.ggufFileType != null ? ` (file_type ${model.ggufFileType})` : ""}
      </Text>
      <Text style={styles.hint}>
        Shares its file with: {original ? original.displayName : "a deleted entry (this entry now holds the file)"}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  btn: { marginTop: spacing.sm, minHeight: 44, justifyContent: "center", paddingHorizontal: spacing.md,
    borderWidth: 1, borderColor: colors.border, borderRadius: 8 },
  btnText: { ...typography.bodySmall, color: colors.textPrimary },
  disabled: { opacity: 0.5 },
  hint: { ...typography.caption, color: colors.textSecondary },
});
