// What the model is told before a chat: every part with its size, to change, switch off, add to and
// restore. Without a conversation it edits the version for all chats, with one that chat's own.

import { useEffect, useState } from "react";
import { Alert, StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { MAX_PRESET_NAME } from "../lib/llm/chat-sampling";
import { getKnowledgeForPrompt } from "../lib/orchestrator/knowledge-manager";
import { getMemoriesForPrompt } from "../lib/orchestrator/memory-manager";
import { actionGroupsFor, type ActionGroup } from "../lib/orchestrator/prompt-actions";
import {
  aboutTokens, addSection, defaultText, isActionPart, isDataPart, isEdited, isOwn, joinSections, keepText,
  NO_EDIT, PROMPT_KINDS, restore, sameEdit, setText, shownSections, switchSection,
  type PromptEdit, type PromptKind, type PromptPreset, type ShownSection,
} from "../lib/orchestrator/prompt-edits";
import { useChatStore } from "../lib/store/chat-store";
import { loadPrompts, usePromptStore } from "../lib/store/prompt-store";
import { writingModeFor } from "../lib/store/writing-mode-store";
import { t, type StringId } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";
import { saveOrRevert } from "../lib/ui/save-or-revert";

interface ChatFacts {
  /** The kind of this chat; null when the version for all chats is edited. */
  kind: PromptKind | null;
  actions: ActionGroup[];
  memories: string | null;
  knowledge: string | null;
}

async function readFacts(chatId: string | null): Promise<ChatFacts> {
  const { conversationId, messages, language } = useChatStore.getState();
  const said = chatId === conversationId ? messages.filter((m) => m.role === "user").map((m) => m.content) : [];
  const [, writing, memories, knowledge] = await Promise.all([
    loadPrompts(chatId),
    chatId === null ? null : writingModeFor(chatId),
    // The first message picks a chat's memories, so before it nothing may be picked for this chat.
    getMemoriesForPrompt(chatId !== null && said.length > 0 ? { conversationId: chatId, firstMessage: said[0] } : undefined),
    getKnowledgeForPrompt(),
  ]);
  return {
    kind: chatId === null ? null : writing ? writing.kind ?? "mixed" : "assistant",
    actions: actionGroupsFor(said, language), memories, knowledge,
  };
}

const tokens = (text: string) => t("prompts.tokens", { tokens: aboutTokens(text).toLocaleString("en-US") });
const partName = (id: string, index: number) =>
  isOwn(id) ? t("prompts.ownPart", { number: index }) : t(`prompt.part.${id}` as StringId);

function Choice({ label, selected, onPress, testID }: { label: string; selected?: boolean; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity style={[styles.chip, selected && styles.chipOn]} onPress={onPress} testID={testID}
      accessibilityRole={selected === undefined ? "button" : "radio"}
      accessibilityState={selected === undefined ? undefined : { checked: selected }}>
      <Text style={styles.chipText}>{label}</Text>
    </TouchableOpacity>
  );
}

function Link({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.linkBox} accessibilityRole="button" testID={testID}>
      <Text style={styles.link}>{label}</Text>
    </TouchableOpacity>
  );
}

