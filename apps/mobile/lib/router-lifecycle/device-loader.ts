// The engine port, on a device: the `:router` transport, and nothing else.
//
// WHAT THIS DOES NOT DECIDE
//
// It does not choose a system prompt and it does not invent a tool surface.
// Neither is this module's to pick: the prompt a router model expects is part of
// the MODEL's contract, not the lifecycle's.
//
// It no longer takes the prompt from its CALLER either, which is a change worth
// being explicit about. The prompt is now a per-engine fact in
// `lib/router/registry.ts`, read here through `routerEngineSystemPrompt(engine)`
// — the same table the host digests for
// `inferenceContract.systemPromptSha256`, so the bytes sent and the bytes
// declared cannot be two different strings. FunctionGemma carries the r2e2
// release's prompt; Needle's is `null`, because no LODNARB Needle model has shipped,
// and `init` then refuses before calling the engine rather than inventing
// something to send. A default
// WRITTEN HERE would still be wrong for the reason it always was — it would
// become the de-facto contract, chosen by whoever edited this file rather than
// by whoever trained the model — so this file still writes none; it reads one.
//
// `DeviceLoaderConfig.systemPrompt` survives as an explicit OVERRIDE for the
// developer spike screen and for the tests that assert the byte-identity
// mechanism with real bytes while the registry carries none. Production omits
// it. `__tests__/canonical-inference-input.test.ts` asserts that omitting it
// reads the registry.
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
import { routerEngineSystemPrompt } from "../router/registry";
import { ROUTER_ERRORS, explain } from "../router-spike/errors";
import { canonicalRouterToolSurface } from "./tool-surface";
import type { EngineStepResult, RouterEngineLoader } from "./ports";

function step(code: string, error: string | undefined): EngineStepResult {
  if (code === ROUTER_ERRORS.OK) return { ok: true };
  return { ok: false, error: error ?? explain(code) ?? code };
}

export interface DeviceLoaderConfig {
  /**
   * An explicit system instruction, overriding the registry's for every engine.
   *
   * **Omit it in production.** Omitted, `init` reads
   * `routerEngineSystemPrompt(engine)` — the canonical bytes for the engine
   * being initialized, which is what the host digests. It is here for the
   * developer spike screen, which drives a non-deployable artifact, and for the
   * tests that have to prove the digest-and-send path with real bytes while the
   * registry carries none.
   *
   * Trim-normalized either way, and refused rather than repaired when it is not.
   *
   * There is deliberately **no tool-surface and no language option**. Both used
   * to be here, and both were ways to send an engine something other than the
   * bytes it was measured on - a `toolsJson` override, or a `lang` that produced
   * the Italian surface for an Italian turn. The surface is now
   * `canonicalRouterToolSurface()`, with no argument to get wrong.
   */
  systemPrompt?: string;
}

export function deviceRouterEngineLoader(
  config: DeviceLoaderConfig = {},
): RouterEngineLoader {
  const toolsJson = canonicalRouterToolSurface();
  // Always a FOREIGN mutation to a prepared session (Phase 2A). The router session
  // coordinator no longer loads through this port: it prepares with host-control
  // v1's single `prepareSession` (`session-device.ts`). Activation and the
  // developer paths that use this loader therefore invalidate a prepared session,
  // both through this runtime's foreign-mutation count and through the host's
  // generation.
  const origin = "other" as const;

  return {
    async restart(): Promise<void> {
      // The kill is best-effort and the rebind is not. A host that was never
      // bound cannot be killed, and that is not a failure of the restart - the
      // postcondition is "nothing is resident", which is already true.
      await killRouter(origin).catch(() => undefined);
      const bound = await bindRouter(origin);
      if (bound.code !== ROUTER_ERRORS.OK) {
        throw new Error(bound.error ?? explain(bound.code) ?? bound.code);
      }
    },

    async load(engine: string, artifactPath: string): Promise<EngineStepResult> {
      const envelope = await loadRouterModel(engine, artifactPath, origin);
      return step(envelope.code, envelope.error);
    },

    async init(engine: string): Promise<EngineStepResult> {
      // Refused, not repaired. A prompt with stray leading or trailing
      // whitespace is not the canonical prompt, and sending a silently trimmed
      // version would mean the digest the producer computed and the bytes this
      // build sent describe different strings - reported later as an artifact
      // mismatch rather than as the local mistake it is.
      //
      // The registry is consulted per ENGINE and only when no override was
      // given, so the bytes this sends are the bytes `host.ts` digested for
      // that engine. A build that carries none says so here instead of
      // initializing the engine with an instruction no manifest declares.
      const declared = config.systemPrompt ?? routerEngineSystemPrompt(engine);
      if (declared === null) {
        return {
          ok: false,
          error:
            `this build carries no canonical router system prompt for ${engine}, so there is ` +
            "nothing to initialize it with",
        };
      }
      const prompt = canonicalRouterSystemPrompt(declared);
      if (prompt === null) {
        return {
          ok: false,
          error:
            "the router system prompt is not canonical: it must be non-empty and carry no " +
            "leading or trailing whitespace",
        };
      }
      const envelope = await initRouter(engine, prompt, toolsJson, null, origin);
      return step(envelope.code, envelope.error);
    },
  };
}
