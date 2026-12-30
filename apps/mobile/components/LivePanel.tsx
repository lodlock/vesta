// The small panel with live figures, over the whole app.
// Three forms: open, one line (folded), and a slim tab at the left or right screen edge (parked).
// While parked without recording, nothing looks at the phone or the engine.

import { useEffect, useRef, useState } from "react";
import { router } from "expo-router";
import {
  Alert,
  AppState,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { line, shortLine, type Level } from "../lib/live/figures";
import { startLooking } from "../lib/live/sampler";
import { loadLiveSettings, useLiveStore, type LiveSettings, type PanelEdge, type PanelSize } from "../lib/live/store";
import { t } from "../lib/strings";
import { colors, radii, spacing } from "../lib/theme";
import { useKeyboardHeight } from "../lib/ui/keyboard";

const FONT: Record<PanelSize, number> = { small: 10, medium: 12, large: 16 };
const COLOR: Record<Level, string> = { normal: colors.textPrimary, warm: colors.warning, hot: colors.error };
/** Not by colour alone. */
const MARK: Record<Level, string> = { normal: "", warm: "! ", hot: "!! " };
/** Room for the text field / send button that sits on the keyboard. */
const FIELD = 72;
/** A finger that moved less than this has tapped. */
const TAP = 6;
/** How far past a side edge the panel must be dragged to tuck into the edge tab. */
export const PARK_OVERHANG = 24;
/** Visual width of the slim edge tab; touch area stays at least 48 dp. */
export const TAB_VISUAL_WIDTH = 18;
export const TAB_TOUCH_SIZE = 48;
/** Hold duration for opening the panel action menu. */
export const LONG_PRESS_MS = 500;

const clamp = (v: number, least: number, most: number) => Math.max(least, Math.min(v, Math.max(least, most)));
const save = (part: Partial<LiveSettings>) => void useLiveStore.getState().change(part).catch(() => undefined);

function hidePanel(settings: LiveSettings): void {
  if (!settings.hideHintShown) {
    save({ shown: false, hideHintShown: true });
    Alert.alert(t("live.title"), t("live.hiddenOnce"));
  } else {
    save({ shown: false });
  }
}

function openPanelMenu(settings: LiveSettings): void {
  Alert.alert(
    t("live.menu.title"),
    undefined,
    [
      { text: t("live.menu.hide"), onPress: () => hidePanel(settings) },
      { text: t("live.menu.configure"), onPress: () => router.navigate("/live-figures") },
      { text: t("bug.cancel"), style: "cancel" },
    ],
    { cancelable: true },
  );
}

export function LivePanel() {
  const settings = useLiveStore((s) => s.settings);
  const [front, setFront] = useState(AppState.currentState !== "background");
  useEffect(() => {
    loadLiveSettings().catch(() => undefined);
    const sub = AppState.addEventListener("change", (state) => setFront(state !== "background"));
    return () => sub.remove();
  }, []);

  const visible = !!settings?.shown && front;
  const parked = !!settings?.parked;
  const looking = visible && !parked;
  const record = !!settings?.record;
  const seconds = settings?.seconds ?? 1;
  // Including `parked` restarts the sampler on unpark even while recording, so the first look comes at once.
  useEffect(() => (looking || record ? startLooking(seconds, record) : undefined), [looking, record, seconds, parked]);

  if (!visible || !settings) return null;
  return settings.parked ? <EdgeTab settings={settings} /> : <Panel settings={settings} />;
}

function EdgeTab({ settings }: { settings: LiveSettings }) {
  // Never subscribes to `sample`, so background recording never re-renders the tab.
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardHeight();
  const [dragY, setDragY] = useState<number | null>(null);
  const start = useRef<{ pageX: number; pageY: number; y: number; longPressed: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bottom = keyboard > 0 ? keyboard + FIELD : insets.bottom;
  const y = clamp(dragY ?? settings.edgeY, insets.top, window.height - bottom - TAB_TOUCH_SIZE);

  const clearTimer = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };
  useEffect(() => clearTimer, []);

  const end = () => {
    clearTimer();
    start.current = null;
    setDragY(null);
  };

  const moved = ({ nativeEvent: at }: GestureResponderEvent) => {
    const from = start.current;
    if (!from) return null;
    const dx = at.pageX - from.pageX;
    const dy = at.pageY - from.pageY;
    return {
      y: from.y + dy,
      far: Math.hypot(dx, dy) >= TAP,
      farY: Math.abs(dy) >= TAP,
    };
  };

  const isLeft = settings.edge === "left";
  const label = t(settings.record ? "live.tab.recordingLabel" : "live.tab.label");

  return (
    <View
      style={[
        styles.tabTouch,
        isLeft ? styles.tabLeft : styles.tabRight,
        { top: y },
      ]}
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={t("live.tab.hint")}
      accessibilityActions={[
        { name: "activate" },
        { name: "longpress" },
      ]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === "activate") save({ parked: false });
        else if (e.nativeEvent.actionName === "longpress") openPanelMenu(settings);
      }}
      onStartShouldSetResponder={() => true}
      onResponderGrant={({ nativeEvent: at }) => {
        clearTimer();
        const origin = { pageX: at.pageX, pageY: at.pageY, y, longPressed: false };
        start.current = origin;
        timer.current = setTimeout(() => {
          timer.current = null;
          if (!start.current) return;
          start.current.longPressed = true;
          openPanelMenu(settings);
        }, LONG_PRESS_MS);
      }}
      onResponderMove={(e) => {
        const next = moved(e);
        if (!next) return;
        if (next.far) clearTimer();
        // Vertical drag only: never react to a sideways swipe (Android back gesture).
        if (next.farY && !start.current?.longPressed) {
          setDragY(clamp(next.y, insets.top, window.height - bottom - TAB_TOUCH_SIZE));
        }
      }}
      onResponderTerminationRequest={() => false}
      onResponderRelease={(e) => {
        const from = start.current;
        const to = moved(e);
        if (from && !from.longPressed && to) {
          if (to.farY) {
            save({ edgeY: clamp(to.y, insets.top, window.height - bottom - TAB_TOUCH_SIZE) });
          } else if (!to.far) {
            save({ parked: false });
          }
        }
        end();
      }}
      onResponderTerminate={end}
      testID="live-tab"
    >
      <View
        style={[
          styles.tabVisual,
          isLeft ? styles.tabVisualLeft : styles.tabVisualRight,
          settings.record && styles.tabVisualRecording,
        ]}
        pointerEvents="none"
        testID="live-tab-bar"
      >
        {settings.record && (
          <View style={styles.recordBadge}>
            <Text style={styles.recordMark} testID="live-tab-recording">●</Text>
          </View>
        )}
        <Text style={styles.tabArrow} testID="live-tab-arrow">{isLeft ? "›" : "‹"}</Text>
      </View>
    </View>
  );
}

