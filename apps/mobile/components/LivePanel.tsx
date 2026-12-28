// The small panel with live figures, over the whole app. Only its handle takes touches.

import { useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, Text, useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { line, shortLine, type Level } from "../lib/live/figures";
import { startLooking } from "../lib/live/sampler";
import { loadLiveSettings, useLiveStore, type LiveSettings, type PanelSize } from "../lib/live/store";
import { colors, radii, spacing } from "../lib/theme";
import { useKeyboardHeight } from "../lib/ui/keyboard";

const FONT: Record<PanelSize, number> = { small: 10, medium: 12, large: 16 };
const COLOR: Record<Level, string> = { normal: colors.textPrimary, warm: colors.warning, hot: colors.error };
/** Not by colour alone. */
const MARK: Record<Level, string> = { normal: "", warm: "! ", hot: "!! " };
/** Room for the text field that sits on the keyboard. */
const FIELD = 72;
/** A finger that moved less than this has tapped. */
const TAP = 6;

const clamp = (v: number, least: number, most: number) => Math.max(least, Math.min(v, Math.max(least, most)));

export function LivePanel() {
  const settings = useLiveStore((s) => s.settings);
  const [front, setFront] = useState(AppState.currentState !== "background");
  useEffect(() => {
    loadLiveSettings().catch(() => undefined);
    const sub = AppState.addEventListener("change", (state) => setFront(state !== "background"));
    return () => sub.remove();
  }, []);

  const visible = !!settings?.shown && front;
  const record = !!settings?.record;
  const seconds = settings?.seconds ?? 1;
  useEffect(() => (visible || record ? startLooking(seconds, record) : undefined), [visible, record, seconds]);

  return visible ? <Panel settings={settings} /> : null;
}

function Panel({ settings }: { settings: LiveSettings }) {
  const sample = useLiveStore((s) => s.sample);
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardHeight();
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  // Where the finger and the panel were. Not state: the first movement can come before the next render.
  const start = useRef<{ pageX: number; pageY: number; x: number; y: number } | null>(null);

  const place = drag ?? settings;
  const x = clamp(place.x, 0, window.width - box.width);
  const bottom = keyboard > 0 ? keyboard + FIELD : insets.bottom;
  const y = clamp(place.y, insets.top, window.height - bottom - box.height);

  const save = (part: Partial<LiveSettings>) => void useLiveStore.getState().change(part).catch(() => undefined);
  const moved = ({ nativeEvent: at }: GestureResponderEvent) => {
    const from = start.current;
    if (!from) return null;
    const [dx, dy] = [at.pageX - from.pageX, at.pageY - from.pageY];
    return { x: from.x + dx, y: from.y + dy, far: Math.hypot(dx, dy) >= TAP };
  };
  const end = () => { start.current = null; setDrag(null); };

  const fontSize = FONT[settings.size];
  const rows = !sample ? [] : settings.folded || settings.lines.length === 0
    ? [{ id: "short", ...shortLine(sample, settings.limits) }]
    : settings.lines.map((id) => ({ id, ...line(id, sample, settings.limits) }));
  return (
    <View
      style={[styles.panel, { left: x, top: y, maxWidth: window.width }]}
      pointerEvents="box-none"
      onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="live-panel"
    >
      <View
        style={styles.handle}
        onStartShouldSetResponder={() => true}
        onResponderGrant={({ nativeEvent: at }) => { start.current = { pageX: at.pageX, pageY: at.pageY, x, y }; }}
        onResponderMove={(e) => setDrag(moved(e))}
        onResponderTerminationRequest={() => false}
        onResponderRelease={(e) => {
          const to = moved(e);
          if (to?.far) {
            save({ x: clamp(to.x, 0, window.width - box.width), y: clamp(to.y, insets.top, window.height - bottom - box.height) });
          } else if (to) save({ folded: !settings.folded });
          end();
        }}
        onResponderTerminate={end}
        testID="live-handle"
      >
        <Text style={styles.grip}>{settings.folded ? "▸" : "▾"}</Text>
      </View>
      <View style={styles.rows} pointerEvents="none">
        {rows.map((r) => (
          <Text key={r.id} style={{ fontSize, color: COLOR[r.level], fontVariant: ["tabular-nums"] }} testID={`live-${r.id}`}>
            {MARK[r.level]}{r.text}
          </Text>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { position: "absolute", flexDirection: "row", alignItems: "flex-start", backgroundColor: colors.surface, opacity: 0.92,
    borderRadius: radii.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, zIndex: 10, elevation: 6 },
  handle: { width: 48, minHeight: 48, alignItems: "center", justifyContent: "center", alignSelf: "stretch" },
  grip: { fontSize: 18, color: colors.textSecondary },
  rows: { flexShrink: 1, paddingVertical: spacing.sm, paddingRight: spacing.sm, minHeight: 48, justifyContent: "center" },
});
