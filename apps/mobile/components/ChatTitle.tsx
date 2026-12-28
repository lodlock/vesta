// The chat header's title (BUGS.md #138). A long conversation title used to run under the
// header's three right-hand buttons: the navigator sizes the title as if there were one. Here
// the title is one line that ends in an ellipsis inside the space it is given, and a tap opens
// a dialog with the whole title. Back closes the dialog; TalkBack reads the full title both on
// the header (as the button's label) and in the dialog.
//
// The header layout part lives with the screen's options: CHAT_TITLE_HEADER_OPTIONS lets the
// buttons keep their own width and the title take only what remains.

import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { colors, radii, spacing, typography } from "../lib/theme";
import { t } from "../lib/strings";

/** Header container styles for a screen that uses {@link ChatTitle} next to several buttons. */
export const CHAT_TITLE_HEADER_OPTIONS = {
  // The title grows into the free space and may shrink below its text's width (then ellipsis).
  headerTitleContainerStyle: { flexGrow: 1, flexShrink: 1 },
  // The buttons keep the width they need instead of a share of the leftover space.
  headerRightContainerStyle: { flexGrow: 0, flexShrink: 0, flexBasis: "auto" as const },
};

export function ChatTitle({ title, color, onStyle, onPrompt, onReport, onWish }: {
  title: string;
  color?: string;
  /** Opens the answer style of this chat. */
  onStyle?: () => void;
  /** Opens the instructions of this chat. */
  onPrompt?: () => void;
  onReport?: () => void;
  onWish?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={styles.pressable}
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityHint={t("chat.title.openHint")}
        testID="chat-title"
      >
        <Text
          style={[styles.headerText, color ? { color } : null]}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {title}
        </Text>
        <Text style={[styles.arrow, color ? { color } : null]} importantForAccessibility="no">▾</Text>
      </Pressable>
      <Modal
        visible={open}
        transparent
        animationType="fade"
        // Android Back closes the dialog.
        onRequestClose={() => setOpen(false)}
      >
        <Pressable
          style={styles.backdrop}
          onPress={() => setOpen(false)}
          accessible={false}
          importantForAccessibility="no"
        >
          {/* Taps inside the card do not reach the backdrop. */}
          <Pressable style={styles.card} onPress={() => {}} accessible={false} testID="chat-title-dialog">
            <Text style={styles.label}>{t("chat.title.dialogLabel")}</Text>
            <ScrollView style={styles.body}>
              <Text style={styles.full} selectable testID="chat-title-full">
                {title}
              </Text>
            </ScrollView>
            <View style={styles.actions}>
              {onStyle && (
                <TouchableOpacity
                  onPress={() => { setOpen(false); onStyle(); }}
                  style={styles.close}
                  accessibilityRole="button"
                  testID="chat-title-style"
                >
                  <Text style={styles.closeText}>{t("sampling.openChat")}</Text>
                </TouchableOpacity>
              )}
              {onPrompt && (
                <TouchableOpacity
                  onPress={() => { setOpen(false); onPrompt(); }}
                  style={styles.close}
                  accessibilityRole="button"
                  testID="chat-title-prompt"
                >
                  <Text style={styles.closeText}>{t("prompts.openChat")}</Text>
                </TouchableOpacity>
              )}
              {onReport && (
                <TouchableOpacity
                  onPress={() => { setOpen(false); onReport(); }}
                  style={styles.close}
                  accessibilityRole="button"
                  testID="chat-title-report"
                >
                  <Text style={styles.closeText}>{t("bug.reportChat")}</Text>
                </TouchableOpacity>
              )}
              {onWish && (
                <TouchableOpacity
                  onPress={() => { setOpen(false); onWish(); }}
                  style={styles.close}
                  accessibilityRole="button"
                  testID="chat-title-wish"
                >
                  <Text style={styles.closeText}>{t("wish.new")}</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity
                onPress={() => setOpen(false)}
                style={styles.close}
                accessibilityRole="button"
                testID="chat-title-close"
              >
                <Text style={styles.closeText}>{t("common.close")}</Text>
              </TouchableOpacity>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  pressable: { flexShrink: 1, minHeight: 48, flexDirection: "row", alignItems: "center", gap: 6 },
  // Shows that the title opens a menu; it stays when the title is cut short.
  arrow: { fontSize: 13, color: colors.textSecondary },
  headerText: { flexShrink: 1,  fontWeight: "600", fontSize: 17, color: colors.textPrimary },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "center",
    padding: spacing.lg,
  },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.lg, maxHeight: "85%" },
  label: { ...typography.caption, color: colors.textSecondary, marginBottom: spacing.sm },
  body: { flexGrow: 0 },
  full: { ...typography.body, color: colors.textPrimary },
  actions: { flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", marginTop: spacing.md },
  close: { minHeight: 48, minWidth: 64, alignItems: "center", justifyContent: "center", paddingHorizontal: spacing.md },
  closeText: { ...typography.body, color: colors.accent, fontWeight: "600" },
});
