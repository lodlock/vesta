// The Memory screen: what Vesta has concluded about the user, in the user's
// hands.
//
// Extraction is a small model guessing at the end of a turn, and the guess it
// was observed getting wrong on device is the one this screen exists for: the
// user said "badgers... I mean beavers", and "badgers" was kept as a topic
// interest while the correction seconds later was not. A wrong memory is not a
// wrong row in a table — it goes into the system prompt of every later turn, so
// it keeps being wrong out loud.
//
// Two things this screen is deliberately NOT:
//
//   • a database browser. Ids, confidences, access counts and decay scores are
//     implementation, and putting them on a card would ask the user to reason
//     about ranking in order to fix a word.
//   • a view of the extraction queue. `pending_extractions` holds turns that
//     have not been looked at yet; showing them would promise the user control
//     over something that is not a memory, and deleting one would delete a
//     scheduled pass rather than a fact. The queue stays internal — nothing in
//     this file reads or writes it.

import { useState, useEffect, useCallback, useMemo } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
} from "react-native";
import { useChatStore } from "../lib/store/chat-store";
import {
  listMemories,
  editMemory,
  forgetMemory,
  EmptyMemoryError,
  MemoryTooLongError,
  MEMORY_CONTENT_MAX,
} from "../lib/orchestrator/memory-manager";
import type { Memory, MemoryWithSource } from "../lib/storage/database";
import type { Language } from "../lib/orchestrator/types";
import { colors, spacing, radii } from "../lib/theme";

type Category = Memory["category"];

/** The five canonical categories, in the order the cards group best under. */
const CATEGORIES: Category[] = [
  "preference",
  "fact",
  "routine",
  "contact_note",
  "topic_interest",
];

// Bilingual UI strings (CLAUDE.md: user-facing text must work in IT and EN).
function strings(lang: Language) {
  const it = lang === "it";
  return {
    desc: it
      ? "Quello che Vesta ha imparato su di te dalle vostre conversazioni. Viene usato per personalizzare le risposte. Correggi quello che ha frainteso, elimina quello che non vuoi che ricordi."
      : "What Vesta has learned about you from your conversations. It is used to personalize replies. Correct anything it misunderstood, delete anything you'd rather it forgot.",
    empty: it
      ? "Vesta non ha ancora salvato nessun ricordo a lungo termine."
      : "Vesta hasn't saved any long-term memories yet.",
    emptyHint: it
      ? "I ricordi vengono estratti dalle conversazioni: appariranno qui quando ce ne saranno."
      : "Memories are drawn from your conversations — they'll appear here once there are some.",
    noneInFilter: it
      ? "Nessun ricordo in questa categoria."
      : "No memories in this category.",
    all: it ? "Tutti" : "All",
    edit: it ? "Modifica" : "Edit",
    save: it ? "Salva" : "Save",
    cancel: it ? "Annulla" : "Cancel",
    delete: it ? "Elimina" : "Delete",
    deleteTitle: it ? "Dimenticare questo ricordo?" : "Forget this memory?",
    deleteBody: (content: string) =>
      it
        ? `Vesta smetterà di usare "${content}" nelle risposte future. La conversazione da cui proviene non viene toccata.`
        : `Vesta will stop using "${content}" in future replies. The conversation it came from is left untouched.`,
    emptyTitle: it ? "Il ricordo è vuoto" : "The memory is empty",
    emptyBody: it
      ? "Scrivi qualcosa, oppure elimina il ricordo."
      : "Write something, or delete the memory instead.",
    tooLongTitle: it ? "Troppo lungo" : "Too long",
    tooLongBody: it
      ? `Un ricordo deve stare in meno di ${MEMORY_CONTENT_MAX} caratteri.`
      : `A memory has to fit in under ${MEMORY_CONTENT_MAX} characters.`,
    saveFailTitle: it ? "Salvataggio non riuscito" : "Couldn't save",
    placeholder: it ? "Cosa dovrebbe ricordare Vesta?" : "What should Vesta remember?",
    // Provenance, in three honest shapes — see sourceLine().
    fromTitled: (title: string, when: string) =>
      it ? `Da "${title}" · ${when}` : `From "${title}" · ${when}`,
    fromUntitled: (when: string) =>
      it ? `Da una conversazione · ${when}` : `From a conversation · ${when}`,
    savedOn: (when: string) => (it ? `Salvato il ${when}` : `Saved ${when}`),
  };
}

function categoryLabel(category: Category, lang: Language): string {
  const it = lang === "it";
  switch (category) {
    case "preference":
      return it ? "Preferenza" : "Preference";
    case "fact":
      return it ? "Fatto" : "Fact";
    case "routine":
      return it ? "Abitudine" : "Routine";
    case "contact_note":
      return it ? "Nota contatto" : "Contact note";
    case "topic_interest":
      return it ? "Interesse" : "Topic interest";
  }
}

