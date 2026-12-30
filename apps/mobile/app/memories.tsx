// The Memory screen: what LODNARB has concluded about the user, in the user's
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

import { useState, useEffect, useCallback, useMemo, useRef, type ComponentRef } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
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
import { useKeyboardHeight, revealOffset } from "../lib/ui/keyboard";
import { colors, spacing, radii } from "../lib/theme";
import { t as tr } from "../lib/strings";

type Category = Memory["category"];

/** The five canonical categories, in the order the cards group best under. */
const CATEGORIES: Category[] = [
  "preference",
  "fact",
  "routine",
  "contact_note",
  "topic_interest",
];

/**
 * Breathing room left between an edited card and the edge of the viewport.
 *
 * Not a keyboard offset — the keyboard's size is measured, never assumed. This
 * is only the margin that stops the Save button sitting flush against the top
 * of the keys. It is deliberately no larger than the content container's bottom
 * padding, so that the very last card can always be scrolled clear: the
 * furthest the list can travel is `contentHeight - viewportHeight`, and asking
 * for the bottom card plus this gap stays inside that as long as the padding
 * below it is at least this big.
 */
const REVEAL_GAP = spacing.lg;

// Bilingual UI strings (CLAUDE.md: user-facing text must work in IT and EN).
function strings(lang: Language) {
  const it = lang === "it";
  return {
    desc: it
      ? "Quello che LODNARB ha imparato su di te dalle vostre conversazioni. Viene usato per personalizzare le risposte. Correggi quello che ha frainteso, elimina quello che non vuoi che ricordi."
      : "What LODNARB has learned about you from your conversations. It is used to personalize replies. Correct anything it misunderstood, delete anything you'd rather it forgot.",
    empty: it
      ? "LODNARB non ha ancora salvato nessun ricordo a lungo termine."
      : "LODNARB hasn't saved any long-term memories yet.",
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
        ? `LODNARB smetterà di usare "${content}" nelle risposte future. La conversazione da cui proviene non viene toccata.`
        : `LODNARB will stop using "${content}" in future replies. The conversation it came from is left untouched.`,
    emptyTitle: it ? "Il ricordo è vuoto" : "The memory is empty",
    emptyBody: it
      ? "Scrivi qualcosa, oppure elimina il ricordo."
      : "Write something, or delete the memory instead.",
    tooLongTitle: it ? "Troppo lungo" : "Too long",
    tooLongBody: it
      ? `Oltre ${MEMORY_CONTENT_MAX} caratteri un ricordo può togliere il posto agli altri, e i modelli piccoli lo seguono peggio.`
      : `Above ${MEMORY_CONTENT_MAX} characters a memory can take the place of the others, and small models follow it less well.`,
    anyway: it ? "Usa comunque" : "Use anyway",
    saveFailTitle: it ? "Salvataggio non riuscito" : "Couldn't save",
    deleteFailTitle: it ? "Eliminazione non riuscita" : "Couldn't delete",
    placeholder: it ? "Cosa dovrebbe ricordare LODNARB?" : "What should LODNARB remember?",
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
 * both that the fact is wrong and what it should say. A turn MAY carry the
 * [Time context: ...] annotation the orchestrator prepends for the model —
 * that is LODNARB talking to itself, not the user, so it is dropped rather than
 * quoted back at them. Matched by the marker specifically: a stored message
 * that merely opens with a bracket is the user's own words and stays.
 */
export function sourceExcerpt(memory: MemoryWithSource): string | null {
  const raw = memory.sourceText;
  if (!raw) return null;
  const withoutContext = raw
    .replace(/^\[(?:Time context|Contesto temporale):[^\]]*\]\n?/, "")
    .trim();
  return withoutContext.length > 0 ? withoutContext : null;
}

export default function MemoriesScreen() {
  const language = useChatStore((s) => s.language);
  const [memories, setMemories] = useState<MemoryWithSource[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Category | "all">("all");
  // Which card is open for editing, and the text in its field. One at a time:
  // two half-finished edits on screen is a way to save the wrong one.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const t = strings(language);

  // ── Keeping the edited card above the keyboard ────────────────────────
  //
  // The bug this replaces: the screen was a bare ScrollView with no keyboard
  // awareness at all. Tapping Edit on a card near the bottom opened the
  // keyboard over the editor, and — because the scroll view kept its full
  // height under the keyboard — the furthest it could scroll still left that
  // card behind the keys. The memory was not merely awkward to edit, it was
  // unreachable.
  //
  // Everything below is measured, never assumed: the keyboard reports its own
  // overlap, each card reports its own position and height through onLayout,
  // and the scroll view reports its own viewport. No pixel offsets.
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const viewportHeight = useRef(0);
  const scrollY = useRef(0);
  /** Each card's {top, height} in content coordinates, from its onLayout. */
  const cardLayouts = useRef(new Map<string, { top: number; height: number }>());
  const keyboardHeight = useKeyboardHeight();

  /**
   * Scroll the card being edited into view, if it is not already.
   *
   * Called from two places because two different things move it: the card's own
   * onLayout (it grows when the Text becomes a TextInput with a Save row under
   * it) and the effect below (the viewport SHRINKS a moment later, when the
   * keyboard actually opens). Either can be the one that leaves the editor
   * covered, so both re-ask. Asking twice is free — `revealOffset` returns null
   * when nothing needs to move.
   */
  const revealEditing = useCallback(() => {
    if (!editingId) return;
    const layout = cardLayouts.current.get(editingId);
    if (!layout) return;
    const offset = revealOffset({
      cardTop: layout.top,
      cardHeight: layout.height,
      viewportHeight: viewportHeight.current,
      scrollY: scrollY.current,
      gap: REVEAL_GAP,
    });
    if (offset !== null) {
      scrollRef.current?.scrollTo({ y: offset, animated: true });
    }
  }, [editingId]);

  // The keyboard opening is a viewport change, not a layout change, so the
  // cards' onLayout does not fire for it. Nothing here runs when editing ends:
  // leaving the list where the user left it is the whole of requirement 7.
  useEffect(() => {
    if (!editingId) return;
    revealEditing();
  }, [editingId, keyboardHeight, revealEditing]);

  // The viewport SHRINKING is the moment the editor gets covered, and it is a
  // layout event on the scroll view rather than on any card — so the cards'
  // onLayout above will not fire for it. Re-ask here, or an edit started before
  // the keyboard animates in stays hidden behind it.
  const onScrollViewLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const height = e.nativeEvent.layout.height;
      if (height === viewportHeight.current) return;
      viewportHeight.current = height;
      revealEditing();
    },
    [revealEditing],
  );

  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollY.current = e.nativeEvent.contentOffset.y;
    },
    [],
  );

  const refresh = useCallback(async () => {
    try {
      const next = await listMemories();
      // Drop layouts for rows that are gone, so a deleted card's stale
      // position can never be scrolled to.
      const ids = new Set(next.map((m) => m.id));
      for (const id of [...cardLayouts.current.keys()]) {
        if (!ids.has(id)) cardLayouts.current.delete(id);
      }
      setMemories(next);
      setLoadError(null);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setLoadError(reason);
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

  const saveEdit = async (memory: MemoryWithSource, anyway = false) => {
    setBusy(true);
    try {
      await editMemory(memory.id, draft, anyway);
      cancelEdit();
      await refresh();
    } catch (err) {
      if (err instanceof EmptyMemoryError) {
        Alert.alert(t.emptyTitle, t.emptyBody);
      } else if (err instanceof MemoryTooLongError) {
        Alert.alert(t.tooLongTitle, t.tooLongBody, [
          { text: t.cancel, style: "cancel" },
          { text: t.anyway, onPress: () => void saveEdit(memory, true) },
        ]);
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
            Alert.alert(t.deleteFailTitle, err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        },
      },
    ]);
  };

  return (
    // The keyboard's overlap is padding on the FRAME, not on the content. That
    // is what makes the scroll view's viewport genuinely end at the top of the
    // keys: its own onLayout then reports the height the user can actually see,
    // the maximum scroll offset grows by the same amount, and the last card
    // becomes reachable. Padding the content instead would leave the viewport
    // lying about its size and every reveal calculation reading it would be
    // wrong by a keyboard.
    <View
      style={[styles.screen, { paddingBottom: keyboardHeight }]}
      testID="memory-screen"
    >
      <ScrollView
        ref={scrollRef}
        style={styles.container}
        contentContainerStyle={styles.content}
        onLayout={onScrollViewLayout}
        onScroll={onScroll}
        scrollEventThrottle={16}
        // Without this, the first tap on Save or Cancel while the keyboard is
        // up is swallowed to dismiss the keyboard and the button needs a second
        // press. "handled" lets the button take the tap.
        keyboardShouldPersistTaps="handled"
        // Left at the default ("none" on Android): dragging the list while
        // editing must not dismiss the keyboard and blur the field, because
        // manual scrolling with the keyboard open is the fallback when
        // anything else here misjudges.
        testID="memory-scroll"
      >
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
            <View
              key={memory.id}
              style={styles.card}
              testID={`memory-${memory.id}`}
              // `y` here is relative to the scroll view's content container,
              // which is exactly the coordinate space scrollTo takes — so the
              // card's own layout pass is the measurement, with no measureLayout
              // round trip and nothing to keep in sync.
              onLayout={(e: LayoutChangeEvent) => {
                const { y, height } = e.nativeEvent.layout;
                cardLayouts.current.set(memory.id, { top: y, height });
                if (editing) revealEditing();
              }}
            >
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

        {loadError !== null && (
          <View style={styles.errorBox} testID="memory-load-error">
            <Text style={styles.errorText}>{tr("memories.loadFailed", { reason: loadError })}</Text>
            <TouchableOpacity
              style={styles.retryBtn}
              onPress={() => void refresh()}
              activeOpacity={0.7}
              accessibilityRole="button"
              testID="memory-retry"
            >
              <Text style={styles.retryText}>{tr("common.retry")}</Text>
            </TouchableOpacity>
          </View>
        )}

        {memories.length === 0 && loadError === null && (
          <View style={styles.emptyBox} testID="memory-empty">
            <Text style={styles.emptyTitle}>{t.empty}</Text>
            <Text style={styles.emptyHint}>{t.emptyHint}</Text>
          </View>
        )}

        {memories.length > 0 && visible.length === 0 && (
          <Text style={styles.empty}>{t.noneInFilter}</Text>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  container: { flex: 1, backgroundColor: colors.bg },
  // The bottom padding is load-bearing, not decoration: it is the slack that
  // lets the LAST card be scrolled a full REVEAL_GAP clear of the keyboard.
  // Keep it >= REVEAL_GAP.
  content: { padding: spacing.lg, paddingBottom: spacing.xxl },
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
  errorBox: {
    backgroundColor: colors.errorBg,
    borderRadius: radii.md,
    padding: spacing.md,
    marginBottom: spacing.md,
    gap: spacing.sm,
  },
  errorText: { color: colors.error, fontSize: 14 },
  retryBtn: {
    alignSelf: "flex-start",
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.error,
  },
  retryText: { color: colors.error, fontSize: 13, fontWeight: "600" },
});
