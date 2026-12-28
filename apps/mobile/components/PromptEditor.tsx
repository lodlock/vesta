import React from "react";
import { KeyboardAvoidingView, Modal, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

/** The message box on the whole screen, for long prompts. It edits the same draft. */
export function PromptEditor({
  visible, text, note, onChange, onClose,
}: {
  visible: boolean;
  text: string;
  /** Tokens and what is left, once the message is long. */
  note: string | null;
  onChange: (text: string) => void;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior="padding"
        style={[styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
      >
        <View style={styles.bar}>
          <Text style={styles.note} testID="editor-room">{note ?? ""}</Text>
          <TouchableOpacity onPress={onClose} accessibilityRole="button" style={styles.done} testID="editor-done">
            <Text style={styles.doneText}>{t("chat.editor.done")}</Text>
          </TouchableOpacity>
        </View>
        <TextInput
          style={styles.input}
          value={text}
          onChangeText={onChange}
          placeholder={t("chat.input.placeholder")}
          placeholderTextColor={colors.textPlaceholder}
          multiline
          autoFocus
          textAlignVertical="top"
          testID="editor-input"
        />
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.surface },
  bar: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.lg, minHeight: 48 },
  note: { ...typography.caption, color: colors.textMuted, flex: 1 },
  done: { minHeight: 48, justifyContent: "center", paddingLeft: spacing.lg },
  doneText: { ...typography.body, fontWeight: "600", color: colors.accent },
  input: { flex: 1, paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, fontSize: 16, color: colors.textPrimary },
});
