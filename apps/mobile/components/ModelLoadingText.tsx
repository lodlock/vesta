import React, { useEffect, useReducer } from "react";
import { Text, type StyleProp, type TextStyle } from "react-native";
import { useBigMoeActivity } from "../lib/bigmoe/activity";
import { modelLoadText, useLoadProgress } from "../lib/llm/load-progress";
import { t } from "../lib/strings";

/** The running model load in words, updated once a second. Without a load it shows `idle`. */
export function ModelLoadingText({ style, idle, suffix = "" }: { style?: StyleProp<TextStyle>; idle?: string; suffix?: string }) {
  const progress = useLoadProgress();
  const [now, tick] = useReducer(() => Date.now(), null, () => Date.now());
  const loading = progress.startedAt !== null;
  const activity = useBigMoeActivity();
  useEffect(() => {
    if (!loading) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [loading]);
  const base = !loading && idle !== undefined
    ? idle
    : (activity.makingRoom ? t("bigmoe.phase.makingRoom", { seconds: activity.loadSeconds ?? 0 }) : modelLoadText(progress, now)) + suffix;
  return <Text style={style}>{loading && activity.detail ? `${base} ${activity.detail}` : base}</Text>;
}
