// Manifest v2: the envelope, the engines that may use it, and byte identity.
//
// WHAT THIS GUARDS THAT NO VERSION NUMBER CAN
//
// `toolSchemaVersion: 2` means "LODNARB's twelve production tools". It is a real
// compatibility dimension and it stays. What it cannot see is bytes. Reword one
// tool description, reorder `MVP_TOOLS`, hand the engine the Italian surface
// instead of the English one, or ship a model trained against a different system
// prompt, and:
//
//   - every version axis passes;
//   - the model reads different input from the one it was measured on;
//   - nothing in its output says so.
//
// So a v2 manifest states the four values it was built against and the host
// states what it actually supplies. Two are digests over bytes LODNARB composes;
// two are contracts LODNARB states but cannot hash — the policy block, whose bytes
// are already inside the prompt digest, and the temporal template, which the
// Kotlin host renders.
//
// THE DIGESTS ARE REAL THROUGHOUT. The fixtures hash actual strings with the
// actual function, so a match passes because the bytes agree rather than because
// two hand-typed hex literals happened to be copied correctly — and a mismatch
// can be produced by changing a string rather than by inventing a hash.

import { sha256Utf8 } from "../../crypto/sha256";
import { ROUTER_CONTEXT_TEMPLATE_VERSION } from "../../router/context-template";
import {
  routerInferenceIdentity,
  unconfiguredInferenceIdentity,
} from "../../router/inference-identity";
import { ROUTER_POLICY_VERSION } from "../../router/policy";
import { SUPPORTED_ROUTER_MANIFEST_VERSIONS } from "../../router/protocol";
import { checkInferenceContract, checkManifestCompatibility } from "../compat";
import { SUPPORTED_MANIFEST_VERSIONS, validateRouterManifest } from "../manifest";
import type { RouterInferenceContract } from "../types";
import {
  FIXTURE_CONTRACT,
  FIXTURE_IDENTITY,
  FIXTURE_SYSTEM_PROMPT,
  FIXTURE_TOOL_SURFACE,
  host,
  hostV2,
  manifest,
  manifestDoc,
  manifestDocV2,
  manifestV2,
} from "./fixtures";

const reason = (result: { ok: boolean } & Record<string, unknown>): string =>
  result.ok ? "ok" : String(result.reason);
const field = (result: { ok: boolean } & Record<string, unknown>): string | undefined =>
  result.ok ? undefined : (result.field as string | undefined);

describe("one manifest-version list", () => {
  it("is the same array the validator and the host both use", () => {
    // Two independent lists could disagree in both directions: a document the
    // validator reads and the compatibility screen refuses as
    // `manifest-unsupported`, or the reverse. Adding v2 to one of them would
    // have been exactly that bug.
    expect(SUPPORTED_MANIFEST_VERSIONS).toBe(SUPPORTED_ROUTER_MANIFEST_VERSIONS);
    expect([...SUPPORTED_MANIFEST_VERSIONS]).toEqual([1, 2]);
  });
});

describe("which engine may use which envelope", () => {
  it("accepts legacy v1 Needle", () => {
    expect(validateRouterManifest(manifestDoc()).ok).toBe(true);
  });

  it("accepts v2 Needle", () => {
    expect(validateRouterManifest(manifestDocV2({ engine: "needle" })).ok).toBe(true);
  });

  it("accepts v2 FunctionGemma", () => {
    expect(validateRouterManifest(manifestDocV2({ engine: "functiongemma" })).ok).toBe(true);
  });

  it("refuses v1 FunctionGemma as the wrong ENVELOPE", () => {
    // There is no legacy FunctionGemma artifact, so a v1 document for it was
    // never issued and cannot have been evaluated behind either of the two
    // things v2 carries. Refused as a version problem rather than admitted as a
    // manifest with two missing blocks.
    const doc = manifestDocV2({ engine: "functiongemma" });
    const result = validateRouterManifest({
      ...doc,
      manifestVersion: 1,
      compatibility: (() => {
        const c = { ...(doc.compatibility as Record<string, unknown>) };
        delete c.minRouterAdmissionPolicyVersion;
        return c;
      })(),
      inferenceContract: undefined,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.field)).toContain("manifestVersion");
  });

  it.each([
    ["needle3", "a backend id, not an engine"],
    ["gemma", "a family, not this engine"],
    ["functionGemma", "the right engine, wrong case"],
    ["", "empty"],
  ])("refuses an unknown engine %p at VALIDATION, not later", (engine) => {
    // This used to be deferred to `compat.ts`, which conflated two facts:
    // whether a BUILD hosts an engine (a compatibility question) and whether a
    // STRING is an engine this contract defines (a property of the document).
    // Deferring it also silently disabled the extension rule, because there was
    // no expected extension to compare against.
    const doc = manifestDocV2();
    const result = validateRouterManifest({
      ...doc,
      runtime: { ...(doc.runtime as Record<string, unknown>), engine },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.field)).toContain(
      engine === "" ? "runtime.engine" : "runtime.engine",
    );
  });

  it.each([
    ["needle", ".cact", ".litertlm"],
    ["functiongemma", ".litertlm", ".cact"],
  ] as const)("requires %s to ship %s and refuses %s", (engine, right, wrong) => {
    const doc = manifestDocV2({ engine });
    const artifact = doc.artifact as Record<string, unknown>;
    expect(String(artifact.filename).endsWith(right)).toBe(true);

    const result = validateRouterManifest({
      ...doc,
      artifact: { ...artifact, filename: `vesta-router-1.0.0${wrong}` },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.field)).toContain("artifact.filename");
  });
});

