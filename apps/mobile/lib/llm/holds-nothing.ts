// Whether a load that failed left nothing behind, so that another model may be loaded after it.

import { bigMoeNative } from "../native/bigmoe";
import { settledFreeBytes } from "../bigmoe/memory";
import type { ModelBackendId } from "../models/types";
import type { LoadedSessionIdentity } from "./cleanup-receipt";
import { cleanupReceipt, type BackendCleanupReceipt } from "./cleanup-receipt";

/**
 * The NPU engine is a process of its own: when it has ended, it holds nothing. llama.cpp gives no
 * model when its start fails, and the engine has let go of one that failed its check. GenieX cannot
 * tell, so the answer for it is no.
 */
export async function holdsNothing(backend: ModelBackendId): Promise<boolean> {
  const { loadedSession, isLoaded } = require("./llm-engine") as typeof import("./llm-engine");
  if (loadedSession() || isLoaded()) return false;
  if (backend === "llama_cpp") return true;
  return backend === "bigmoe" && processEnded();
}

async function processEnded(): Promise<boolean> {
  const native = bigMoeNative();
  const status = await native?.status().catch(() => null);
  if (!native || !status || status.running) return false;
  const { freeMemory } = require("../context/device") as typeof import("../context/device");
  await settledFreeBytes({ free: freeMemory, delay: (ms) => native.delay(ms) }).catch(() => null);
  return true;
}

/** The receipt for a session whose process ended by itself, or null while that is not certain. */
export async function endedReceipt(session: LoadedSessionIdentity): Promise<BackendCleanupReceipt | null> {
  if (session.backend !== "bigmoe") return null;
  const requestedAt = Date.now();
  if (!(await holdsNothing("bigmoe"))) return null;
  return cleanupReceipt({
    backend: "bigmoe", session, requestedAt, completedAt: Date.now(), jsStateCleared: true,
    native: {
      attempted: true, proof: "native-ownership", ownershipEmpty: true,
      steps: [{ step: "engine process: ended by itself", ok: true, detail: null }],
      errorCode: null, errorMessage: null, details: {},
    },
    details: { lane: "bigmoe" },
  });
}
