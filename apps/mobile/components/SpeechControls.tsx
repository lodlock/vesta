// Play and pause for spoken answers: one button on each answer, and a bar while something is
// being read or is paused, because the answer itself may be scrolled away or in another chat.

import React, { useMemo } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { playableText, toggleAnswer } from "../lib/assist/answer-playback";
import { canSpeak, stopSpeaking } from "../lib/native/speech";
import { useSpeechState } from "../lib/native/speech-state";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

/** Hit-slop around a 24 dp icon button so its touch target is 44×44 dp without extra row height. */
export const ICON_ACTION_HIT_SLOP = { top: 10, bottom: 10, left: 10, right: 10 } as const;

export function IconAction({
  glyph,
  label,
  onPress,
  onLongPress,
  active = false,
  color,
  testID,
}: {
  glyph: string;
  label: string;
  onPress: () => void;
  onLongPress?: () => void;
  active?: boolean;
  color?: string;
  testID: string;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      onLongPress={onLongPress}
      hitSlop={ICON_ACTION_HIT_SLOP}
      style={[styles.iconAction, active && styles.iconActionActive]}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      testID={testID}
    >
      <Text style={[styles.iconGlyph, color ? { color } : null]} allowFontScaling={false}>
        {glyph}
      </Text>
    </TouchableOpacity>
  );
}

function Action({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.action} activeOpacity={0.7} accessibilityRole="button" testID={testID}>
      <Text style={styles.actionText}>{label}</Text>
    </TouchableOpacity>
  );
}

export function PlayAnswerButton({
  content,
  language,
  onLongPressLabel,
}: {
  content: string;
  language: string;
  onLongPressLabel?: (label: string) => void;
}) {
  const text = useMemo(() => playableText(content), [content]);
  const status = useSpeechState((s) => (s.text === text ? s.status : "idle"));
  if (!text || !canSpeak()) return null;
  const playing = status === "playing";
  const labelKey = playing ? "speech.pause" : status === "paused" ? "speech.continue" : "speech.play";
  const label = t(labelKey);
  return (
    <IconAction
      glyph={playing ? "⏸\uFE0E" : "▶\uFE0E"}
      label={label}
      active={playing}
      onPress={() => void toggleAnswer(text, language)}
      onLongPress={onLongPressLabel ? () => onLongPressLabel(label) : undefined}
      testID="play-answer"
    />
  );
}

export function SpeechBar() {
  const { status, text, language } = useSpeechState();
  if (status === "idle") return null;
  const playing = status === "playing";
  return (
    <View style={styles.bar} testID="speech-bar">
      <Text style={styles.barText}>{t(playing ? "speech.playing" : "speech.paused")}</Text>
      <Action
        label={t(playing ? "speech.pause" : "speech.continue")}
        onPress={() => void toggleAnswer(text, language)}
        testID="speech-toggle"
      />
      <Action label={t("speech.stop")} onPress={stopSpeaking} testID="speech-stop" />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: spacing.lg,
    backgroundColor: colors.accentMuted,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  barText: { ...typography.caption, color: colors.textSecondary, flex: 1 },
  action: { minHeight: 48, minWidth: 48, justifyContent: "center", alignSelf: "flex-start", paddingRight: spacing.lg },
  actionText: { ...typography.caption, color: colors.accent, fontWeight: "600" },
  iconAction: {
    width: 24,
    height: 24,
    borderRadius: radii.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  iconActionActive: {
    backgroundColor: colors.accentMuted,
  },
  iconGlyph: {
    fontSize: 18,
    lineHeight: 20,
    color: colors.accent,
  },
});