function Part({ part, name, startText, onSave, onSwitch, onRestore, onKeep, beforeChange }: {
  part: ShownSection;
  name: string;
  /** What editing starts from. */
  startText: string;
  onSave: (text: string) => void;
  onSwitch: (on: boolean) => void;
  onRestore: () => void;
  onKeep: () => void;
  /** Runs the change, for the action part after a warning. */
  beforeChange: (change: () => void) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const { id } = part;
  const data = isDataPart(id);
  return (
    <View style={[styles.part, part.off && styles.partOff]} testID={`prompt-part-${id}`}>
      <View style={styles.partHead}>
        <View style={styles.grow}>
          <Text style={styles.heading}>{name}</Text>
          <Text style={styles.hint}>
            {[tokens(part.text), part.off ? t("prompts.off") : part.state === "edited" ? t("prompts.edited") : null].filter(Boolean).join(" · ")}
          </Text>
        </View>
        <Switch value={!part.off} accessibilityLabel={t("prompts.send", { name })} testID={`prompt-switch-${id}`}
          onValueChange={(on) => (on ? onSwitch(true) : beforeChange(() => onSwitch(false)))} />
      </View>
      {!part.used && <Text style={styles.hint}>{t(id === "noActions" ? "prompts.unused.noActions" : "prompts.unused.actions")}</Text>}
      {data && <Text style={styles.hint}>{t("prompts.data")}</Text>}
      {part.newDefault !== null && draft === null && (
        <View style={styles.notice} testID={`prompt-new-default-${id}`}>
          <Text style={styles.text}>{t("prompts.newDefault")}</Text>
          <Text style={styles.hint} selectable>{part.newDefault}</Text>
          <View style={styles.row}>
            <Choice label={t("prompts.useNew")} onPress={onRestore} testID={`prompt-use-new-${id}`} />
            <Choice label={t("prompts.keepMine")} onPress={onKeep} testID={`prompt-keep-${id}`} />
          </View>
        </View>
      )}
      {draft === null ? (
        <>
          <Text style={styles.body} selectable numberOfLines={open ? undefined : 8} testID={`prompt-text-${id}`}>{part.text}</Text>
          <View style={styles.row}>
            {part.text.length > 300 && (
              <Link label={t(open ? "prompts.less" : "prompts.more")} onPress={() => setOpen(!open)} testID={`prompt-more-${id}`} />
            )}
            {!data && <Link label={t("prompts.edit")} onPress={() => beforeChange(() => setDraft(startText))} testID={`prompt-edit-${id}`} />}
            {part.state !== "default" && (
              <Link label={t(part.state === "own" ? "prompts.remove" : "prompts.restore")} onPress={onRestore} testID={`prompt-restore-${id}`} />
            )}
          </View>
        </>
      ) : (
        <>
          <FormField label={name} value={draft} onChangeText={setDraft} multiline textAlignVertical="top" style={styles.input}
            helper={isActionPart(id) ? t("prompts.actionsHelp") : tokens(draft)} testID={`prompt-input-${id}`} />
          <View style={styles.row}>
            {draft.trim() !== "" && (
              <Choice label={t("prompts.save")} onPress={() => { onSave(draft); setDraft(null); }} testID={`prompt-save-${id}`} />
            )}
            <Choice label={t("sampling.cancel")} onPress={() => setDraft(null)} testID={`prompt-cancel-${id}`} />
          </View>
        </>
      )}
    </View>
  );
}

export default function PromptScreen() {
  const { conversationId, sent: showSent } = useLocalSearchParams<{ conversationId?: string; sent?: string }>();
  const chatId = conversationId ?? null;
  const language = useChatStore((s) => s.language);
  const all = usePromptStore((s) => s.all);
  const chat = usePromptStore((s) => (chatId === null ? undefined : s.byConversation[chatId]));
  const presets = usePromptStore((s) => s.presets) ?? [];
  const [facts, setFacts] = useState<ChatFacts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<PromptKind>("assistant");
  const [warned, setWarned] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [presetName, setPresetName] = useState("");
  const [sentOpen, setSentOpen] = useState(showSent === "1");

  useEffect(() => {
    readFacts(chatId).then(setFacts, () => setError(t("prompts.notOpened")));
  }, [chatId]);
  // Nothing is offered before it was read: a change would replace what is stored.
  if (!facts || !all || (chatId !== null && !chat)) {
    return <View style={[styles.screen, styles.content]}>{error && <Text style={styles.warning} testID="prompt-error">{error}</Text>}</View>;
  }

  const kind = facts.kind ?? picked;
  const mine = chatId === null ? all[kind] : chat![kind];
  const edit = mine ?? (chatId === null ? undefined : all[kind]) ?? NO_EDIT;
  const parts = shownSections(kind, language, edit, facts);
  const sent = parts.filter((p) => p.used && !p.off);
  /** Undefined: follow what stands above, all chats or the default. */
  const put = (next: PromptEdit | undefined) => {
    const store = usePromptStore.getState();
    const previous = (chatId === null ? store.all : store.byConversation[chatId]) ?? {};
    const { [kind]: _before, ...others } = previous;
    // For all chats, "nothing changed" is the default. In one chat it is a choice against the version for all.
    const keep = next && (isEdited(next) || (chatId !== null && isEdited(store.all?.[kind])));
    const edits = keep ? { ...others, [kind]: next } : others;
    void saveOrRevert({
      previous,
      next: edits,
      apply: (v) =>
        usePromptStore.setState(
          chatId === null
            ? { all: v }
            : (s) => ({ byConversation: { ...s.byConversation, [chatId]: v } }),
        ),
      persist: (v) => (chatId === null ? store.setAll(v) : store.setChat(chatId, v)),
      onSuccess: () => setError(null),
      onError: () => setError(t("prompts.notSaved")),
    });
  };
  const guarded = (id: string, change: () => void) => {
    if (!isActionPart(id) || warned) return change();
    Alert.alert(t("prompts.warn.title"), t("prompts.warn.text"), [
      { text: t("sampling.cancel"), style: "cancel" },
      { text: t("prompts.warn.go"), onPress: () => { setWarned(true); change(); } },
    ]);
  };
  const ofKind = presets.filter((p) => p.kind === kind);
  const setPresets = (next: PromptPreset[]) => {
    const previous = usePromptStore.getState().presets ?? [];
    void saveOrRevert({
      previous,
      next,
      apply: (v) => usePromptStore.setState({ presets: v }),
      persist: (v) => usePromptStore.getState().setPresets(v),
      onSuccess: () => setError(null),
      onError: () => setError(t("prompts.notSaved")),
    });
  };
  const others = (name: string) => presets.filter((p) => p.kind !== kind || p.name !== name);
  const name = presetName.trim();
  const canSave = isEdited(edit) && name !== "";
  const removePreset = (gone: string) =>
    Alert.alert(t("prompts.preset.deleteTitle", { name: gone }), undefined, [
      { text: t("sampling.cancel"), style: "cancel" },
      { text: t("sampling.preset.delete"), style: "destructive", onPress: () => setPresets(others(gone)) },
    ]);
  const actionsChanged = parts.some((p) => isActionPart(p.id) && (p.off || p.state === "edited"));

  return (
    <KeyboardAwareScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.text}>{t(chatId === null ? "prompts.introAll" : "prompts.introChat")}</Text>
      {error && <Text style={styles.warning} testID="prompt-error">{error}</Text>}

      <Text style={styles.heading}>{t("prompts.kind")}</Text>
      {chatId !== null ? <Text style={styles.text} testID="prompt-kind">{t(`prompts.kind.${kind}`)}</Text> : (
        <View style={styles.row}>
          {PROMPT_KINDS.map((k) => (
            <Choice key={k} label={t(`prompts.kind.${k}`)} selected={k === kind} onPress={() => { setPicked(k); setAdding(null); }}
              testID={`prompt-kind-${k}`} />
          ))}
        </View>
      )}

      <Text style={styles.heading}>{t("prompts.version")}</Text>
      <View style={styles.row}>
        {chatId !== null && (
          <Choice label={t("sampling.preset.followAll")} selected={mine === undefined} onPress={() => put(undefined)} testID="prompt-follow-all" />
        )}
        {(chatId === null || isEdited(all[kind])) && (
          <Choice label={t("sampling.preset.none")} selected={(chatId === null || mine !== undefined) && !isEdited(edit)}
            onPress={() => put(NO_EDIT)} testID="prompt-default" />
        )}
        {ofKind.map((p) => (
          <Choice key={p.name} label={p.name} selected={(chatId === null || mine !== undefined) && sameEdit(p.edit, edit)}
            onPress={() => put(p.edit)} testID={`prompt-preset-${p.name}`} />
        ))}
      </View>

      <Text style={styles.text} testID="prompt-total">
        {sent.length === 0 ? t("prompts.nothing") : t("prompts.total", { tokens: aboutTokens(joinSections(kind, sent)).toLocaleString("en-US") })}
      </Text>
      {sent.length > 0 && (
        <Link label={t(sentOpen ? "prompts.hideSent" : "prompts.showSent")} onPress={() => setSentOpen(!sentOpen)} testID="prompt-show-sent" />
      )}
      {sentOpen && sent.length > 0 && (
        <View style={styles.part}>
          <Text style={styles.hint}>{t("prompts.sentHint")}</Text>
          <Text style={styles.body} selectable testID="prompt-sent">{joinSections(kind, sent)}</Text>
        </View>
      )}
      {actionsChanged && <Text style={styles.warning} testID="prompt-actions-changed">{t("prompts.actionsChanged")}</Text>}

      {parts.map((part) => (
        <Part
          key={`${chatId ?? kind}:${part.id}`}
          part={part}
          name={partName(part.id, 1 + edit.own.findIndex((s) => s.id === part.id))}
          startText={part.state === "default" ? defaultText(kind, language, part.id) ?? part.text : part.text}
          onSave={(text) => put(setText(edit, kind, language, part.id, text))}
          onSwitch={(on) => put(switchSection(edit, part.id, on))}
          onRestore={() => put(restore(edit, language, part.id))}
          onKeep={() => put(keepText(edit, kind, language, part.id))}
          beforeChange={(change) => guarded(part.id, change)}
        />
      ))}

      {adding === null ? <Choice label={t("prompts.add")} onPress={() => setAdding("")} testID="prompt-add" /> : (
        <View style={styles.part}>
          <FormField label={t("prompts.addLabel")} value={adding} onChangeText={setAdding} multiline textAlignVertical="top"
            style={styles.input} helper={tokens(adding)} testID="prompt-add-input" />
          <View style={styles.row}>
            {adding.trim() !== "" && (
              <Choice label={t("prompts.save")} onPress={() => { put(addSection(edit, adding)); setAdding(null); }} testID="prompt-add-save" />
            )}
            <Choice label={t("sampling.cancel")} onPress={() => setAdding(null)} testID="prompt-add-cancel" />
          </View>
        </View>
      )}
      {isEdited(edit) && <Choice label={t("prompts.restoreAll")} onPress={() => put(NO_EDIT)} testID="prompt-restore-all" />}

      <Text style={styles.heading}>{t("prompts.presets")}</Text>
      <FormField label={t("sampling.preset.name")} value={presetName} onChangeText={setPresetName} maxLength={MAX_PRESET_NAME}
        helper={t(isEdited(edit) ? "prompts.preset.saveHint" : "prompts.preset.saveEmpty")} testID="prompt-preset-name" />
      {canSave && (
        <Choice label={t("prompts.preset.save")} testID="prompt-preset-save"
          onPress={() => { setPresets([...others(name), { name, kind, edit }]); setPresetName(""); }} />
      )}
      {ofKind.map((p) => (
        <View key={p.name} style={styles.partHead}>
          <Text style={[styles.text, styles.grow]}>{p.name}</Text>
          <Link label={t("sampling.preset.delete")} onPress={() => removePreset(p.name)} testID={`prompt-preset-delete-${p.name}`} />
        </View>
      ))}
      <Text style={styles.hint}>{t("prompts.private")}</Text>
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
  body: { ...typography.caption, color: colors.textPrimary },
  link: { ...typography.button, color: colors.accent },
  linkBox: { minHeight: 48, justifyContent: "center", marginRight: spacing.md },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  grow: { flex: 1 },
  part: { gap: spacing.sm, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.surface },
  partOff: { opacity: 0.6 },
  partHead: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  notice: { gap: spacing.sm, padding: spacing.md, borderRadius: radii.sm, borderWidth: 1, borderColor: colors.accent },
  input: { minHeight: 140, maxHeight: 420 },
  chip: {
    minHeight: 48, justifyContent: "center", alignItems: "center", paddingHorizontal: spacing.lg,
    borderRadius: radii.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.accentMuted,
  },
  chipOn: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  chipText: { ...typography.body, color: colors.textPrimary },
});
