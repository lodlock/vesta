/**
 * The headless JS task behind the lock-screen surface (registered in index.ts as
 * `LodnarbLockedAssist`; started by LodnarbLockAssist.kt). Runs in the app's own React runtime
 * with no Activity of ours mounted — MainActivity is never started for a locked turn.
 *
 * Boot is deliberately minimal: the language and the provider-handoff device observers (so a
 * handoff held here is re-evaluated when LODNARB next comes to the foreground). No conversation
 * is restored, no model is loaded up front, no keep-alive service is started: the turn loads a
 * model only if it reaches the model, exactly as the assistant overlay does.
 */

import { getConfig } from "../storage/database";
import { useChatStore } from "../store/chat-store";
import { installHandoffDeviceObservers } from "../frontier-handoff/service";
import { readHandoffDeviceState } from "../native/provider-handoff";
import { openChatStopsSpeech } from "../assist/speech-policy";
import { speak, stopSpeaking } from "../native/speech";
import { claimLockedTurn, presentLockedOutcome } from "../native/lock-assist";
import { LOCK_OVERRIDES_KEY, parseLockOverrides } from "./policy";
import { runLockedAction, runLockedTurn, type LockedAction, type LockedTurnPorts } from "./locked-turn";
import { requestConversationOpen, writeLockedTurn } from "./continuation";

const ACTIONS: readonly LockedAction[] = ["confirm", "cancel", "reveal", "dismiss", "open_chat"];

async function settingOn(key: string): Promise<boolean> {
  try {
    return (await getConfig(key)) !== "false"; // both assistant settings default ON
  } catch {
    return true;
  }
}

export function deviceLockedTurnPorts(): LockedTurnPorts {
  return {
    claim: claimLockedTurn,
    present: presentLockedOutcome,
    keyguard: async () => (await readHandoffDeviceState()).keyguard,
    overrides: async () => parseLockOverrides(await getConfig(LOCK_OVERRIDES_KEY)),
    language: () => useChatStore.getState().language,
    speechEnabled: () => settingOn("assist_speak"),
    speak: async (text, lang) => {
      await speak(text, lang);
    },
    stopSpeaking,
    openChatStopsSpeech,
    autoModel: () => settingOn("assist_auto_model"),
    ensureModelLoaded: () => useChatStore.getState().ensureModelLoaded(),
    now: () => Date.now(),
    writeTurn: writeLockedTurn,
    openConversation: requestConversationOpen,
  };
}

let booted: Promise<void> | null = null;

function boot(): Promise<void> {
  booted ??= (async () => {
    installHandoffDeviceObservers(() => useChatStore.getState().language);
    try {
      const lang = await getConfig("language");
      if (lang === "it" || lang === "en") useChatStore.setState({ language: lang });
    } catch {
      // The default language.
    }
  })();
  return booted;
}

export interface LockedAssistTaskData {
  invocationId?: number;
  text?: string;
  action?: string;
}

export async function lockedAssistTask(data: LockedAssistTaskData): Promise<void> {
  const id = Number(data?.invocationId) || 0;
  if (!id) return;
  await boot();
  const ports = deviceLockedTurnPorts();
  if (typeof data.action === "string") {
    if ((ACTIONS as readonly string[]).includes(data.action)) {
      await runLockedAction(id, data.action as LockedAction, ports);
    }
    return;
  }
  if (typeof data.text === "string" && data.text.trim()) await runLockedTurn(data.text, id, ports);
}
