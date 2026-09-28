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
import { ROUTER_ERRORS, explain } from "../router-spike/errors";
import { MVP_TOOLS } from "../tools/tool-registry";
import type { Language } from "../orchestrator/types";
import type { EngineStepResult, RouterEngineLoader } from "./ports";

/**
 * Tool schema v2, as the document the host declares to an engine.
 *
 * Derived from `MVP_TOOLS` rather than restated, for the reason
 * `lib/router/grounding.ts` gives at length: a table that restates the registry
 * eventually screens a tool surface that moved on. `general_chat` is included
 * because a router has to be able to classify a turn as conversation, and it is
 * the name Vesta's own prompt already uses for that.
 *
 * The LANGUAGE is a parameter because the registry carries two descriptions and
 * Vesta has been bilingual from day one. It is not a detail to default quietly:
 * the descriptions are what a router model reads to choose a tool, so declaring
 * the surface in one language and evaluating in the other measures a mismatch
 * nobody intended. `en` is the default because it is what tool schema v2 was
 * written in, not because Italian is secondary.
 */
export function toolSchemaV2Json(lang: Language = "en"): string {
  return JSON.stringify(
    MVP_TOOLS.map((tool) => ({
      name: tool.name,
      description: lang === "it" ? tool.description_it : tool.description_en,
      parameters: tool.parameters,
    })),
  );
}

function step(code: string, error: string | undefined): EngineStepResult {
  if (code === ROUTER_ERRORS.OK) return { ok: true };
  return { ok: false, error: error ?? explain(code) ?? code };
}

export interface DeviceLoaderConfig {
  /**
   * The router model's system instruction.
   *
   * Required, with no default. See the header: this belongs to the model's
   * contract, and no Vesta router model exists for either engine yet.
   */
  systemPrompt: string;
  /** The tool surface, as a JSON array. `toolSchemaV2Json()` produces this build's. */
  toolsJson?: string;
  /** Which language the derived tool surface is declared in. See `toolSchemaV2Json`. */
  lang?: Language;
}

export function deviceRouterEngineLoader(config: DeviceLoaderConfig): RouterEngineLoader {
  const toolsJson = config.toolsJson ?? toolSchemaV2Json(config.lang ?? "en");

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
      const envelope = await initRouter(engine, config.systemPrompt, toolsJson, null);
      return step(envelope.code, envelope.error);
    },
  };
}