/** Plural for the filter chips, which name a group rather than one card. */
function categoryFilterLabel(category: Category, lang: Language): string {
  const it = lang === "it";
  switch (category) {
    case "preference":
      return it ? "Preferenze" : "Preferences";
    case "fact":
      return it ? "Fatti" : "Facts";
    case "routine":
      return it ? "Abitudini" : "Routines";
    case "contact_note":
      return it ? "Note contatti" : "Contact notes";
    case "topic_interest":
      return it ? "Interessi" : "Topic interests";
  }
}

function formatDate(ms: number, lang: Language): string {
  try {
    return new Date(ms).toLocaleDateString(lang === "it" ? "it-IT" : "en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/**
 * Where this memory came from, or the least that is still true.
 *
 * Three cases, and the difference between them is real rather than cosmetic:
 * the source turn is still there and its conversation has a title; the turn is
 * there but the conversation was never named; or the turn is gone — deleted
 * with its conversation, or never recorded at all, because memories predating
 * the extraction queue carry no message id.
 *
 * The last case falls back to the memory's OWN `createdAt`, which is a fact
 * about the memory and not a guess about a conversation. Nothing here invents
 * a source, and no case renders a dangling label with an empty value after it.
 */
export function sourceLine(
  memory: MemoryWithSource,
  lang: Language,
): string {
  const t = strings(lang);
  if (memory.sourceCreatedAt !== null) {
    const when = formatDate(memory.sourceCreatedAt, lang);
    const title = memory.sourceConversationTitle?.trim();
    return title ? t.fromTitled(title, when) : t.fromUntitled(when);
  }
  return t.savedOn(formatDate(memory.createdAt, lang));
}

/**
 * The user's own words in the turn this memory came from, or nothing.
 *
 * Worth a line of its own rather than folding into `sourceLine`, because it is
 * the piece that settles a wrong memory at a glance: shown next to "interested
 * in badgers", the turn "badgers... I mean beavers" tells the user in one look
 * both that the fact is wrong and what it should say. A turn carries the
 * [Time context: ...] annotation the orchestrator prepends for the model —
 * that is Vesta talking to itself, not the user, so it is dropped rather than
 * quoted back at them.
 */
export function sourceExcerpt(memory: MemoryWithSource): string | null {
  const raw = memory.sourceText;
  if (!raw) return null;
  const withoutContext = raw.replace(/^\[[^\]]*\]\n?/, "").trim();
  return withoutContext.length > 0 ? withoutContext : null;
}

export default function MemoriesScreen() {
  const language = useChatStore((s) => s.language);
  const [memories, setMemories] = useState<MemoryWithSource[]>([]);
  const [filter, setFilter] = useState<Category | "all">("all");
  // Which card is open for editing, and the text in its field. One at a time:
  // two half-finished edits on screen is a way to save the wrong one.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const t = strings(language);

  const refresh = useCallback(async () => {
    try {
      setMemories(await listMemories());
    } catch (err) {
      console.warn("[Memories] Failed to load memories:", err);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Only categories that actually hold something get a chip. A filter that can
  // only ever produce an empty list is a dead control.
  const presentCategories = useMemo(
    () => CATEGORIES.filter((c) => memories.some((m) => m.category === c)),
    [memories],
  );

  const visible = useMemo(
    () =>
      filter === "all"
        ? memories
        : memories.filter((m) => m.category === filter),
    [memories, filter],
  );

  const startEdit = (memory: MemoryWithSource) => {
    setEditingId(memory.id);
    setDraft(memory.content);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft("");
  };

  const saveEdit = async (memory: MemoryWithSource) => {
    setBusy(true);
    try {
      await editMemory(memory.id, draft);
      cancelEdit();
      await refresh();
    } catch (err) {
      if (err instanceof EmptyMemoryError) {
        Alert.alert(t.emptyTitle, t.emptyBody);
      } else if (err instanceof MemoryTooLongError) {
        Alert.alert(t.tooLongTitle, t.tooLongBody);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        Alert.alert(t.saveFailTitle, msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = (memory: MemoryWithSource) => {
    Alert.alert(t.deleteTitle, t.deleteBody(memory.content), [
      { text: t.cancel, style: "cancel" },
      {
        text: t.delete,
        style: "destructive",
        onPress: async () => {
          setBusy(true);
          try {
            await forgetMemory(memory.id);
            if (editingId === memory.id) cancelEdit();
            await refresh();
          } catch (err) {
            console.warn("[Memories] Failed to delete memory:", err);
          } finally {
            setBusy(false);
          }
        },
      },
    ]);
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.desc}>{t.desc}</Text>

      {presentCategories.length > 1 && (
        <View style={styles.filterRow}>
          {(["all", ...presentCategories] as const).map((c) => (
            <TouchableOpacity
              key={c}
              testID={`memory-filter-${c}`}
              style={[styles.chip, filter === c && styles.chipActive]}
              onPress={() => setFilter(c)}
              activeOpacity={0.7}
            >
              <Text
                style={[
                  styles.chipText,
                  filter === c && styles.chipTextActive,
                ]}
              >
                {c === "all" ? t.all : categoryFilterLabel(c, language)}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {visible.map((memory) => {
        const editing = editingId === memory.id;
        const canSave = draft.trim().length > 0;
        const excerpt = sourceExcerpt(memory);
        return (
          <View key={memory.id} style={styles.card} testID={`memory-${memory.id}`}>
            <View style={styles.badge}>
              <Text style={styles.badgeText}>
                {categoryLabel(memory.category, language)}
              </Text>
            </View>

            {editing ? (
              <TextInput
                testID={`memory-input-${memory.id}`}
                style={styles.input}
                value={draft}
                onChangeText={setDraft}
                multiline
                autoFocus
                maxLength={MEMORY_CONTENT_MAX - 1}
                placeholder={t.placeholder}
                placeholderTextColor={colors.textPlaceholder}
              />
            ) : (
              <Text style={styles.cardContent}>{memory.content}</Text>
            )}

            {excerpt && (
              <Text
                style={styles.cardExcerpt}
                numberOfLines={2}
                testID={`memory-excerpt-${memory.id}`}
              >
                {`“${excerpt}”`}
              </Text>
            )}

            <Text style={styles.cardSource}>
              {sourceLine(memory, language)}
            </Text>

            <View style={styles.actions}>
              {editing ? (
                <>
                  <TouchableOpacity
                    testID={`memory-cancel-${memory.id}`}
                    style={styles.actionBtn}
                    onPress={cancelEdit}
                    activeOpacity={0.7}
                    disabled={busy}
                  >
                    <Text style={styles.actionText}>{t.cancel}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    testID={`memory-save-${memory.id}`}
                    style={[
                      styles.actionBtn,
                      styles.saveBtn,
                      !canSave && styles.saveBtnDisabled,
                    ]}
                    onPress={() => saveEdit(memory)}
                    activeOpacity={0.7}
                    disabled={busy || !canSave}
                  >
                    <Text style={styles.saveText}>{t.save}</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <>
                  <TouchableOpacity
                    testID={`memory-edit-${memory.id}`}
                    style={styles.actionBtn}
                    onPress={() => startEdit(memory)}
                    activeOpacity={0.7}
                    disabled={busy}
                  >
                    <Text style={styles.actionText}>{t.edit}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    testID={`memory-delete-${memory.id}`}
                    style={[styles.actionBtn, styles.deleteBtn]}
                    onPress={() => confirmDelete(memory)}
                    activeOpacity={0.7}
                    disabled={busy}
                  >
                    <Text style={styles.deleteText}>{t.delete}</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          </View>
        );
      })}

      {memories.length === 0 && (
        <View style={styles.emptyBox} testID="memory-empty">
          <Text style={styles.emptyTitle}>{t.empty}</Text>
          <Text style={styles.emptyHint}>{t.emptyHint}</Text>
        </View>
      )}

      {memories.length > 0 && visible.length === 0 && (
        <Text style={styles.empty}>{t.noneInFilter}</Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg },
  desc: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.textSecondary,
    marginBottom: spacing.lg,
  },
  filterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.xs,
    marginBottom: spacing.md,
  },
  chip: {
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  chipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
  chipText: { fontSize: 13, color: colors.textSecondary, fontWeight: "600" },
  chipTextActive: { color: "#FFFFFF" },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  badge: {
    alignSelf: "flex-start",
    backgroundColor: colors.accentMuted,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    marginBottom: spacing.sm,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
    color: colors.accent,
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  cardContent: {
    fontSize: 15,
    lineHeight: 21,
    color: colors.textPrimary,
  },
  input: {
    fontSize: 15,
    lineHeight: 21,
    color: colors.textPrimary,
    backgroundColor: colors.bg,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.accentSoft,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    minHeight: 64,
    textAlignVertical: "top",
  },
  cardExcerpt: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
    fontStyle: "italic",
    marginTop: spacing.sm,
    paddingLeft: spacing.sm,
    borderLeftWidth: 2,
    borderLeftColor: colors.borderLight,
  },
  cardSource: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: spacing.sm,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.xs,
    marginTop: spacing.sm,
  },
  actionBtn: {
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceMuted,
  },
  actionText: { fontSize: 13, fontWeight: "600", color: colors.textSecondary },
  saveBtn: { backgroundColor: colors.accent },
  saveBtnDisabled: { backgroundColor: colors.disabled },
  saveText: { fontSize: 13, fontWeight: "600", color: "#FFFFFF" },
  deleteBtn: { backgroundColor: colors.errorBg },
  deleteText: { fontSize: 13, fontWeight: "600", color: colors.error },
  emptyBox: {
    marginVertical: spacing.xxl,
    alignItems: "center",
    paddingHorizontal: spacing.lg,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "600",
    color: colors.textSecondary,
    textAlign: "center",
  },
  emptyHint: {
    fontSize: 13,
    lineHeight: 19,
    color: colors.textMuted,
    textAlign: "center",
    marginTop: spacing.sm,
  },
  empty: {
    fontSize: 14,
    color: colors.textMuted,
    textAlign: "center",
    marginVertical: spacing.xl,
  },
});
