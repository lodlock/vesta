// The llama.cpp backend — the one that can always run.
//
// A thin adapter over lib/llm/llm-engine, which stays the implementation:
// nothing here re-does model loading, the generation lock, the KV session
// cache or the perf settings. The point is to give that runtime a name and a
// `supports()` answer so a second backend can exist beside it without either
// having to know about the other.
//
// It claims GGUF and nothing else. Portability is the reason this backend is
// the fallback: a .gguf carries no target, so if the file loads at all, it runs
// — on this phone, on a different SoC, on a device with no NPU whatsoever.

import { chosenControls } from "../sampling";
import {
  loadModel,
  unloadModel,
  generate,
  loadedBackendId,
  loadedSession,
  getModelInfo,
  getLastCompletion,
} from "../llm-engine";
import {
  cleanupReceipt,
  type BackendCleanupReceipt,
  type LoadedSessionIdentity,
} from "../cleanup-receipt";
import type {
  BackendDiagnostics,
  BackendGenerateOptions,
  BackendGenerateResult,
  BackendMessage,
  BackendModelRef,
  ModelBackend,
} from "./types";

export class LlamaCppBackend implements ModelBackend {
  readonly id = "llama.cpp";
  readonly displayName = "llama.cpp (CPU)";

  supports(model: BackendModelRef): boolean {
    return model.artifact === "gguf";
  }

  async load(model: BackendModelRef): Promise<void> {
    await loadModel(model.filePath, {
      contextSize: model.contextSize,
      gpuLayers: 0,
      chatTemplate: model.chatTemplate ?? undefined,
      // So the engine can name this session in the run record it files for
      // every generation on it. Without it a CPU turn is recorded under the
      // model's FILENAME rather than its display name — true, but not what the
      // other two lanes report.
      backendModel: model,
    });
  }

  /**
   * No `recordRun` here, unlike the other two backends.
   *
   * They own their generation: `llm-engine.generate` delegates to them and the
   * only place that knows a QAIRT turn happened is inside QAIRT. This one does
   * not — it forwards to `llm-engine.generate`, which drives llama.rn inline
   * and files the record itself, at the point of execution, for every caller.
   * Recording again here would file the same turn twice, the second time with
   * this wrapper's idea of the load cost instead of the session's.
   */
  async generate(
    messages: BackendMessage[],
    options: BackendGenerateOptions,
  ): Promise<BackendGenerateResult> {
    const result = await generate(messages, {
      purpose: options.purpose,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      // Forwarded only when the caller named one, so `DEFAULT_GENERATE` still
      // supplies the anti-loop default inside `generate`. Present for the same
      // reason the other two lanes carry it: the two option bags describing one
      // generation should not differ in which controls they can express.
      ...(options.penaltyRepeat !== undefined
        ? { penaltyRepeat: options.penaltyRepeat }
        : {}),
      ...chosenControls(options),
      ...(typeof options.enableThinking === "boolean"
        ? { enableThinking: options.enableThinking }
        : {}),
    });
    return {
      text: result.text,
      content: result.content,
      tokensPredicted: result.tokensPredicted,
      tokensPerSecond: result.timings.predictedPerSecond,
      tokensEvaluated: result.tokensEvaluated,
      stoppedByUser: result.stoppedByUser,
    };
  }

  /**
   * The engine releases every lane at once, so this returns THIS lane's receipt.
   *
   * `unloadModel()` is `releaseAll` under the engine lock: it tears down
   * whatever is loaded, which is at most one session, and hands back one
   * receipt per lane that was holding something. Picking this backend's own
   * receipt out of that is the honest answer to "did MY session go away" —
   * returning another lane's would attribute a GenieX teardown to llama.rn,
   * which is the same class of mistake as this backend's diagnostics reading
   * `isLoaded()` instead of `loadedBackendId()`.
   *
   * When nothing of this lane's was loaded there is no receipt to pick, and a
   * `nothing-loaded` one is synthesized rather than inventing a release.
   */
  async unload(): Promise<BackendCleanupReceipt> {
    const requestedAt = Date.now();
    const result = await unloadModel();
    const mine = result.receipts.find((r) => r.backend === "llama_cpp");
    return (
      mine ??
      cleanupReceipt({
        backend: "llama_cpp",
        session: null,
        requestedAt,
        completedAt: Date.now(),
        jsStateCleared: true,
        native: null,
        details: { lane: "llama_cpp", note: "No llama.rn session was loaded." },
      })
    );
  }

  loadedSession(): LoadedSessionIdentity | null {
    return loadedBackendId() === "llama_cpp" ? loadedSession() : null;
  }

  /**
   * What llama.rn itself is holding — not what the engine is holding.
   *
   * This read `isLoaded()`, which is true whenever ANY runtime has a session,
   * and `getModelInfo().path`, which is the engine's one current path whichever
   * lane set it. So while the GenieX lane held a Hexagon session, this backend
   * reported "loaded" against the GenieX model's own file, and a diagnostics
   * report showed two backends loaded with one model between them. It was the
   * line that made a genuine mis-restore look like the normal state, and it was
   * never a second session: llm-engine keeps one `LlamaContext` and one path,
   * and both are shared low-level state that only one lane at a time owns.
   *
   * `loadedBackendId()` names the owner, so these fields describe this backend
   * or say nothing at all. Diagnostics-only — nothing routes on this.
   */
  getDiagnostics(): BackendDiagnostics {
    const mine = loadedBackendId() === "llama_cpp";
    const info = getModelInfo();
    const stats = getLastCompletion();
    return {
      id: this.id,
      displayName: this.displayName,
      available: true, // bundled; there is no device on which it is missing
      loaded: mine,
      unavailableReason: null,
      details: {
        // Blank rather than the engine's path when another lane owns the
        // session: an empty value is dropped from the report, and a path here
        // is a claim that llama.rn has that file open.
        modelPath: mine ? (info.path ?? "") : "",
        // Likewise. The last completion is whoever's ran last, and attributing
        // a Hexagon turn's rate to the CPU backend is how a fast run gets
        // filed as a slow one.
        lastTokensPerSecond: mine ? (stats?.predictedPerSecond ?? 0) : 0,
      },
    };
  }
}
