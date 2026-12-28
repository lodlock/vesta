// From a "report" button to the report on screen.

import { Alert } from "react-native";
import type { useRouter } from "expo-router";
import { t } from "../strings";

let busy = false;

export async function openReport(router: Pick<ReturnType<typeof useRouter>, "navigate">, make: () => Promise<string>): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const id = await make();
    router.navigate({ pathname: "/bug-report", params: { id } });
  } catch (err) {
    Alert.alert(t("bug.title"), t("bug.failed", { reason: err instanceof Error ? err.message : String(err) }));
  } finally {
    busy = false;
  }
}
