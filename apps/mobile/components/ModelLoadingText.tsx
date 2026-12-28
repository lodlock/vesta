import React, { useEffect, useReducer } from "react";
import { Text, type StyleProp, type TextStyle } from "react-native";
import { modelLoadText, useLoadProgress } from "../lib/llm/load-progress";

/** The running model load in words, updated once a second. Without a load it shows `idle`. */
export function ModelLoadingText({ style, idle, suffix = "" }: { style?: StyleProp<TextStyle>; idle?: string; suffix?: string }) {
  const progress = useLoadProgress();
  const [now, tick] = useReducer(() => Date.now(), null, () => Date.now());
  const loading = progress.startedAt !== null;
  useEffect(() => {
    if (!loading) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [loading]);
  return <Text style={style}>{!loading && idle !== undefined ? idle : modelLoadText(progress, now) + suffix}</Text>;
}
