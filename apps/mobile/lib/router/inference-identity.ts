// What this build actually feeds a router engine, as four comparable values.
//
// THE GAP THIS CLOSES
//
// `compatibility.toolSchemaVersion` is a SEMANTIC version: v2 means "LODNARB's
// twelve production tools, as the registry declares them". It is a real
// compatibility dimension and it stays. What it cannot see is bytes. Reword one
// tool description, reorder `MVP_TOOLS`, adjust a parameter's `description`, or
// hand the engine the Italian surface instead of the English one, and:
//
//   - `toolSchemaVersion` does not move;
//   - every compatibility axis passes;
//   - the model is reading different input from the one it was measured on;
//   - nothing in its output says so. It just gets quietly worse at choosing a
//     tool, and the eval number on record no longer describes it.
//
// The same holds for the system prompt, which is not versioned at all — it has
// no default, it belongs to the model's contract, and a caller supplies it.
//
// So a v2 manifest states the four values it was built against and
// `compat.ts` compares them with what this function reports. Two are digests
// over bytes; two are version integers, and which is which is not arbitrary:
//
//   systemPromptSha256     HASHED. LODNARB composes the string, so the bytes exist
//                          here to hash. Canonical = trim-normalized.
//   toolSurfaceSha256      HASHED. `canonicalRouterToolSurface()` is the exact
//                          string `initRouter` receives — not a description of
//                          it, and not a per-language variant of it.
//   routerPolicyVersion    VERSIONED. `ROUTER_POLICY` is a block the prompt must
//                          CONTAIN, so its bytes are already inside the prompt
//                          digest; what the manifest needs separately is which
//                          revision of the grounding rules the model was taught.
//   contextTemplateVersion VERSIONED. The `[Time context: ...]` block is rendered
//                          by the HOST, in Kotlin. There are no bytes here to
//                          hash, and hashing a TypeScript re-implementation
//                          would pass while the host rendered something else.
//
// NULL IS A REFUSAL, NOT A PASS
//
// A digest is null when this build cannot state the thing: no system prompt was
// supplied, or the tool surface could not be serialized. `compat.ts` refuses on
// null, because a build that cannot say what it feeds the engine cannot
// establish that an artifact was measured on it. That is the same direction
// `engine-version-unknown` takes, and the same direction
// `lib/native/file-hash.ts` takes for a file it cannot hash.
//
// THERE IS ONE TOOL SURFACE, AND IT IS ENGLISH
//
// The English and Italian surfaces are different bytes with the same
// `toolSchemaVersion` (3713 and 3822 bytes), so a model evaluated on one and
// served the other is a real mismatch. The resolution is not to make the
// language an input here: it is that the inference path has no language at all.
// `canonicalRouterToolSurface()` is what the host sends on every turn, whatever
// the device's language, because that is what the deployed models were measured
// on. The user's own words are untouched. See
// `lib/router-lifecycle/tool-surface.ts`.
//
// THE SYSTEM PROMPT IS DIGESTED OVER CANONICAL BYTES
//
// `systemPromptSha256` is SHA-256 of the exact UTF-8 bytes LODNARB supplies to the
// engine, and the canonical prompt is required to be trim-normalized: non-empty,
// with no leading or trailing whitespace. Stated in LODNARB's own terms and
// deliberately NOT in terms of LiteRT-LM's or Jinja's template trimming — those
// are a runtime's rendering behaviour, they differ between runtimes and versions,
// and a digest defined by them would be a digest of something this build cannot
// reproduce.
//
// A non-canonical prompt is REFUSED rather than trimmed. Trimming it would make
// the bytes sent differ from the bytes a producer believed they sent, which is
// exactly what this digest exists to catch, and it would surface as a mismatch
// against the artifact instead of as the local mistake it is.

import { sha256Utf8 } from "../crypto/sha256";
import type { RouterInferenceIdentity } from "../router-model/types";
import { ROUTER_CONTEXT_TEMPLATE_VERSION } from "./context-template";
import { ROUTER_POLICY_VERSION } from "./policy";

/**
 * The prompt as the contract defines it, or null when it is not canonical.
 *
 * Canonical means: a non-empty string that equals its own `trim()`. Null for
 * anything else — including a string that is only whitespace, and including one
 * that would be fine after trimming.
 *
 * Returning the string rather than a boolean so a caller sends exactly what was
 * digested, with no opportunity to digest one value and transmit another.
 */
export function canonicalRouterSystemPrompt(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw !== raw.trim()) return null;
  return raw;
}

export interface InferenceIdentityInput {
  /**
   * The exact system prompt the host will hand the engine, trim-normalized.
   *
   * The same string `deviceRouterEngineLoader` is configured with. Null when
   * there is none yet — no LODNARB router model exists for either engine, so this
   * is the normal state today and it reports as unverifiable rather than as
   * matching. A non-canonical string is treated the same way as null: this build
   * cannot state a canonical prompt, so it cannot establish that an artifact was
   * measured on one.
   */
  systemPrompt: string | null;
  /**
   * The exact tool-surface bytes the host will hand the engine.
   *
   * `canonicalRouterToolSurface()`. Passed in rather than regenerated here so the
   * digest is of the string that is actually sent — regenerating it would digest
   * a second call to the same function and could not detect a caller that sent
   * something else.
   */
  toolSurfaceJson: string | null;
}

/**
 * The four values, for comparison against a v2 manifest's `inferenceContract`.
 *
 * Pure: no device, no database, no native module. The digest is computed in JS
 * (`lib/crypto/sha256.ts`) precisely so that this answer is identical on device,
 * in Jest and in the build-time tool-surface freeze test.
 */
export function routerInferenceIdentity(
  input: InferenceIdentityInput,
): RouterInferenceIdentity {
  const prompt = canonicalRouterSystemPrompt(input.systemPrompt);
  return {
    systemPromptSha256: prompt === null ? null : sha256Utf8(prompt),
    toolSurfaceSha256:
      typeof input.toolSurfaceJson === "string" && input.toolSurfaceJson.length > 0
        ? sha256Utf8(input.toolSurfaceJson)
        : null,
    routerPolicyVersion: ROUTER_POLICY_VERSION,
    contextTemplateVersion: ROUTER_CONTEXT_TEMPLATE_VERSION,
  };
}

/**
 * The identity of a build that has no router model configured yet.
 *
 * Both digests null, so every v2 artifact is refused as unverifiable. Exported
 * so a caller that genuinely has no prompt says so explicitly instead of
 * assembling `{ systemPrompt: null, toolSurfaceJson: null }` and leaving a
 * reader to work out whether that was deliberate.
 */
export function unconfiguredInferenceIdentity(): RouterInferenceIdentity {
  return routerInferenceIdentity({ systemPrompt: null, toolSurfaceJson: null });
}
