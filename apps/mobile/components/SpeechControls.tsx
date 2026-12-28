// Play and pause for spoken answers: one button on each answer, and a bar while something is
// being read or is paused, because the answer itself may be scrolled away or in another chat.

import React, { useMemo } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { playableText, toggleAnswer } from "../lib/assist/answer-playback";
import { canSpeak, stopSpeaking } from "../lib/native/speech";
import { useSpeechState } from "../lib/native/speech-state";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

function Action({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.action} activeOpacity={0.7} accessibilityRole="button" testID={testID}>
      <Text style={styles.actionText}>{label}</Text>
    </TouchableOpacity>
  );
}

export function PlayAnswerButton({ content, language }: { content: string; language: string }) {
  const text = useMemo(() => playableText(content), [content]);
  const status = useSpeechState((s) => (s.text === text ? s.status : "idle"));
  if (!text || !canSpeak()) return null;
  const label = status === "playing" ? "speech.pause" : status === "paused" ? "speech.continue" : "speech.play";
  return <Action label={t(label)} onPress={() => void toggleAnswer(text, language)} testID="play-answer" />;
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
});
