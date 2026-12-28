import { useEffect, useState } from "react";
import { Switch, Text, View } from "react-native";
import { loadLiveSettings, useLiveStore } from "../lib/live/store";
import { t } from "../lib/strings";
import { bug } from "./BugReportParts";

/** The one switch, for the settings, Diagnostics and the panel's own screen. */
export function LiveSwitch() {
  const settings = useLiveStore((s) => s.settings);
  const change = useLiveStore((s) => s.change);
  const [failed, setFailed] = useState<string | null>(null);
  const fail = (err: unknown) => setFailed(t("live.failed", { reason: err instanceof Error ? err.message : String(err) }));
  useEffect(() => { loadLiveSettings().catch(fail); }, []);
  return (
    <View>
      <View style={bug.switchRow}>
        <Text style={[bug.text, bug.grow]}>{t("live.show")}</Text>
        <Switch value={settings?.shown ?? false} disabled={!settings} accessibilityLabel={t("live.show")} testID="live-show"
          onValueChange={(shown) => { change({ shown }).catch(fail); }} />
      </View>
      {failed && <Text style={bug.error}>{failed}</Text>}
    </View>
  );
}
