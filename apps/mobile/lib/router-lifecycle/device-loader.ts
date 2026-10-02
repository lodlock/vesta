// The engine port, on a device: the `:router` transport, and nothing else.
//
// WHAT THIS DOES NOT DECIDE
//
// It does not choose a system prompt and it does not invent a tool surface. Both
// are supplied by the caller, and that is a deliberate refusal rather than an
// omission: the prompt a router model expects is part of the MODEL's contract,
// not the lifecycle's, and no Vesta router model exists yet for either engine. A
// default written here would become the de-facto contract by the time one did,
// chosen by whoever wrote this file rather than by whoever trains the model.
//
// What it does supply is the SERIALIZATION of tool schema v2, because that is a
// fact about this build's dispatcher (`lib/tools/tool-registry.ts`) and not a
// choice - the same surface `lib/router/grounding.ts` screens against, rendered
// in the flat `{name, description, parameters}` form the host already takes.
// `./tool-surface.ts` owns it, there is exactly one of it, and it is ENGLISH on
// every turn whatever the device's language: a router model is trained and
// evaluated against one surface as exact bytes, and serving an Italian turn a
// different surface would quietly invalidate the eval result for Italian users
// only. See that file's header. The user's own words are untouched and reach the
// engine in whatever language they were spoken.
//
// THE PROMPT IS CHECKED, NOT TRIMMED
//
// `init` refuses a system prompt that is not trim-normalized rather than
// trimming it. Trimming would make the bytes sent differ from the bytes the
// producer believed they sent, which is precisely what
// `inferenceContract.systemPromptSha256` exists to catch - and it would catch it
// as a mismatch against the artifact rather than as the local mistake it is.
//
// RESTART IS KILL-AND-RESPAWN
//
// Needle has no unload, so process death is the unload primitive - verified on
// device by the spike. `killRouter()` unbinds and kills; the next call rebinds
// and Android respawns the service. FunctionGemma's engine IS closeable, but the
// port is one method for both because the lifecycle's guarantee must not depend
// on which engine happens to be selected.
//
// EVERY FAILURE IS A VALUE
//
// `load` and `init` resolve with `{ok: false, error}` rather than throwing, and
// the error is the HOST's own message - `needle_load returned -3`, `the LiteRT-LM
// engine could not open ...`. A runtime diagnostic, never a completion: raw model
// output stays in the host's debug record (`docs/router-backends.md` §4), and the
// lifecycle surfaces are read by people and pasted into bug reports.

import {
  bindRouter,
  initRouter,
  killRouter,
  loadRouterModel,
} from "../native/router-spike";
import { canonicalRouterSystemPrompt } from "../router/inference-identity";
import { ROUTER_ERRORS, explain } from "../router-spike/errors";
import { canonicalRouterToolSurface } from "./tool-surface";
import type { EngineStepResult, RouterEngineLoader } from "./ports";

function step(code: string, error: string | undefined): EngineStepResult {
  if (code === ROUTER_ERRORS.OK) return { ok: true };
  return { ok: false, error: error ?? explain(code) ?? code };
}

export interface DeviceLoaderConfig {
  /**
   * The router model's system instruction, trim-normalized.
   *
   * Required, with no default. See the header: this belongs to the model's
   * contract, and no Vesta router model exists for either engine yet.
   *
   * There is deliberately **no tool-surface and no language option**. Both used
   * to be here, and both were ways to send an engine something other than the
   * bytes it was measured on - a `toolsJson` override, or a `lang` that produced
   * the Italian surface for an Italian turn. The surface is now
   * `canonicalRouterToolSurface()`, with no argument to get wrong.
   */
  systemPrompt: string;
}

export function deviceRouterEngineLoader(config: DeviceLoaderConfig): RouterEngineLoader {
  const toolsJson = canonicalRouterToolSurface();

  return {
    async restart(): Promise<void> {
      // The kill is best-effort and the rebind is not. A host that was never
      // bound cannot be killed, and that is not a failure of the restart - the
      // postcondition is "nothing is resident", which is already true.
      await killRouter().catch(() => undefined);
      const bound = await bindRouter();
      if (bound.code !== ROUTER_ERRORS.OK) {
        throw new Error(bound.error ?? explain(bound.code) ?? bound.code);
      }
    },

    async load(engine: string, artifactPath: string): Promise<EngineStepResult> {
      const envelope = await loadRouterModel(engine, artifactPath);
      return step(envelope.code, envelope.error);
    },

    async init(engine: string): Promise<EngineStepResult> {
      // Refused, not repaired. A prompt with stray leading or trailing
      // whitespace is not the canonical prompt, and sending a silently trimmed
      // version would mean the digest the producer computed and the bytes this
      // build sent describe different strings - reported later as an artifact
      // mismatch rather than as the local mistake it is.
      const prompt = canonicalRouterSystemPrompt(config.systemPrompt);
      if (prompt === null) {
        return {
          ok: false,
          error:
            "the router system prompt is not canonical: it must be non-empty and carry no " +
            "leading or trailing whitespace",
        };
      }
      const envelope = await initRouter(engine, prompt, toolsJson, null);
      return step(envelope.code, envelope.error);
    },
  };
}
