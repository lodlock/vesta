import { sha256Utf8 } from "../crypto/sha256";
import type { NativeDeviceInfo } from "../native/system-actions";
import { knownScopeValue } from "./compute-evidence";

export function computeDeviceIdentity(info: NativeDeviceInfo | null): { deviceKey: string; deviceName: string } | null {
  if (!knownScopeValue(info?.evidenceDeviceId) || !knownScopeValue(info?.manufacturer) ||
      !knownScopeValue(info?.model)) return null;
  return { deviceKey: sha256Utf8(`lodnarb-compute-device-v1:${info.evidenceDeviceId}`),
    deviceName: [info.manufacturer, info.model].join(" ").trim() };
}