describe("the contract is required by v2 and forbidden in v1", () => {
  it("refuses a v2 manifest with no contract", () => {
    const doc = manifestDocV2();
    delete doc.inferenceContract;

    const result = validateRouterManifest(doc);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.field)).toContain("inferenceContract");
  });

  it("refuses a v1 manifest that carries one", () => {
    // Half-checked identity is indistinguishable from unchecked identity, so the
    // version decides whether there is a contract and there is no third state.
    const result = validateRouterManifest({
      ...manifestDoc(),
      inferenceContract: FIXTURE_CONTRACT,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.field)).toContain("inferenceContract");
  });

  it("refuses a v1 manifest carrying one at the compatibility screen too", () => {
    const result = checkInferenceContract(
      { ...manifest(), inferenceContract: FIXTURE_CONTRACT },
      host(),
    );
    expect(reason(result)).toBe("inference-contract-missing");
  });

  it("admits a legacy v1 manifest with no contract", () => {
    expect(checkInferenceContract(manifest(), host())).toEqual({ ok: true });
  });

  it.each([
    ["systemPromptSha256", "not-hex"],
    ["systemPromptSha256", "ABCDEF".repeat(10) + "abcd"],
    ["toolSurfaceSha256", "deadbeef"],
    ["routerPolicyVersion", 0],
    ["routerPolicyVersion", "1"],
    ["contextTemplateVersion", 1.5],
    ["contextTemplateVersion", null],
  ])("refuses a malformed %s", (key, value) => {
    const doc = manifestDocV2();
    const result = validateRouterManifest({
      ...doc,
      inferenceContract: { ...(doc.inferenceContract as object), [key]: value },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.field)).toContain(`inferenceContract.${key}`);
  });
});

describe("match and mismatch, per field", () => {
  it("admits a model built against exactly what this build supplies", () => {
    expect(checkInferenceContract(manifestV2(), host())).toEqual({ ok: true });
    // Through the whole screen, so the v2 manifest really is activatable rather
    // than merely passing the one check this file is about. `hostV2` speaks
    // protocol 3, which a current release must declare.
    expect(checkManifestCompatibility(manifestV2(), hostV2())).toEqual({ ok: true });
    expect(checkManifestCompatibility(manifestV2({ engine: "needle" }), hostV2())).toEqual({
      ok: true,
    });
  });

  it("refuses a system prompt digest that is not this build's", () => {
    // Produced by hashing a DIFFERENT prompt, not by typing a different hash:
    // this is the shape of the real failure — a model trained against an earlier
    // instruction.
    const otherPrompt = `${FIXTURE_SYSTEM_PROMPT} Always answer in JSON.`;
    const result = checkInferenceContract(
      manifestV2({ contract: { systemPromptSha256: sha256Utf8(otherPrompt) } }),
      host(),
    );

    expect(reason(result)).toBe("inference-contract-mismatch");
    expect(field(result)).toBe("systemPromptSha256");
    expect(result.ok === false && result.message).toContain(sha256Utf8(otherPrompt));
  });

  it("refuses a tool surface digest that is not this build's", () => {
    // The case `toolSchemaVersion` cannot see: same version, one reworded
    // description.
    const reworded = FIXTURE_TOOL_SURFACE.replace("Start a timer", "Start a countdown");
    expect(reworded).not.toBe(FIXTURE_TOOL_SURFACE);

    const result = checkInferenceContract(
      manifestV2({ contract: { toolSurfaceSha256: sha256Utf8(reworded) } }),
      host(),
    );

    expect(reason(result)).toBe("inference-contract-mismatch");
    expect(field(result)).toBe("toolSurfaceSha256");
  });

  it("refuses a router policy version that is not this build's", () => {
    const result = checkInferenceContract(
      manifestV2({ contract: { routerPolicyVersion: ROUTER_POLICY_VERSION + 1 } }),
      host(),
    );

    expect(reason(result)).toBe("inference-contract-mismatch");
    expect(field(result)).toBe("routerPolicyVersion");
  });

  it("refuses a context template version that is not this build's", () => {
    const result = checkInferenceContract(
      manifestV2({ contract: { contextTemplateVersion: ROUTER_CONTEXT_TEMPLATE_VERSION + 1 } }),
      host(),
    );

    expect(reason(result)).toBe("inference-contract-mismatch");
    expect(field(result)).toBe("contextTemplateVersion");
  });

  it("reports the VERSION mismatches ahead of the digests", () => {
    // A model taught a different grounding policy or shown a different temporal
    // block is a more fundamental mismatch than a reworded tool description, and
    // the version checks are never unverifiable. A manifest wrong about both
    // should send the reader to the more fundamental one.
    const result = checkInferenceContract(
      manifestV2({
        contract: {
          routerPolicyVersion: ROUTER_POLICY_VERSION + 1,
          systemPromptSha256: sha256Utf8("something else"),
        },
      }),
      host(),
    );

    expect(field(result)).toBe("routerPolicyVersion");
  });

  it("checks it only after every version axis has passed", () => {
    // Byte identity is the last question, so a model that is wrong about the
    // protocol is not reported as a prompt mismatch it also happens to have.
    const result = checkManifestCompatibility(
      manifestV2({ contract: { systemPromptSha256: sha256Utf8("x") } }),
      hostV2({ routerProtocolVersion: 42 }),
    );
    expect(reason(result)).toBe("protocol-unsupported");
  });
});

