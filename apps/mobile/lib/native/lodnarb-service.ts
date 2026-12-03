// LODNARB Service — TypeScript bridge to the Android foreground service.
// Keeps the app process alive so Android doesn't kill the LLM while in background.

import { NativeModules, Platform } from "react-native";

const { LodnarbServiceModule } = NativeModules;

const isAvailable =
  Platform.OS === "android" && !!LodnarbServiceModule;

export async function startLodnarbService(): Promise<void> {
  if (!isAvailable) return;
  await LodnarbServiceModule.startService();
}

export async function stopLodnarbService(): Promise<void> {
  if (!isAvailable) return;
  await LodnarbServiceModule.stopService();
}

export async function updateServiceNotification(
  status: string,
): Promise<void> {
  if (!isAvailable) return;
  await LodnarbServiceModule.updateNotification(status);
}
