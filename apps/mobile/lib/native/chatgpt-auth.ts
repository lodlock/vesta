// ChatGPT plan sign-in — TypeScript bridge to LodnarbChatGptAuthModule.
//
// Thin on purpose: the loopback listener, the host id file, the RS256 primitive and the
// Keystore-backed secret store live in Kotlin (`LodnarbChatGptAuthModule.kt`,
// `LodnarbOAuthCallbackServer.kt`, `LodnarbSecretStore.kt`); the flow lives in lib/chatgpt-plan.
// This file only carries values across, normalizes shapes, and reports a missing native module
// as unavailable rather than guessing. The module is read lazily per call so it stays
// unit-testable.
//
// Nothing that crosses here is logged. Secret JSON passes through `secretRead`/`secretWrite`
// only, on its way to or from the encrypted store.

import { NativeModules, Platform } from "react-native";

import type { SecretRead, SecretStorePort, SecretWrite } from "../chatgpt-plan/credentials";
import type { CallbackParams } from "../chatgpt-plan/authorize";
import type { CallbackWait, SignInNativePort } from "../chatgpt-plan/signin";

interface NativeModuleShape {
  getHostId(): Promise<string>;
  startCallbackListener(txId: string, expectedState: string, timeoutMs: number): Promise<{ port: number }>;
  awaitCallback(txId: string): Promise<{ status: string; params?: Record<string, string> | null }>;
  cancelCallbackListener(txId: string): Promise<void>;
  verifyRs256(n: string, e: string, signingInput: string, signature: string): Promise<boolean>;
  secretRead(ref: string): Promise<{ status: string; json?: string; generation?: number; reason?: string }>;
  secretWrite(ref: string, json: string, expectedGeneration: number): Promise<{ status: string; generation?: number; currentGeneration?: number; reason?: string }>;
  secretDelete(ref: string): Promise<void>;
}

function mod(): NativeModuleShape | null {
  if (Platform.OS !== "android") return null;
  return (NativeModules.LodnarbChatGptAuth as NativeModuleShape | undefined) ?? null;
}

function required(): NativeModuleShape {
  const m = mod();
  if (!m) throw new Error("ChatGPT sign-in is not available in this build");
  return m;
}

export function chatGptAuthAvailable(): boolean {
  const m = mod();
  return !!m && typeof m.startCallbackListener === "function" && typeof m.secretRead === "function";
}

const CALLBACK_KEYS: readonly (keyof CallbackParams)[] = ["code", "state", "client_id", "scope", "error", "error_description"];

export const nativeSignInPort: SignInNativePort = {
  getHostId: async () => required().getHostId(),
  startCallbackListener: async (txId, state, timeoutMs) => {
    const r = await required().startCallbackListener(txId, state, timeoutMs);
    if (!r || typeof r.port !== "number") throw new Error("Listener did not report a port");
    return { port: r.port };
  },
  awaitCallback: async (txId): Promise<CallbackWait> => {
    const r = await required().awaitCallback(txId);
    if (r?.status === "callback") {
      const params: Record<string, string> = {};
      for (const k of CALLBACK_KEYS) {
        const v = r.params?.[k];
        if (typeof v === "string") params[k] = v;
      }
      return { status: "callback", params };
    }
    const s = r?.status;
    return { status: s === "timeout" || s === "cancelled" || s === "superseded" ? s : "unknown_transaction" };
  },
  cancelCallbackListener: async (txId) => required().cancelCallbackListener(txId),
};

export async function nativeVerifyRs256(n: string, e: string, signingInput: string, signature: string): Promise<boolean> {
  return (await required().verifyRs256(n, e, signingInput, signature)) === true;
}

export const nativeSecretStore: SecretStorePort = {
  async read(ref): Promise<SecretRead> {
    const r = await required().secretRead(ref);
    if (r?.status === "ok" && typeof r.json === "string" && typeof r.generation === "number") {
      return { status: "ok", json: r.json, generation: r.generation };
    }
    if (r?.status === "missing") return { status: "missing" };
    return {
      status: "unreadable",
      reason: typeof r?.reason === "string" ? r.reason : "unknown",
      generation: typeof r?.generation === "number" ? r.generation : null,
    };
  },
  async write(ref, json, expectedGeneration): Promise<SecretWrite> {
    const r = await required().secretWrite(ref, json, expectedGeneration);
    if (r?.status === "ok" && typeof r.generation === "number") return { status: "ok", generation: r.generation };
    if (r?.status === "conflict") {
      return { status: "conflict", currentGeneration: typeof r.currentGeneration === "number" ? r.currentGeneration : null };
    }
    return { status: "error", reason: typeof r?.reason === "string" ? r.reason : "unknown" };
  },
  delete: async (ref) => required().secretDelete(ref),
};
