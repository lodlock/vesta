import { useEffect, useState, useRef, useImperativeHandle, forwardRef, type ComponentRef } from "react";
import {
  AppState,
  View,
  TextInput,
  TouchableOpacity,
  Text,
  StyleSheet,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SlashCommandPicker } from "./SlashCommandPicker";
import { slashPickerState } from "../lib/chat/slash-commands";
import { colors, radii, spacing } from "../lib/theme";
import { pauseBackgroundWork } from "../lib/orchestrator/background-work";
import { t } from "../lib/strings";
import { NEW_CHAT_DRAFT, keepDraft, knownDraft, loadDraft, saveDrafts } from "../lib/chat/drafts";
import { LONG_MESSAGE_CHARS, estimateTextTokens, type Room } from "../lib/context/room";
import { PromptEditor } from "./PromptEditor";

interface Props {
  /** False: not taken, the text stays in the box. */
  onSend: (text: string, options?: { withoutOlder?: boolean }) => boolean | void;
  /** Which draft this box shows (lib/chat/drafts.ts). Without one the text lives only here. */
  draftId?: string;
  /** How much room a long message leaves. Null: no limit to name. */
  measure?: (text: string) => Promise<Room | null>;
  /** Opens a new chat; the text moves there. Absent where the chat is new already. */
  onNewChat?: () => void;
  /** Offers a larger context for the model. Absent: this version of the app has no such choice. */
  onLargerContext?: () => void;
  onStop?: () => void;
  /**
   * A turn is in flight ANYWHERE. Refuses a second send, as it must: there is
   * one engine, so a turn running in another thread still means this composer
   * may not start one. Process-wide and deliberately not conversation-scoped.
   */
  isGenerating?: boolean;
  /**
   * Whether a Stop here would reach the turn that is running — i.e. the turn
   * belongs to the thread this composer is drawn in.
   *
   * Separate from {@link Props.isGenerating} because the two questions have
   * different answers and conflating them offered a button that could not act.
   * The engine refuses a chat Stop aimed at another thread's turn, so drawing
   * one there promised something that did nothing to the generation — while
   * still resolving that turn's stall-recovery prompt, which the user had
   * never been shown (`docs/BUGS.md` #71). Defaults to `isGenerating`, which
   * is the single-conversation case.
   */
  canStop?: boolean;
  /**
   * A Stop for this turn has already been ACCEPTED and the turn is finishing
   * what cannot be interrupted (a model load, typically). The button stays
   * drawn — the turn is still in flight — but is disabled and says so, so a
   * second press is never needed and never invited.
   */
  stopping?: boolean;
  // True when input is unavailable (no model loaded).
  disabled: boolean;
  /**
   * The system inset this composer has to clear. Defaults to the device's own; a caller with
   * something else between the composer and the screen edge (the shell's bar) passes 0.
   */
  bottomInset?: number;
}

export interface ChatInputHandle {
  focus: () => void;
  /** Puts text into the box, after what is there: a draft is never replaced. */
  addText: (text: string) => void;
}

