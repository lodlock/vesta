// What the panel with live figures shows, how often it looks, and its record.

import { useCallback, useEffect, useState } from "react";
import { Alert, Switch, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { BugButton, bug, reasonOf } from "../components/BugReportParts";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { LiveSwitch } from "../components/LiveSwitch";
import { countFigures } from "../lib/bug-reports/store";
import { diagnosticRecordingEnabled } from "../lib/diagnostics/privacy-policy";
import { csvLines, LINES, type LiveLimits, type LineId } from "../lib/live/figures";
import { limit } from "../lib/limits";
import { figuresBetween, forgetFigures } from "../lib/live/record";
import { DEFAULTS, LEAST_SECONDS, loadLiveSettings, SIZES, SUGGESTED_LIMITS, useLiveStore, type LiveSettings } from "../lib/live/store";
import { saveText } from "../lib/native/bug-reports";
import { t } from "../lib/strings";

const LIMITS = Object.keys(SUGGESTED_LIMITS) as (keyof LiveLimits)[];
const WHY: Partial<Record<LineId, string>> = {
  temperature: t("live.why.temperature"), heat: t("live.why.heat"), cache: t("live.why.cache"),
  gpu: t("live.why.gpu"), npu: t("live.why.npu"), storage: t("live.why.storage"),
};

/** A number that is saved as soon as it makes sense. */
function NumberField({ label, value, least, bad, onSet, testID }: {
  label: string; value: number; least: number; bad: string; onSet: (value: number) => void; testID: string;
}) {
  const [text, setText] = useState(String(value));
  const parse = (s: string) => {
    const n = s.trim() === "" ? NaN : Number(s.replace(",", "."));
    return Number.isFinite(n) && n >= least ? n : null;
  };
  // Restoring changes the value from outside; what is being typed stays as typed.
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (parse(text) !== value) setText(String(value));
  }
  return (
    <FormField label={label} value={text} keyboardType="decimal-pad" testID={testID} error={parse(text) === null ? bad : null}
      onChangeText={(next) => {
        setText(next);
        const n = parse(next);
        if (n !== null) onSet(n);
      }} />
  );
}

export default function LiveFiguresScreen() {
  const saved = useLiveStore((s) => s.settings);
  const lookMs = useLiveStore((s) => s.lookMs);
  const [note, setNote] = useState<string | null>(null);
  // Null: the record cannot be read; saving it then says why.
  const [count, setCount] = useState(() => {
    try { return countFigures(); } catch { return null; }
  });
  const fail = useCallback((err: unknown) => setNote(t("live.failed", { reason: reasonOf(err) })), []);
  const recount = useCallback(() => {
    try { setCount(countFigures()); } catch (err) { fail(err); }
  }, [fail]);
  useEffect(() => { loadLiveSettings().catch(fail); }, [fail]);
  useFocusEffect(useCallback(() => { recount(); }, [recount]));
  const s = saved ?? DEFAULTS;
  const change = (part: Partial<LiveSettings>) => { useLiveStore.getState().change(part).catch(fail); };

  const save = async () => {
    try {
      const samples = figuresBetween(0, Date.now());
      const name = `lodnarb-live-figures-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv`;
      if (await saveText(name, "text/csv", csvLines(samples).join("\n") + "\n")) setNote(t("live.exported"));
      recount();
    } catch (err) {
      fail(err);
    }
  };
  const remove = () =>
    Alert.alert(t("live.delete"), t("live.delete.confirm"), [
      { text: t("bug.cancel"), style: "cancel" },
      { text: t("live.delete"), style: "destructive", onPress: () => {
        try { forgetFigures(); } catch (err) { fail(err); }
        recount();
      } },
    ]);

  if (!saved) return <View style={[bug.screen, bug.content]}>{note && <Text style={bug.error}>{note}</Text>}</View>;
  return (
    <KeyboardAwareScrollView contentContainerStyle={bug.content}>
      {note && <Text style={bug.text} testID="live-note">{note}</Text>}
      <View style={bug.card}>
        <Text style={bug.hint}>{t("live.hint")}</Text>
        <LiveSwitch />
        <Text style={bug.hint}>{t("live.showHint")}</Text>
        <Text style={bug.text}>{t("live.size")}</Text>
        <View style={bug.row}>
          {SIZES.map((size) => (
            <BugButton key={size} label={t(`live.size.${size}`)} selected={s.size === size} onPress={() => change({ size })} testID={`live-size-${size}`} />
          ))}
        </View>
        <NumberField label={t("live.seconds")} value={s.seconds} least={LEAST_SECONDS} testID="live-seconds"
          bad={t("live.seconds.bad", { min: LEAST_SECONDS })} onSet={(seconds) => change({ seconds })} />
        {s.seconds < 1 && <Text style={bug.hint}>{t("live.seconds.fast")}</Text>}
        {lookMs !== null && <Text style={bug.hint}>{t("live.cost", { ms: lookMs.toFixed(1) })}</Text>}
        <BugButton
          label={t("live.position.restore")}
          onPress={() => change({
            folded: DEFAULTS.folded,
            parked: DEFAULTS.parked,
            edge: DEFAULTS.edge,
            edgeY: DEFAULTS.edgeY,
            x: DEFAULTS.x,
            y: DEFAULTS.y,
          })}
          testID="live-position-restore"
        />
      </View>

      <View style={bug.card}>
        <Text style={bug.heading}>{t("live.lines")}</Text>
        {LINES.map((id) => (
          <View key={id} style={bug.switchRow}>
            <View style={bug.grow}>
              <Text style={bug.text}>{t(`live.name.${id}`)}</Text>
              {WHY[id] && <Text style={bug.hint}>{WHY[id]}</Text>}
            </View>
            <Switch value={s.lines.includes(id)} accessibilityLabel={t(`live.name.${id}`)} testID={`live-line-${id}`}
              onValueChange={(on) => change({ lines: LINES.filter((l) => (l === id ? on : s.lines.includes(l))) })} />
          </View>
        ))}
      </View>

      <View style={bug.card}>
        <Text style={bug.heading}>{t("live.limits")}</Text>
        <Text style={bug.hint}>{t("live.limits.hint")}</Text>
        {LIMITS.map((id) => (
          <NumberField key={id} label={t(`live.limit.${id}`)} value={s.limits[id]} least={0} bad={t("live.limits.bad")}
            onSet={(value) => change({ limits: { ...s.limits, [id]: value } })} testID={`live-limit-${id}`} />
        ))}
        <BugButton label={t("live.limits.restore")} onPress={() => change({ limits: SUGGESTED_LIMITS })} testID="live-limits-restore" />
      </View>

      <View style={bug.card}>
        <View style={bug.switchRow}>
          <Text style={[bug.text, bug.grow]}>{t("live.record")}</Text>
          <Switch value={s.record} accessibilityLabel={t("live.record")} onValueChange={(record) => { change({ record }); recount(); }} testID="live-record" />
        </View>
        <Text style={bug.hint}>{t("live.recordHint", { max: limit("liveFigures").toLocaleString("en-US") })}</Text>
        {s.record && !diagnosticRecordingEnabled() && <Text style={bug.error}>{t("live.recordOff")}</Text>}
        {count !== null && <Text style={bug.text} testID="live-count">{t("live.recorded", { count })}</Text>}
        <View style={bug.row}>
          <BugButton label={t("live.export")} disabled={count === 0 && !s.record} onPress={() => void save()} testID="live-export" />
          <BugButton danger label={t("live.delete")} disabled={count === 0 && !s.record} onPress={remove} testID="live-delete" />
        </View>
      </View>
    </KeyboardAwareScrollView>
  );
}