function Panel({ settings }: { settings: LiveSettings }) {
  const sample = useLiveStore((s) => s.sample);
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardHeight();
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  // Where the finger and the panel were. Not state: the first movement can come before the next render.
  const start = useRef<{ pageX: number; pageY: number; x: number; y: number; longPressed: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bottom = keyboard > 0 ? keyboard + FIELD : insets.bottom;
  const x = drag ? drag.x : clamp(settings.x, 0, window.width - box.width);
  const y = clamp((drag ?? settings).y, insets.top, window.height - bottom - box.height);

  const clearTimer = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };
  useEffect(() => clearTimer, []);

  const moved = ({ nativeEvent: at }: GestureResponderEvent) => {
    const from = start.current;
    if (!from) return null;
    const [dx, dy] = [at.pageX - from.pageX, at.pageY - from.pageY];
    return { x: from.x + dx, y: from.y + dy, far: Math.hypot(dx, dy) >= TAP };
  };
  const end = () => {
    clearTimer();
    start.current = null;
    setDrag(null);
  };

  const parkTo = (edge: PanelEdge, edgeY: number) => save({ parked: true, edge, edgeY });
  const nearerEdge = (): PanelEdge => (x + box.width / 2 < window.width / 2 ? "left" : "right");

  const fontSize = FONT[settings.size];
  const rows = !sample ? [] : settings.folded || settings.lines.length === 0
    ? [{ id: "short", ...shortLine(sample, settings.limits) }]
    : settings.lines.map((id) => ({ id, ...line(id, sample, settings.limits) }));

  return (
    <View
      style={[styles.panel, { left: x, top: y, maxWidth: window.width }]}
      pointerEvents="box-none"
      onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
      testID="live-panel"
    >
      <View
        style={styles.handle}
        accessible
        accessibilityRole="button"
        accessibilityLabel={t("live.handle.label")}
        accessibilityActions={[
          { name: "activate" },
          { name: "longpress" },
        ]}
        onAccessibilityAction={(e) => {
          if (e.nativeEvent.actionName === "activate") save({ folded: !settings.folded });
          else if (e.nativeEvent.actionName === "longpress") openPanelMenu(settings);
        }}
        onStartShouldSetResponder={() => true}
        onResponderGrant={({ nativeEvent: at }) => {
          clearTimer();
          start.current = { pageX: at.pageX, pageY: at.pageY, x, y, longPressed: false };
          timer.current = setTimeout(() => {
            timer.current = null;
            if (!start.current) return;
            start.current.longPressed = true;
            openPanelMenu(settings);
          }, LONG_PRESS_MS);
        }}
        onResponderMove={(e) => {
          const next = moved(e);
          if (!next) return;
          if (next.far) clearTimer();
          if (!start.current?.longPressed) setDrag({ x: next.x, y: next.y });
        }}
        onResponderTerminationRequest={() => false}
        onResponderRelease={(e) => {
          const from = start.current;
          const to = moved(e);
          if (from && !from.longPressed && to) {
            const clampedY = clamp(to.y, insets.top, window.height - bottom - box.height);
            if (to.far) {
              if (to.x < -PARK_OVERHANG) {
                parkTo("left", clamp(to.y, insets.top, window.height - bottom - TAB_TOUCH_SIZE));
              } else if (to.x + box.width > window.width + PARK_OVERHANG) {
                parkTo("right", clamp(to.y, insets.top, window.height - bottom - TAB_TOUCH_SIZE));
              } else {
                save({ x: clamp(to.x, 0, window.width - box.width), y: clampedY });
              }
            } else {
              save({ folded: !settings.folded });
            }
          }
          end();
        }}
        onResponderTerminate={end}
        testID="live-handle"
      >
        <Text style={styles.grip}>{settings.folded ? "▸" : "▾"}</Text>
      </View>
      <View
        style={styles.rows}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        testID="live-rows"
      >
        {rows.map((r) => (
          <Text key={r.id} style={{ fontSize, color: COLOR[r.level], fontVariant: ["tabular-nums"] }} testID={`live-${r.id}`}>
            {MARK[r.level]}{r.text}
          </Text>
        ))}
      </View>
      <TouchableOpacity
        style={styles.parkButton}
        onPress={() => parkTo(nearerEdge(), clamp(y, insets.top, window.height - bottom - TAB_TOUCH_SIZE))}
        accessibilityRole="button"
        accessibilityLabel={t("live.park")}
        testID="live-park"
      >
        <Text style={styles.parkIcon}>{nearerEdge() === "left" ? "‹" : "›"}</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    position: "absolute",
    flexDirection: "row",
    alignItems: "flex-start",
    backgroundColor: colors.surface,
    opacity: 0.92,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    zIndex: 10,
    elevation: 6,
  },
  handle: { width: 48, minHeight: 48, alignItems: "center", justifyContent: "center", alignSelf: "stretch" },
  grip: { fontSize: 18, color: colors.textSecondary },
  rows: { flexShrink: 1, paddingVertical: spacing.sm, minHeight: 48, justifyContent: "center" },
  parkButton: { width: 36, minHeight: 48, alignItems: "center", justifyContent: "center", alignSelf: "stretch" },
  parkIcon: { fontSize: 20, color: colors.textSecondary },
  tabTouch: {
    position: "absolute",
    width: TAB_TOUCH_SIZE,
    height: TAB_TOUCH_SIZE,
    justifyContent: "center",
    zIndex: 10,
    elevation: 6,
  },
  tabLeft: { left: 0, alignItems: "flex-start" },
  tabRight: { right: 0, alignItems: "flex-end" },
  tabVisual: {
    width: TAB_VISUAL_WIDTH,
    height: TAB_TOUCH_SIZE,
    backgroundColor: colors.accent,
    borderWidth: 1,
    borderColor: colors.onAccent,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  tabVisualLeft: {
    borderLeftWidth: 0,
    borderTopRightRadius: radii.sm,
    borderBottomRightRadius: radii.sm,
  },
  tabVisualRight: {
    borderRightWidth: 0,
    borderTopLeftRadius: radii.sm,
    borderBottomLeftRadius: radii.sm,
  },
  tabVisualRecording: {
    borderColor: colors.error,
  },
  tabArrow: {
    fontSize: 16,
    lineHeight: 16,
    fontWeight: "700",
    color: colors.onAccent,
  },
  recordBadge: {
    width: 10,
    height: 10,
    borderRadius: radii.full,
    backgroundColor: colors.onAccent,
    alignItems: "center",
    justifyContent: "center",
  },
  recordMark: {
    fontSize: 8,
    lineHeight: 9,
    color: colors.error,
  },
});