export const ChatInput = forwardRef<ChatInputHandle, Props>(
  function ChatInput({ onSend, onStop, isGenerating = false, canStop, stopping = false, disabled, bottomInset, draftId, measure, onNewChat, onLargerContext }, ref) {
    const [text, setShown] = useState(() => (draftId && knownDraft(draftId)) || "");
    const [shownDraft, setShownDraft] = useState(draftId);
    const [editing, setEditing] = useState(false);
    /** The last measurement, and the text it was made for. */
    const [measured, setMeasured] = useState<{ room: Room; text: string } | null>(null);
    const [tooLong, setTooLong] = useState<Room | null>(null);
    const checking = useRef(false);
    if (shownDraft !== draftId) {
      setShownDraft(draftId);
      setShown((draftId && knownDraft(draftId)) || "");
      setMeasured(null);
      setTooLong(null);
    }
    const setText = (next: string) => {
      setShown(next);
      setTooLong(null);
      pauseBackgroundWork();
      if (draftId) keepDraft(draftId, next);
    };
    useEffect(() => {
      if (!draftId || knownDraft(draftId) !== undefined) return;
      let live = true;
      void loadDraft(draftId).then((stored) => { if (live) setShown(stored); });
      return () => { live = false; };
    }, [draftId]);
    useEffect(() => {
      const sub = AppState.addEventListener("change", (state) => { if (state !== "active") void saveDrafts(); });
      return () => { sub.remove(); void saveDrafts(); };
    }, []);

    const long = text.length > LONG_MESSAGE_CHARS;
    useEffect(() => {
      if (!long || !measure) return;
      let live = true;
      // After a pause in typing: the count reads the whole text.
      const timer = setTimeout(() => {
        measure(text).then((room) => { if (live && room) setMeasured({ room, text }); }).catch(() => {});
      }, 600);
      return () => { live = false; clearTimeout(timer); };
    }, [long, text, measure]);
    // Between two measurements the difference is estimated from the length alone.
    const since = measured ? estimateTextTokens(text) - estimateTextTokens(measured.text) : 0;
    const left = measured ? measured.room.left - since : 0;
    const about = !measured?.room.exact || since !== 0;
    const note = !long || !measured ? null : left < 0
      ? t(about ? "chat.room.overAbout" : "chat.room.over", { over: number(-left) })
      : t(about ? "chat.room.leftAbout" : "chat.room.left", { tokens: number(measured.room.message + since), left: number(left) });

    const insets = useSafeAreaInsets();
    const inputRef = useRef<ComponentRef<typeof TextInput>>(null);

    useImperativeHandle(ref, () => ({
      focus: () => inputRef.current?.focus(),
      addText: (added: string) => {
        if (!draftId) return setText(joined(text, added));
        void loadDraft(draftId).then((before) => setText(joined(before, added)));
      },
    }));

    const send = (options?: { withoutOlder?: boolean }) => {
      const taken = options ? onSend(text.trim(), options) : onSend(text.trim());
      if (taken !== false) setText("");
    };
    const handleSend = async () => {
      const trimmed = text.trim();
      if (!trimmed || disabled || isGenerating || checking.current) return;
      if (long && measure) {
        checking.current = true;
        try {
          const room = await measure(trimmed).catch(() => null);
          if (room && room.left < 0) return setTooLong(room);
        } finally {
          checking.current = false;
        }
      }
      send();
    };

    const canSend = text.trim().length > 0 && !disabled && !isGenerating;
    // The Stop affordance follows the TURN, the send refusal follows the
    // ENGINE. Where a caller says nothing, they are the same thing.
    const stoppable = canStop ?? isGenerating;

    // Derived from the text on every render rather than held as state: the
    // picker is a view OF the composer, and a second copy of "what is being
    // typed" is a second thing that can disagree with the first. Tapping a row
    // only rewrites `text`, so the next state falls out of the same rule — and
    // nothing is sent, which is what keeps `submitUserInput` the single entry
    // point for a typed command. `__DEV__` decides only whether the two
    // dev-only commands are offered; they do nothing in a release bundle.
    const picker = slashPickerState(text, __DEV__);

    return (
      <View style={[styles.container, { paddingBottom: Math.max(bottomInset ?? insets.bottom, 12) }]}>
        {/* Above the composer, so it does not cover the line being composed.
            Hidden for everything that is not a command, which is almost all
            input. */}
        <SlashCommandPicker
          state={picker}
          onPick={(next) => {
            setText(next);
            // Kept focused: the next thing a person does is either tap an
            // argument row or press Send, and losing the keyboard between the
            // two makes the picker feel like it submitted something.
            inputRef.current?.focus();
          }}
        />
        {tooLong && (
          <View style={styles.card} testID="message-too-long">
            <Text style={styles.cardTitle}>
              {t(tooLong.exact ? "chat.room.title" : "chat.room.titleAbout", { over: number(-tooLong.left) })}
            </Text>
            <Text style={styles.cardText}>{t(tooLong.leftAlone >= 0 ? "chat.room.withOlder" : "chat.room.alone")}</Text>
            {tooLong.leftAlone >= 0 && (
              <>
                <CardButton id="without-older" label={t("chat.room.withoutOlder")} onPress={() => send({ withoutOlder: true })} />
                {onNewChat && draftId && (
                  <CardButton id="new-chat" label={t("chat.room.newChat")} onPress={() => {
                    void loadDraft(NEW_CHAT_DRAFT).then((other) => {
                      keepDraft(NEW_CHAT_DRAFT, joined(other, text));
                      setText("");
                      onNewChat();
                    });
                  }} />
                )}
              </>
            )}
            {onLargerContext && <CardButton id="larger" label={t("chat.room.larger")} onPress={onLargerContext} />}
            {tooLong.leftAlone < 0 && tooLong.mayTry && (
              <CardButton id="anyway" label={t("chat.room.anyway")} onPress={() => send({ withoutOlder: true })} />
            )}
            <CardButton id="back" label={t("chat.room.back")} onPress={() => setTooLong(null)} />
          </View>
        )}
        {note && <Text style={[styles.note, left < 0 && styles.noteOver]} testID="message-room">{note}</Text>}
        <PromptEditor visible={editing} text={text} note={note} onChange={setText} onClose={() => setEditing(false)} />
        <View style={styles.inputRow}>
          <TextInput
            ref={inputRef}
            style={styles.input}
            // Generic until assistant names are configurable: the composer addresses the
            // assistant, which is neither the platform (LODNARB) nor the model.
            placeholder={t("chat.input.placeholder")}
            placeholderTextColor={colors.textPlaceholder}
            value={text}
            onChangeText={setText}
            onSubmitEditing={() => void handleSend()}
            editable={!disabled}
            multiline
          />
          {text.length > 0 && !disabled && (
            <TouchableOpacity
              style={styles.enlarge}
              onPress={() => setEditing(true)}
              accessibilityRole="button"
              accessibilityLabel={t("chat.input.enlarge")}
              testID="message-enlarge"
            >
              <Text style={styles.enlargeText}>⤢</Text>
            </TouchableOpacity>
          )}
          {stoppable ? (
            <TouchableOpacity
              style={[styles.sendBtn, styles.stopBtn, stopping && styles.stopBtnPending]}
              onPress={onStop}
              disabled={stopping}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={stopping ? "Stopping" : "Stop generating"}
              accessibilityState={{ disabled: stopping, busy: stopping }}
              testID={stopping ? "chat-stop-pending" : "chat-stop"}
            >
              <View style={styles.stopSquare} />
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={[styles.sendBtn, !canSend && styles.sendBtnDisabled]}
              onPress={() => void handleSend()}
              disabled={!canSend}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Send message"
            >
              <Text style={[styles.sendText, !canSend && styles.sendTextDisabled]}>↑</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    );
  }
);

const joined = (before: string, added: string) => (before.trim() ? `${before}\n${added}` : added);
const number = (n: number) => Math.max(0, Math.round(n)).toLocaleString("en-US");

function CardButton({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  return (
    <TouchableOpacity style={styles.cardButton} onPress={onPress} accessibilityRole="button" testID={`too-long-${id}`}>
      <Text style={styles.cardButtonText}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.warningBg, borderRadius: radii.md, padding: spacing.md, marginBottom: spacing.sm },
  cardTitle: { fontSize: 15, fontWeight: "600", color: colors.textPrimary },
  cardText: { fontSize: 14, color: colors.textPrimary, marginTop: spacing.xs },
  cardButton: { minHeight: 44, justifyContent: "center" },
  cardButtonText: { fontSize: 15, fontWeight: "600", color: colors.accent },
  note: { fontSize: 12, color: colors.textMuted, marginBottom: spacing.xs },
  noteOver: { color: colors.warning },
  enlarge: { width: 36, height: 42, alignItems: "center", justifyContent: "center" },
  enlargeText: { fontSize: 18, color: colors.textMuted },
  container: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
  },
  input: {
    flex: 1,
    backgroundColor: colors.bg,
    borderRadius: radii.xl,
    paddingHorizontal: 18,
    paddingTop: 11,
    paddingBottom: 11,
    color: colors.textPrimary,
    fontSize: 16,
    maxHeight: 120,
    borderWidth: 1,
    borderColor: colors.border,
  },
  sendBtn: {
    marginLeft: 10,
    marginBottom: 2,
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  sendBtnDisabled: {
    backgroundColor: colors.disabled,
  },
  stopBtn: {
    backgroundColor: colors.accent,
  },
  stopBtnPending: {
    opacity: 0.45,
  },
  stopSquare: {
    width: 14,
    height: 14,
    borderRadius: 3,
    backgroundColor: "#fff",
  },
  sendText: {
    color: "#fff",
    fontSize: 18,
    fontWeight: "bold",
  },
  sendTextDisabled: {
    color: colors.textPlaceholder,
  },
});
