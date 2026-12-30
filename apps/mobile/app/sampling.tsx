// How chats write: a preset at the top, single values under Advanced. Without a conversation it
// edits the defaults for all chats, with one the values of that chat.

import { useEffect, useState } from "react";
import { Alert, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import {
  applied, CHAT_CONTROLS, isUnusual, matchesPreset, MAX_PRESET_NAME, parseControl, PRESETS, RANGES,
  takesControl, withPreset, type ChatControl, type ChatSampling, type SamplingLevels,
} from "../lib/llm/chat-sampling";
import { bigMoeBackend } from "../lib/llm/backends/bigmoe-instance";
import { loadedBackendId } from "../lib/llm/llm-engine";
import { needsMuchThinking } from "../lib/llm/answer-check";
import { DEFAULT_THINKING_LIMIT, endsThinking, parseThinkingLimit, ROOMY_THINKING, THINKING_LIMITS, type ThinkingChoice } from "../lib/llm/thinking-budget";
import type { RunBackendId } from "../lib/llm/run-record";
import { useChatStore } from "../lib/store/chat-store";
import { loadSampling, useSamplingStore } from "../lib/store/sampling-store";
import { useWritingModeStore, writingModeFor } from "../lib/store/writing-mode-store";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";
import { saveOrRevert } from "../lib/ui/save-or-revert";

const NOTHING: ChatSampling = {};
const ENGINE_NAME = {
  llama_cpp: "sampling.engine.llamaCpp",
  geniex_llama_cpp: "sampling.engine.geniexLlamaCpp",
  qualcomm_npu: "sampling.engine.npu",
  bigmoe: "sampling.engine.bigmoe",
} as const;

function Choice({ label, selected, onPress, testID }: { label: string; selected?: boolean; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity
      style={[styles.chip, selected && styles.chipOn]}
      onPress={onPress}
      accessibilityRole={selected === undefined ? "button" : "radio"}
      accessibilityState={selected === undefined ? undefined : { checked: selected }}
      testID={testID}
    >
      <Text style={styles.chipText}>{label}</Text>
    </TouchableOpacity>
  );
}

function Value({ control, own, levels, lane, onSet }: {
  control: ChatControl;
  own: number | undefined;
  levels: SamplingLevels;
  lane: RunBackendId | null;
  onSet: (value: number | undefined) => void;
}) {
  const [text, setText] = useState(own === undefined ? "" : String(own));
  // A preset or a reset changes the value from outside; what is being typed stays as typed.
  const [seen, setSeen] = useState(own);
  if (seen !== own) {
    setSeen(own);
    if (parseControl(control, text) !== (own ?? null)) setText(own === undefined ? "" : String(own));
  }
  const name = t(`sampling.name.${control}`);
  const typed = parseControl(control, text);
  const bad = text.trim() !== "" && typed === null;
  const now = applied(control, levels, lane);

  if (lane !== null && !takesControl(lane, control)) {
    return (
      <View style={styles.value} testID={`sampling-unavailable-${control}`}>
        <Text style={styles.text}>{name}</Text>
        <Text style={styles.hint}>{t("sampling.notAvailable")}</Text>
        {own !== undefined && <Text style={styles.hint}>{t("sampling.savedNotUsed", { value: own })}</Text>}
      </View>
    );
  }
  return (
    <View style={styles.value}>
      <FormField
        label={name}
        value={text}
        onChangeText={(next) => {
          setText(next);
          const value = parseControl(control, next);
          if (value !== null) onSet(value);
          else if (next.trim() === "") onSet(undefined);
        }}
        placeholder={now.value === null ? "" : String(now.value)}
        keyboardType={RANGES[control].whole ? "number-pad" : "decimal-pad"}
        helper={t(`sampling.help.${control}`)}
        error={bad ? t("sampling.range", { min: RANGES[control].min, max: RANGES[control].max }) : null}
        testID={`sampling-${control}`}
      />
      <Text style={styles.hint} testID={`sampling-now-${control}`}>
        {now.value === null
          ? t("sampling.now.engine")
          : t("sampling.now", { value: now.value, source: t(`sampling.source.${now.source}`) })}
      </Text>
      {typed !== null && isUnusual(control, typed) && (
        <Text style={styles.warning} testID={`sampling-warning-${control}`}>
          {t("sampling.unusual", { min: RANGES[control].usual[0], max: RANGES[control].usual[1] })}
        </Text>
      )}
      {own !== undefined && (
        <TouchableOpacity onPress={() => onSet(undefined)} style={styles.reset} accessibilityRole="button" testID={`sampling-reset-${control}`}>
          <Text style={styles.link}>{t("sampling.resetOne")}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

export default function SamplingScreen() {
  const { conversationId } = useLocalSearchParams<{ conversationId?: string }>();
  const chatId = conversationId ?? null;
  const user = useSamplingStore((s) => s.user) ?? NOTHING;
  const chat = useSamplingStore((s) => (chatId === null ? undefined : s.byConversation[chatId])) ?? NOTHING;
  const presets = useSamplingStore((s) => s.presets) ?? [];
  const writing = useWritingModeStore((s) => (chatId === null ? null : s.byConversation[chatId])) ?? null;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [ownLimit, setOwnLimit] = useState("");

  useEffect(() => {
    Promise.all([loadSampling(chatId), chatId === null ? null : writingModeFor(chatId)])
      .then(() => setReady(true), () => setError(t("sampling.notOpened")));
  }, [chatId]);
  // Nothing is offered before it was read: a change would replace what is stored.
  if (!ready) {
    return <View style={[styles.screen, styles.content]}>{error && <Text style={styles.warning} testID="sampling-error">{error}</Text>}</View>;
  }

  const lane = loadedBackendId();
  const values = chatId === null ? user : chat;
  const levels: SamplingLevels = { user, chat, writingTemperature: writing?.temperature, architecture: bigMoeBackend.loadedArchitecture() };
  const change = (next: ChatSampling) => {
    const store = useSamplingStore.getState();
    const previous = (chatId === null ? store.user : store.byConversation[chatId]) ?? {};
    void saveOrRevert({
      previous,
      next,
      apply: (v) =>
        useSamplingStore.setState(
          chatId === null
            ? { user: v }
            : (s) => ({ byConversation: { ...s.byConversation, [chatId]: v } }),
        ),
      persist: (v) => (chatId === null ? store.setUser(v) : store.setChat(chatId, v)),
      onSuccess: () => setError(null),
      onError: () => setError(t("sampling.notSaved")),
    });
  };
  const savePresets = (next: typeof presets, onSuccess?: () => void) => {
    const previous = useSamplingStore.getState().presets ?? [];
    void saveOrRevert({
      previous,
      next,
      apply: (v) => useSamplingStore.setState({ presets: v }),
      persist: (v) => useSamplingStore.getState().setPresets(v),
      onSuccess: () => { setError(null); onSuccess?.(); },
      onError: () => setError(t("sampling.notSaved")),
    });
  };
  const setOne = (control: ChatControl, value: number | undefined) => {
    const next = { ...values };
    if (value === undefined) delete next[control];
    else next[control] = value;
    change(next);
  };
  const setThinking = (thinking: ThinkingChoice | undefined) => change({ ...values, thinking });
  const tokens = (n: number) => n.toLocaleString("en-US");
  const limitNow = values.thinking ?? (chatId === null ? undefined : user.thinking);
  const small = typeof limitNow === "number" && limitNow < ROOMY_THINKING;
  const { conversationId: openChat, messages } = useChatStore.getState();
  const lastTask = chatId !== null && chatId === openChat ? messages.filter((m) => m.role === "user").pop()?.content : undefined;
  // A value from an older or newer version of the app is shown as well.
  const limits = [...new Set<number>([...THINKING_LIMITS, ...(typeof values.thinking === "number" ? [values.thinking] : [])])].sort((a, b) => a - b);
  const savePreset = () => {
    const name = presetName.trim();
    savePresets([...presets.filter((p) => p.name !== name), { name, values }], () => setPresetName(""));
  };
  const removePreset = (name: string) =>
    Alert.alert(t("sampling.preset.deleteTitle", { name }), undefined, [
      { text: t("sampling.cancel"), style: "cancel" },
      {
        text: t("sampling.preset.delete"), style: "destructive",
        onPress: () => savePresets(presets.filter((p) => p.name !== name)),
      },
    ]);
  const isSet = Object.values(values).some((v) => v !== undefined);
  const styled = Object.entries(values).some(([k, v]) => k !== "thinking" && v !== undefined);
  const canSave = isSet && presetName.trim() !== "";

  return (
    <KeyboardAwareScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.text}>{t(chatId === null ? "sampling.introAll" : "sampling.introChat")}</Text>
      {error && <Text style={styles.warning} testID="sampling-error">{error}</Text>}

      <Text style={styles.heading}>{t("sampling.presets")}</Text>
      <View style={styles.row}>
        <Choice
          label={t(chatId === null ? "sampling.preset.none" : "sampling.preset.followAll")}
          selected={!styled}
          onPress={() => change(values.thinking === undefined ? {} : { thinking: values.thinking })}
          testID="sampling-preset-none"
        />
        {(["precise", "balanced", "creative"] as const).map((id) => (
          <Choice key={id} label={t(`sampling.preset.${id}`)} selected={styled && matchesPreset(values, PRESETS[id])}
            onPress={() => change(withPreset(values, PRESETS[id]))} testID={`sampling-preset-${id}`} />
        ))}
        {presets.map((p) => (
          <Choice key={p.name} label={p.name} selected={styled && matchesPreset(values, p.values)}
            onPress={() => change(withPreset(values, p.values))} testID={`sampling-own-${p.name}`} />
        ))}
      </View>
      {writing && values.temperature === undefined && <Text style={styles.hint}>{t("sampling.writingNote")}</Text>}
      <Text style={styles.hint}>{t("sampling.actionsNote")}</Text>

      <Text style={styles.heading}>{t("thinking.title")}</Text>
      <Text style={styles.hint}>{t("thinking.hint")}</Text>
      <View style={styles.row}>
        <Choice label={t(chatId === null ? "thinking.automatic" : "thinking.followAll")} selected={values.thinking === undefined}
          onPress={() => setThinking(undefined)} testID="thinking-automatic" />
        <Choice label={t("thinking.off")} selected={values.thinking === "off"} onPress={() => setThinking("off")} testID="thinking-off" />
        {limits.map((n) => (
          <Choice key={n} label={t("thinking.limit", { tokens: tokens(n) })} selected={values.thinking === n}
            onPress={() => setThinking(n)} testID={`thinking-${n}`} />
        ))}
        <Choice label={t("thinking.on")} selected={values.thinking === "on"} onPress={() => setThinking("on")} testID="thinking-on" />
      </View>
      {values.thinking === undefined && (chatId === null || user.thinking === undefined) && (
        <Text style={styles.hint}>{t("thinking.note.automatic", { tokens: tokens(DEFAULT_THINKING_LIMIT) })}</Text>
      )}
      <FormField label={t("thinking.own")} value={ownLimit} onChangeText={setOwnLimit} keyboardType="number-pad" testID="thinking-own" />
      {parseThinkingLimit(ownLimit) !== null && (
        <View style={styles.row}>
          <Choice label={t("thinking.ownUse")} onPress={() => { setThinking(parseThinkingLimit(ownLimit)!); setOwnLimit(""); }} testID="thinking-own-use" />
        </View>
      )}
      {limitNow === "on" && <Text style={styles.warning} testID="thinking-none">{t("thinking.note.none")}</Text>}
      {small && (
        <Text style={styles.warning} testID="thinking-small">
          {lastTask && needsMuchThinking(lastTask) ? t("thinking.note.task", { better: tokens(ROOMY_THINKING) })
            : t("thinking.note.small", { tokens: tokens(limitNow), better: tokens(ROOMY_THINKING) })}
        </Text>
      )}
      {lane !== null && !endsThinking(lane) && (
        <Text style={styles.hint} testID="thinking-cannot-end">{t("thinking.note.cannotEnd")}</Text>
      )}

      <TouchableOpacity onPress={() => setAdvanced(!advanced)} style={styles.reset} accessibilityRole="button"
        accessibilityState={{ expanded: advanced }} testID="sampling-advanced">
        <Text style={styles.link}>{t(advanced ? "sampling.advancedHide" : "sampling.advanced")}</Text>
      </TouchableOpacity>
      {advanced && (
        <>
          <Text style={styles.hint}>
            {lane === null ? t("sampling.noEngine") : t("sampling.engine", { engine: t(ENGINE_NAME[lane]) })}
          </Text>
          {CHAT_CONTROLS.map((control) => (
            <Value key={control} control={control} own={values[control]} levels={levels} lane={lane}
              onSet={(value) => setOne(control, value)} />
          ))}
          <Text style={styles.heading}>{t("sampling.own")}</Text>
          <FormField label={t("sampling.preset.name")} value={presetName} onChangeText={setPresetName} maxLength={MAX_PRESET_NAME}
            helper={t(isSet ? "sampling.preset.saveHint" : "sampling.preset.saveEmpty")} testID="sampling-preset-name" />
          {canSave && <Choice label={t("sampling.preset.save")} onPress={savePreset} testID="sampling-preset-save" />}
          {presets.map((p) => (
            <View key={p.name} style={styles.ownRow}>
              <Text style={[styles.text, styles.grow]}>{p.name}</Text>
              <TouchableOpacity onPress={() => removePreset(p.name)} style={styles.reset} accessibilityRole="button" testID={`sampling-delete-${p.name}`}>
                <Text style={styles.link}>{t("sampling.preset.delete")}</Text>
              </TouchableOpacity>
            </View>
          ))}
        </>
      )}
      {isSet && (
        <Choice label={t(chatId === null ? "sampling.resetAll" : "sampling.resetChat")} onPress={() => change({})} testID="sampling-reset-all" />
      )}
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.md },
  text: { ...typography.body, color: colors.textPrimary },
  heading: { ...typography.body, fontWeight: "700", color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  warning: { ...typography.caption, color: colors.warning },
  link: { ...typography.button, color: colors.accent },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  ownRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  grow: { flex: 1 },
  value: { gap: spacing.xs },
  reset: { minHeight: 48, justifyContent: "center", alignSelf: "flex-start" },
  chip: {
    minHeight: 48, justifyContent: "center", alignItems: "center", paddingHorizontal: spacing.lg,
    borderRadius: radii.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.accentMuted,
  },
  chipOn: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  chipText: { ...typography.body, color: colors.textPrimary },
});