describe("a build that cannot state its own input", () => {
  it.each(["systemPromptSha256", "toolSurfaceSha256"] as const)(
    "refuses as UNVERIFIABLE when %s is null",
    (missing) => {
      // A different answer from a mismatch, and the difference is the fix: a
      // mismatch means the artifact was built against something else, this means
      // nothing can be established either way. Blaming the artifact for the host
      // being unconfigured would send the reader to re-issue a manifest.
      const result = checkInferenceContract(
        manifestV2(),
        host({ inferenceIdentity: { ...FIXTURE_IDENTITY, [missing]: null } }),
      );

      expect(reason(result)).toBe("inference-contract-unverifiable");
      expect(field(result)).toBe(missing);
    },
  );

  it("is the state of a build with no router model configured", () => {
    // Today's normal state: there is no LODNARB router model for either engine, so
    // `deviceRouterEngineLoader` has no system prompt and both digests are null.
    const identity = unconfiguredInferenceIdentity();
    expect(identity.systemPromptSha256).toBeNull();
    expect(identity.toolSurfaceSha256).toBeNull();
    // The versions are always stateable — they are this build's constants.
    expect(identity.routerPolicyVersion).toBe(ROUTER_POLICY_VERSION);
    expect(identity.contextTemplateVersion).toBe(ROUTER_CONTEXT_TEMPLATE_VERSION);

    expect(reason(checkInferenceContract(manifestV2(), host({ inferenceIdentity: identity })))).toBe(
      "inference-contract-unverifiable",
    );
  });

  it("treats an empty string as nothing stated, not as a digest of nothing", () => {
    // `sha256Utf8("")` is a real, well-known digest. Hashing an absent prompt
    // into it would make "no prompt" look like a stateable value, and a manifest
    // could then be issued to match it.
    const identity = routerInferenceIdentity({ systemPrompt: "", toolSurfaceJson: "" });
    expect(identity.systemPromptSha256).toBeNull();
    expect(identity.toolSurfaceSha256).toBeNull();
  });
});

describe("the identity is computed from the bytes", () => {
  it("digests the exact strings it is given", () => {
    const identity = routerInferenceIdentity({
      systemPrompt: FIXTURE_SYSTEM_PROMPT,
      toolSurfaceJson: FIXTURE_TOOL_SURFACE,
    });

    expect(identity.systemPromptSha256).toBe(sha256Utf8(FIXTURE_SYSTEM_PROMPT));
    expect(identity.toolSurfaceSha256).toBe(sha256Utf8(FIXTURE_TOOL_SURFACE));
  });

  it("notices a single character, including trailing whitespace", () => {
    const a = routerInferenceIdentity({ systemPrompt: "prompt", toolSurfaceJson: "[]" });
    const b = routerInferenceIdentity({ systemPrompt: "prompt ", toolSurfaceJson: "[]" });
    expect(a.systemPromptSha256).not.toBe(b.systemPromptSha256);
  });

  it("distinguishes the English and Italian tool surfaces", () => {
    // Same `toolSchemaVersion`, different bytes. A model evaluated on one and
    // served the other is a real mismatch, and this is where it is visible.
    const en = routerInferenceIdentity({
      systemPrompt: "p",
      toolSurfaceJson: '[{"description":"Start a timer"}]',
    });
    const it = routerInferenceIdentity({
      systemPrompt: "p",
      toolSurfaceJson: '[{"description":"Avvia un timer"}]',
    });
    expect(en.toolSurfaceSha256).not.toBe(it.toolSurfaceSha256);
  });

  it("produces digests in the form a manifest declares them", () => {
    for (const digest of [FIXTURE_IDENTITY.systemPromptSha256, FIXTURE_IDENTITY.toolSurfaceSha256]) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("is what a manifest fixture declares, so a match is not a coincidence", () => {
    const contract: RouterInferenceContract = (manifestDocV2().inferenceContract as RouterInferenceContract);
    expect(contract).toEqual(FIXTURE_CONTRACT);
  });
});
