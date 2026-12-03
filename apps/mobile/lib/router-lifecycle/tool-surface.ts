// The tool surface a router engine is declared, and the fact that there is only
// one of it.
//
// WHY THIS IS ITS OWN MODULE
//
// It used to live in `device-loader.ts`, next to the native `initRouter` call.
// Two things need it now and only one of them may touch native code: the loader,
// which sends the bytes, and `host.ts`, which digests them for the inference
// contract. A serializer over `lib/tools/tool-registry.ts` has no business
// importing the `:router` transport, so it moved out rather than dragging native
// modules into host assembly.
//
// THE CANONICAL SURFACE IS ENGLISH, ALWAYS
//
// This is the part worth being explicit about, because the obvious-looking
// behaviour is wrong.
//
// LODNARB is bilingual, and `MVP_TOOLS` carries an English and an Italian
// description for every tool. It is tempting to declare the surface in the
// user's language — the descriptions are what a model reads to choose a tool, so
// surely an Italian user should get Italian descriptions. That reasoning applies
// to a model trained on both. It does not apply to the model that exists.
//
// A router model is trained and evaluated against ONE tool surface, as exact
// bytes. FunctionGemma r2e2 was trained and evaluated against the canonical
// ENGLISH bytes. Serving it the Italian surface for an Italian turn would hand it
// 3822 bytes it has never seen in place of the 3713 it was measured on — same
// `toolSchemaVersion`, same tool names, different input — and the eval number on
// record would stop describing it, silently and only for Italian users. That is
// the hardest class of regression to notice, because it is correct-looking,
// language-conditional, and invisible in the output.
//
// So:
//
//   ROUTER PROTOCOL LOCALIZATION IS NOT UI LOCALIZATION.
//
//   The user's words reach the engine in the user's own language, unmodified —
//   that is `RouterRequest.text` and nothing here changes it. The TOOL
//   DECLARATIONS are protocol, they are pinned to the model's training bytes,
//   and they do not vary with the device's language. LODNARB's own chat prompt,
//   its UI and its confirmation messages remain localized; they are a different
//   contract with a different reader.
//
// If a future router model is trained on the Italian surface, that is a new
// surface, a new digest and a new `inferenceContract` — not a per-turn switch.
// The mechanism for it already exists and is the manifest.
//
// `toolSchemaV2Json(lang)` KEEPS its language parameter, for one reason: the
// frozen artifacts under `docs/router-model/tool-surface/` are generated for both
// languages so the training repository can see what an Italian surface would be,
// and `__tests__/tool-surface-freeze.test.ts` regenerates both. Nothing on the
// inference path calls it with anything but `"en"`, and `canonicalRouterToolSurface()`
// is what that path uses so there is no language argument to get wrong.

import { MVP_TOOLS } from "../tools/tool-registry";
import type { Language } from "../orchestrator/types";

/**
 * The language the canonical router tool surface is declared in.
 *
 * `en`, because that is what the deployable router models were trained and
 * evaluated against — not because Italian is secondary. See the header.
 */
export const ROUTER_TOOL_SURFACE_LANGUAGE: Language = "en";

/**
 * Tool schema v2, as the document the host declares to an engine.
 *
 * Derived from `MVP_TOOLS` rather than restated, for the reason
 * `lib/router/grounding.ts` gives at length: a table that restates the registry
 * eventually screens a tool surface that moved on. `general_chat` is included
 * because a router has to be able to classify a turn as conversation, and it is
 * the name LODNARB's own prompt already uses for that.
 *
 * The LANGUAGE parameter exists so the freeze test can generate both published
 * artifacts. **It is not the inference path's entry point** — use
 * `canonicalRouterToolSurface()` there, which cannot be given a language.
 */
export function toolSchemaV2Json(lang: Language = ROUTER_TOOL_SURFACE_LANGUAGE): string {
  return JSON.stringify(
    MVP_TOOLS.map((tool) => ({
      name: tool.name,
      description: lang === "it" ? tool.description_it : tool.description_en,
      parameters: tool.parameters,
    })),
  );
}

/**
 * The exact bytes every router engine is declared with, on every turn.
 *
 * No parameters, deliberately. A function that took a language would be a
 * function a caller could get wrong, and the failure mode is an Italian turn
 * served a surface no deployed model was measured on.
 *
 * This is also the string whose digest a v2 manifest declares as
 * `inferenceContract.toolSurfaceSha256`, so `compat.ts` refuses an artifact built
 * against anything else.
 */
export function canonicalRouterToolSurface(): string {
  return toolSchemaV2Json(ROUTER_TOOL_SURFACE_LANGUAGE);
}
