import { useState, useRef, useImperativeHandle, forwardRef, type ComponentRef } from "react";
import {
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

interface Props {
  onSend: (text: string) => void;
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
  setText: (text: string) => void;
}

export const ChatInput = forwardRef<ChatInputHandle, Props>(
  function ChatInput({ onSend, onStop, isGenerating = false, canStop, stopping = false, disabled, bottomInset }, ref) {
    const [text, setText] = useState("");
    const insets = useSafeAreaInsets();
    const inputRef = useRef<ComponentRef<typeof TextInput>>(null);

    useImperativeHandle(ref, () => ({
      focus: () => inputRef.current?.focus(),
      setText: (t: string) => setText(t),
    }));

    const handleSend = () => {
      const trimmed = text.trim();
      if (!trimmed || disabled || isGenerating) return;
      onSend(trimmed);
      setText("");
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
        <View style={styles.inputRow}>
          <TextInput
            ref={inputRef}
            style={styles.input}
            // Generic until assistant names are configurable: the composer addresses the
            // assistant, which is neither the platform (LODNARB) nor the model.
            placeholder={t("chat.input.placeholder")}
            placeholderTextColor={colors.textPlaceholder}
            value={text}
            onChangeText={(next) => {
              setText(next);
              pauseBackgroundWork();
            }}
            onSubmitEditing={handleSend}
            editable={!disabled}
            multiline
            maxLength={1000}
          />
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
              onPress={handleSend}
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

const styles = StyleSheet.create({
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
