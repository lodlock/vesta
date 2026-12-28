// On a model's card: how long a chat it can hold at once, and the memory each size takes.

import { useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { contextBytes, contextIsFixed, contextSteps, contextWarnings, LEAST_CONTEXT, parseContext } from "../lib/context/size";
import { contextShape, loadContextChoice, saveContextChoice } from "../lib/context/store";
import { freeMemory } from "../lib/context/device";
import { FormField } from "./KeyboardAwareForm";
import { getContextSize, loadedSession } from "../lib/llm/llm-engine";
import { missingEngine } from "../lib/models/engine-in-build";
import type { GgufShape } from "../lib/models/gguf-header";
import type { InstalledModel } from "../lib/models/types";
import { useModelStore } from "../lib/store/model-store";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

const count = (tokens: number) => tokens.toLocaleString("en-US");

export function ContextCard({ model }: { model: InstalledModel }) {
  if (model.role === "embedding" || model.state !== "ready" || missingEngine(model)) return null;
  if (contextIsFixed(model.backend)) {
    return (
      <View style={styles.card}>
        <Text style={styles.title}>{t("context.title")}</Text>
        <Text style={styles.hint}>{t("context.fixed", { tokens: count(model.contextSize) })}</Text>
      </View>
    );
  }
  return model.artifact === "gguf" ? <Chooser key={model.id} model={model} /> : null;
}

function Chooser({ model }: { model: InstalledModel }) {
  const activating = useModelStore((s) => s.activating);
  const unloading = useModelStore((s) => s.unloading);
  const reloadActive = useModelStore((s) => s.reloadActive);
  const [known, setKnown] = useState<{ shape: GgufShape | null; choice: number | null } | null>(null);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [free, setFree] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  useEffect(() => {
    let alive = true;
    Promise.all([contextShape(model.filePath), loadContextChoice(model.id)])
      .then(([shape, choice]) => { if (alive) setKnown({ shape, choice }); })
      .catch((err) => { if (alive) fail(err); });
    return () => { alive = false; };
    // Read again after a load: the button at the end of an answer changes the choice too.
  }, [model.id, model.filePath, activating]);
  if (!known) return error ? <Text style={styles.error}>{error}</Text> : null;

  const loaded = loadedSession()?.modelId === model.id ? getContextSize() : null;
  const busy = !!activating || !!unloading;
  const choose = (choice: number | null) => {
    setError(null);
    saveContextChoice(model.id, choice).then(() => {
      setKnown({ ...known, choice });
      // The size is fixed when a model is loaded.
      return loaded !== null && model.isActive && choice !== loaded ? reloadActive(model.id) : undefined;
    }).catch(fail);
  };
  const memory = (tokens: number) => {
    const bytes = contextBytes(known.shape, tokens);
    return bytes === null ? t("context.memory.unknown") : t("context.memory", { mb: count(Math.round(bytes / 1e6)) });
  };
  const row = (choice: number | null, label: string, note: string) => (
    <TouchableOpacity key={choice ?? "automatic"} accessibilityRole="radio" accessibilityLabel={label}
      accessibilityHint={note} accessibilityState={{ checked: known.choice === choice, disabled: busy }} disabled={busy}
      onPress={() => choose(choice)} testID={`context-${model.id}-${choice ?? "automatic"}`}
      style={[styles.choice, known.choice === choice && styles.selected, busy && styles.disabled]}>
      <Text style={styles.text}>{label}</Text>
      <Text style={styles.hint}>{note}</Text>
    </TouchableOpacity>
  );
  const steps = contextSteps(known.shape);
  const own = parseContext(typed.replace(/[.,\s]/g, ""));
  const warnings = own === null ? [] : contextWarnings(known.shape, own, free);
  const now = known.choice === null ? t("compute.automatic") : t("context.tokens", { tokens: count(known.choice) });
  return (
    <View style={styles.card}>
      <TouchableOpacity onPress={() => { setOpen(!open); freeMemory().then(setFree, () => setFree(null)); }} accessibilityRole="button" accessibilityState={{ expanded: open }}
        style={styles.header} testID={`context-open-${model.id}`}>
        <Text style={styles.title}>{t("context.title")}</Text>
        <Text style={styles.hint}>
          {loaded === null ? now : t("context.loaded", { choice: now, tokens: count(loaded) })}
        </Text>
      </TouchableOpacity>
      {open && (
        <>
          <Text style={styles.hint}>{t(loaded !== null && model.isActive ? "context.hint.reload" : "context.hint")}</Text>
          <View accessibilityRole="radiogroup" style={styles.choices}>
            {row(null, t("compute.automatic"), t(model.backend === "geniex_llama_cpp" ? "context.automatic.npu" : "context.automatic"))}
            {[...steps, ...(known.choice !== null && !steps.includes(known.choice) ? [known.choice] : [])].map((s) => row(s, t("context.tokens", { tokens: count(s) }), memory(s)))}
          </View>
          <FormField label={t("context.own")} value={typed} onChangeText={setTyped} keyboardType="number-pad" editable={!busy}
            helper={own === null ? t("context.ownHelp") : memory(own)} testID={`context-own-${model.id}`} />
          {warnings.map((w) => (
            <Text key={w} style={styles.warning} testID={`context-warn-${w}`}>
              {t(`context.warn.${w}`, { tokens: count(known.shape?.contextLength ?? LEAST_CONTEXT) })}
            </Text>
          ))}
          {own !== null && (
            <TouchableOpacity onPress={() => { choose(own); setTyped(""); }} disabled={busy} accessibilityRole="button"
              style={[styles.choice, busy && styles.disabled]} testID={`context-own-use-${model.id}`}>
              <Text style={styles.text}>{t(warnings.length > 0 ? "context.ownAnyway" : "context.ownUse", { tokens: count(own) })}</Text>
            </TouchableOpacity>
          )}
        </>
      )}
      {error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm, marginTop: spacing.md },
  header: { minHeight: 48, justifyContent: "center" },
  title: { ...typography.body, fontWeight: "700", color: colors.textPrimary },
  text: { ...typography.body, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  error: { ...typography.caption, color: colors.error },
  warning: { ...typography.caption, color: colors.warning },
  choices: { gap: spacing.sm },
  choice: { minHeight: 48, justifyContent: "center", padding: spacing.md, borderRadius: radii.sm, borderWidth: 1, borderColor: colors.border },
  selected: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  disabled: { opacity: 0.5 },
});
