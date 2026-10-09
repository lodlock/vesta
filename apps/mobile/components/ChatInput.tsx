import { useState, useRef, useImperativeHandle, forwardRef } from "react";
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

interface Props {
  onSend: (text: string) => void;
  onStop?: () => void;
  isGenerating?: boolean;
  // True when input is unavailable (no model loaded).
  disabled: boolean;
}

export interface ChatInputHandle {
  focus: () => void;
  setText: (text: string) => void;
}

export const ChatInput = forwardRef<ChatInputHandle, Props>(
  function ChatInput({ onSend, onStop, isGenerating = false, disabled }, ref) {
    const [text, setText] = useState("");
    const insets = useSafeAreaInsets();
    const inputRef = useRef<TextInput>(null);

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

    // Derived from the text on every render rather than held as state: the
    // picker is a view OF the composer, and a second copy of "what is being
    // typed" is a second thing that can disagree with the first. Tapping a row
    // only rewrites `text`, so the next state falls out of the same rule — and
    // nothing is sent, which is what keeps `submitUserInput` the single entry
    // point for a typed command. `__DEV__` decides only whether the two
    // dev-only commands are offered; they do nothing in a release bundle.
    const picker = slashPickerState(text, __DEV__);

    return (
      <View style={[styles.container, { paddingBottom: Math.max(insets.bottom, 12) }]}>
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
            placeholder="Message Vesta..."
            placeholderTextColor={colors.textPlaceholder}
            value={text}
            onChangeText={setText}
            onSubmitEditing={handleSend}
            editable={!disabled}
            multiline
            maxLength={1000}
          />
          {isGenerating ? (
            <TouchableOpacity
              style={[styles.sendBtn, styles.stopBtn]}
              onPress={onStop}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Stop generating"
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
