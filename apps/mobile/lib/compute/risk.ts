// "Use anyway": the user may choose whatever can work, also when LODNARB advises against it.
// A mode has either a reason why it cannot work (grey) or a warning (asked about once, when chosen).

import { Alert } from "react-native";
import type { FallbackOption } from "../models/fallback-profile";
import { t } from "../strings";
import type { CheckResult } from "./check";
import type { ModeOffer } from "./modes";

/** `again`: a comparison with the CPU failed, and the user wants another one first. */
export type RiskAnswer = "anyway" | "again" | null;

export function askRisk(title: string, warning: string, recheck = false): Promise<RiskAnswer> {
  return new Promise((resolve) => Alert.alert(title, t("risk.body", { warning }), [
    { text: t("risk.cancel"), style: "cancel", onPress: () => resolve(null) },
    ...(recheck ? [{ text: t("risk.again"), onPress: () => resolve("again") }] : []),
    { text: t("risk.anyway"), onPress: () => resolve("anyway") },
  ], { cancelable: true, onDismiss: () => resolve(null) }));
}

/** What stands against a mode after its comparison with the CPU. */
export function checkWarning(check: CheckResult | null | undefined): string | null {
  if (!check || check.verdict === "passed") return null;
  if (check.accepted) return t("compute.unchecked");
  return check.verdict === "ended" ? t("compute.failed.ended") : t("compute.failed.check", { agreed: check.agreed, places: check.places });
}

export function withCheck(offers: readonly ModeOffer[], mode: ModeOffer["mode"], check: CheckResult | null | undefined): ModeOffer[] {
  const warning = checkWarning(check);
  return offers.map((o) => (warning && o.mode === mode && o.reason === null ? { ...o, warning, recheck: true } : o));
}

/** Before a chat or the list of fallbacks takes a model in a mode. False: the user went back. */
export async function confirmOption(option: Pick<FallbackOption, "selection" | "risk">): Promise<boolean> {
  if (!option.risk) return true;
  const { model, computeUnit } = option.selection;
  if (!(await askRisk(model.displayName, option.risk))) return false;
  const { acceptCheck } = require("./accept") as typeof import("./accept");
  await acceptCheck(model, computeUnit);
  return true;
}
