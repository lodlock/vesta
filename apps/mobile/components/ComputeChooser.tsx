// G22-M2: the explicit runtime / compute choice, shared by a catalog download
// and M1's "Run with GenieX" (D-M2-5).
//
// It replaces a three-button Alert, which could hold only CPU and GPU. Every
// GenieX unit is listed in the lane's own order; one this artifact or device
// is not offered is drawn disabled with the reason the compatibility
// functions gave. Nothing is preselected and the confirm button stays
// disabled until the user has picked a row (D-M2-2). Choosing a unit records
// an intent for the next load; it attests nothing.

import { useState } from "react";
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import type { GenieXComputeUnit } from "../lib/native/npu";
import {
  GENIEX_UNIT_ORDER,
  GENIEX_UNIT_LABELS,
  type ComputeOffer,
  type DownloadLane,
} from "../lib/models/geniex-gguf-lane";
import { colors, radii, spacing, typography } from "../lib/theme";

export interface ChooserOption {
  key: string;
  label: string;
  /** Null when it may be chosen; otherwise the sentence saying why not. */
  disabledReason: string | null;
}

/** Whether the GenieX runtime can be offered at all on this device right now. */
export interface GenieXRuntimeState {
  /** False only when the runtime was probed and did not start. */
  usable: boolean;
  reason: string | null;
}

export function genieXRuntimeState(npu: { probed?: boolean; available?: boolean; reason?: string | null } | undefined): GenieXRuntimeState {
  if (npu?.probed && !npu.available) {
    return { usable: false, reason: `The GenieX runtime did not start on this device${npu.reason ? `: ${npu.reason}` : "."}` };
  }
  return { usable: true, reason: null };
}

/** The four GenieX rows, from `offers` (the lane's compatibility answer). Pure. */
export function genieXUnitOptions(offers: readonly ComputeOffer[], runtime: GenieXRuntimeState): ChooserOption[] {
  const byUnit = new Map(offers.map((o) => [o.unit, o]));
  return GENIEX_UNIT_ORDER.map((unit) => {
    const offer = byUnit.get(unit);
    const disabledReason = !runtime.usable ? runtime.reason
      : !offer ? `Unknown compute mode ${unit}.`
      : offer.offered ? null : offer.reason ?? "Not offered.";
    return { key: `geniex:${unit}`, label: `GenieX llama.cpp · ${GENIEX_UNIT_LABELS[unit]} · experimental`, disabledReason };
  });
}

/** The download-time list: llama.cpp first, then the four GenieX units. Pure. */
export function downloadLaneOptions(offers: readonly ComputeOffer[], runtime: GenieXRuntimeState): ChooserOption[] {
  return [
    { key: "llama_cpp", label: "llama.cpp (llama.rn) · CPU", disabledReason: null },
    ...genieXUnitOptions(offers, runtime),
  ];
}

/** The lane a chosen key stands for. Pure; null for a key it did not make. */
export function laneForKey(key: string): DownloadLane | null {
  if (key === "llama_cpp") return { runtime: "llama_cpp" };
  const m = /^geniex:(cpu|gpu|npu|hybrid)$/.exec(key);
  return m ? { runtime: "geniex_llama_cpp", unit: m[1] as GenieXComputeUnit } : null;
}

export function ComputeChooser({
  visible, title, lines, options, confirmLabel, onConfirm, onCancel, testID,
}: {
  visible: boolean;
  title: string;
  lines: readonly string[];
  options: readonly ChooserOption[];
  confirmLabel: string;
  onConfirm: (key: string) => void;
  onCancel: () => void;
  testID?: string;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  // Every way out clears the pick, so every opening starts with nothing chosen.
  const cancel = () => { setPicked(null); onCancel(); };
  const chosen = options.find((o) => o.key === picked && !o.disabledReason) ?? null;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={cancel}>
      <View style={styles.backdrop}>
        <View style={styles.sheet} testID={testID}>
          <Text style={styles.title}>{title}</Text>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            {lines.map((line, i) => <Text key={i} style={styles.body}>{line}</Text>)}
            <View accessibilityRole="radiogroup" style={styles.options}>
              {options.map((o) => {
                const off = !!o.disabledReason;
                const selected = picked === o.key;
                return (
                  <TouchableOpacity
                    key={o.key}
                    accessibilityRole="radio"
                    accessibilityLabel={o.label}
                    accessibilityState={{ checked: selected, disabled: off }}
                    disabled={off}
                    onPress={() => setPicked(o.key)}
                    style={[styles.option, selected && styles.selected, off && styles.disabled]}
                    testID={`chooser-option-${o.key}`}
                  >
                    <Text style={styles.optionText}>{o.label}</Text>
                    {off && <Text style={styles.hint}>Not offered: {o.disabledReason}</Text>}
                  </TouchableOpacity>
                );
              })}
            </View>
          </ScrollView>
          <View style={styles.buttons}>
            <TouchableOpacity accessibilityRole="button" accessibilityLabel="Cancel" onPress={cancel}
              style={[styles.button, styles.cancel]} testID="chooser-cancel">
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity accessibilityRole="button" accessibilityLabel={confirmLabel}
              accessibilityState={{ disabled: !chosen }} disabled={!chosen}
              onPress={() => { if (chosen) { setPicked(null); onConfirm(chosen.key); } }}
              style={[styles.button, styles.confirm, !chosen && styles.disabled]} testID="chooser-confirm">
              <Text style={styles.confirmText}>{confirmLabel}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: "center", padding: spacing.lg },
  sheet: { backgroundColor: colors.surface, borderRadius: radii.lg, padding: spacing.lg, maxHeight: "90%" },
  title: { ...typography.heading, color: colors.textPrimary, marginBottom: spacing.sm },
  scroll: { flexGrow: 0 },
  scrollContent: { gap: spacing.sm },
  body: { ...typography.bodySmall, color: colors.textSecondary },
  options: { gap: spacing.sm, marginTop: spacing.sm },
  option: { minHeight: 48, justifyContent: "center", padding: spacing.md, borderWidth: 1,
    borderColor: colors.border, borderRadius: radii.md },
  selected: { backgroundColor: colors.accentMuted, borderColor: colors.accent },
  optionText: { ...typography.bodySmall, color: colors.textPrimary, flexShrink: 1 },
  hint: { ...typography.caption, color: colors.textSecondary },
  disabled: { opacity: 0.5 },
  buttons: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.sm, marginTop: spacing.md },
  button: { minHeight: 44, justifyContent: "center", paddingHorizontal: spacing.md, borderRadius: radii.md },
  cancel: { borderWidth: 1, borderColor: colors.border },
  cancelText: { ...typography.bodySmall, color: colors.textPrimary },
  confirm: { backgroundColor: colors.accent },
  confirmText: { ...typography.bodySmall, color: colors.surface, fontWeight: "600" },
});
