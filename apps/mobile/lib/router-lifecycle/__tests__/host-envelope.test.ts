// The compatibility envelope THIS BUILD actually reports, asserted end to end.
//
// Every other test in this area supplies a host fixture, which is right for
// testing the screen: a fixture can be made older, newer, or deliberately
// broken, and the assertions are then about `compat.ts` rather than about
// whatever this APK happens to be. But it means nothing asserts the one thing a
// release decision rests on —
//
//     would the artifact we are about to deploy pass, on the build we are about
//     to deploy it with?
//
// A manifest is written against numbers someone read out of the source tree. If
// `app.json` moves, if the admission policy version moves, if a tool
// description is reworded, the manifest keeps declaring what was true when it
// was written and the refusal arrives on a device. So this file builds the REAL
// host — this build's own version, this build's constants, this build's
// canonical tool surface — and screens a manifest shaped like the one being
// deployed.
//
// It is also the executable form of the envelope table in
// `docs/router-model-contract.md`: when a field here changes, a release
// manifest has to change with it, and the test says which one.
//
// THE WHOLE ENVELOPE NOW PASSES, AND EVERY FIELD IS PINNED AS A LITERAL.
//
// `lib/router/registry.ts` carries r2e2's exact canonical system prompt, so this
// build can state `systemPromptSha256` and the full manifest screen admits the
// release. Each field is asserted against a written-out value as well as against
// the constant it comes from: the constant check catches a host that drifted, and
// the literal catches BOTH sides drifting together, which is what happens when a
// field is renamed or recomputed and the manifest is regenerated to match without
// anyone deciding to change the contract.

import { ROUTER_ADMISSION_POLICY_VERSION } from "../../guards/admission-policy";
import { LODNARB_APP_VERSION } from "../../build/app-version";
import { sha256Utf8 } from "../../crypto/sha256";
import { ROUTER_CONTEXT_TEMPLATE_VERSION } from "../../router/context-template";
import { ROUTER_POLICY, ROUTER_POLICY_VERSION } from "../../router/policy";
import {
  ROUTER_PROTOCOL_VERSION,
  SUPPORTED_ROUTER_MANIFEST_VERSIONS,
  SUPPORTED_TOOL_SCHEMA_VERSIONS,
} from "../../router/protocol";
import { routerEngineRuntimeVersion, routerEngineSystemPrompt } from "../../router/registry";
import {
  checkCompatibilityAxes,
  checkManifestCompatibility,
  type RouterCompatResult,
} from "../../router-model/compat";
import { validateRouterManifest } from "../../router-model/manifest";
import { manifestDocV2 } from "../../router-model/__tests__/fixtures";
import { hostedRouterEngines, routerHostForThisBuild } from "../host";
import { canonicalRouterToolSurface } from "../tool-surface";
import type { RouterModelManifest } from "../../router-model/types";

/** The engine the experimental deployment path targets. */
const ENGINE = "functiongemma";

/**
 * The host as a device with that engine hosted would assemble it.
 *
 * Nothing is passed that this build could state itself: the version comes from
 * `app.json`, the engine version from the registry's Maven pin, and the
 * inference identity from naming the engine. The only input is which engines
 * `:router` reports — a device fact, and here the case being deployed.
 */
const thisBuild = () =>
  routerHostForThisBuild({
    vestaVersion: LODNARB_APP_VERSION,
    engines: hostedRouterEngines([ENGINE]),
    inference: { engine: ENGINE },
  });

/**
 * A parsed v2 manifest shaped like the r2e2 release, through the real validator.
 *
 * The inference contract defaults to THIS BUILD's own identity rather than the
 * shared fixture's placeholders, because that is what a real release manifest
 * carries: the digests are computed from the bytes the model was measured on, and
 * those are the bytes this build now supplies. A test that left the placeholders
 * in would refuse on the contract every time and could never demonstrate a pass.
 *
 * `options.contract` still overrides, which is how the one-byte-difference case
 * below declares a digest that is deliberately wrong.
 */
function parsed(options: Parameters<typeof manifestDocV2>[0] = {}): RouterModelManifest {
  const identity = thisBuild().inferenceIdentity;
  const result = validateRouterManifest(
    manifestDocV2({
      engine: ENGINE,
      ...options,
      contract: {
        systemPromptSha256: identity.systemPromptSha256!,
        toolSurfaceSha256: identity.toolSurfaceSha256!,
        routerPolicyVersion: identity.routerPolicyVersion,
        contextTemplateVersion: identity.contextTemplateVersion,
        ...options.contract,
      },
    }),
  );
  if (!result.ok) throw new Error(`fixture manifest is invalid: ${JSON.stringify(result.problems)}`);
  return result.manifest;
}

const reason = (result: RouterCompatResult): string =>
  result.ok ? "ok" : result.reason;

describe("the envelope this build reports", () => {
  it("reports the app version app.json declares", () => {
    expect(thisBuild().vestaVersion).toBe(LODNARB_APP_VERSION);
    // The floor the experimental deployment path requires. Stated as a literal
    // on purpose: this is the number a manifest's `minVestaVersion` was written
    // against, so a build that fell below it must fail here rather than on a
    // device.
    expect(LODNARB_APP_VERSION).toBe("0.4.0");
  });

  it("speaks router protocol 3", () => {
    expect(thisBuild().routerProtocolVersion).toBe(3);
    expect(ROUTER_PROTOCOL_VERSION).toBe(3);
  });

  it("dispatches tool schema v2, and reads manifest envelopes v1 and v2", () => {
    const host = thisBuild();
    expect(host.toolSchemaVersions).toEqual([2]);
    expect(host.toolSchemaVersions).toEqual([...SUPPORTED_TOOL_SCHEMA_VERSIONS]);
    expect(host.supportedManifestVersions).toEqual([1, 2]);
    expect(host.supportedManifestVersions).toEqual([...SUPPORTED_ROUTER_MANIFEST_VERSIONS]);
  });

  // 2 since G23 (D-A4): grounding reads compact and "oh" clocks. A manifest declaring 1 is
  // still satisfied; the comparison is `>=`.
  it("enforces admission policy v2", () => {
    expect(thisBuild().routerAdmissionPolicyVersion).toBe(2);
    expect(ROUTER_ADMISSION_POLICY_VERSION).toBe(2);
  });

  it("reports the LiteRT-LM runtime version with its prerelease suffix", () => {
    // `0.9.0-beta` orders BELOW `0.9.0`. Dropping the suffix would make this
    // build appear to satisfy a floor of the final release, which it does not.
    expect(thisBuild().engines).toEqual([{ name: ENGINE, version: "0.9.0-beta" }]);
    expect(routerEngineRuntimeVersion(ENGINE)).toBe("0.9.0-beta");
  });

  it("states the canonical English tool surface's digest", () => {
    // The published value in docs/router-model/tool-surface/tool-surface-v2.manifest.json,
    // which is what a release manifest copies. Both halves matter: the digest is
    // of this build's real surface, and it is the number the training repository
    // was handed.
    expect(thisBuild().inferenceIdentity.toolSurfaceSha256).toBe(
      sha256Utf8(canonicalRouterToolSurface()),
    );
    expect(thisBuild().inferenceIdentity.toolSurfaceSha256).toBe(
      "cf704be0b57fb1a2c6ca36ec709ec8e4eb98908de9ca993b616d2747fb25c748",
    );
  });

  it("states router policy v1 and time-context template v1", () => {
    const identity = thisBuild().inferenceIdentity;
    expect(identity.routerPolicyVersion).toBe(1);
    expect(identity.contextTemplateVersion).toBe(1);
    expect(identity.routerPolicyVersion).toBe(ROUTER_POLICY_VERSION);
    expect(identity.contextTemplateVersion).toBe(ROUTER_CONTEXT_TEMPLATE_VERSION);
  });

  it("states r2e2's system prompt digest", () => {
    // The axis that was the last host-side blocker. The literal is the digest
    // `vesta-router` release 0.1.0-exp.1 declares, agreed by its manifest, its
    // provenance record, the r2 build record and the evaluation run of the
    // released artifact.
    expect(routerEngineSystemPrompt(ENGINE)).not.toBeNull();
    expect(thisBuild().inferenceIdentity.systemPromptSha256).toBe(
      "c7ec5d64074622786004e404a6192b572e9cb28a4a6ef59b8195794f36939c4c",
    );
  });

  it("still states no prompt for the engine with no deployable model", () => {
    // Asserted here as well as in the registry's own tests, because this is the
    // file a release reads: a prompt appearing for Needle would mean an artifact
    // was admitted against bytes no Needle model was measured on.
    expect(routerEngineSystemPrompt("needle")).toBeNull();
    expect(
      routerHostForThisBuild({
        vestaVersion: LODNARB_APP_VERSION,
        engines: hostedRouterEngines(["needle"]),
        inference: { engine: "needle" },
      }).inferenceIdentity.systemPromptSha256,
    ).toBeNull();
  });
});

describe("the app-version axis, on the real build", () => {
  it("satisfies a manifest requiring 0.4.0", () => {
    expect(reason(checkCompatibilityAxes(parsed({ minVestaVersion: "0.4.0" }).compatibility, thisBuild()))).toBe(
      "ok",
    );
  });

  it("still satisfies the 0.3.0 floor the current router manifests declare", () => {
    expect(reason(checkCompatibilityAxes(parsed({ minVestaVersion: "0.3.0" }).compatibility, thisBuild()))).toBe(
      "ok",
    );
  });

  it("still satisfies the older floor the legacy manifests declare", () => {
    // `>=`, not equality: raising the app version must not orphan artifacts that
    // asked for less.
    expect(reason(checkCompatibilityAxes(parsed({ minVestaVersion: "0.2.0" }).compatibility, thisBuild()))).toBe(
      "ok",
    );
  });

  it.each(["0.4.1", "0.5.0", "1.0.0"])("refuses a manifest requiring %s", (min) => {
    // The direction that must keep working. A host that satisfied every floor
    // would satisfy `minVestaVersion` by accident rather than by comparison.
    const result = checkCompatibilityAxes(parsed({ minVestaVersion: min }).compatibility, thisBuild());
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe("vesta-too-old");
    expect(result.ok === false && result.message).toContain(min);
    expect(result.ok === false && result.message).toContain(LODNARB_APP_VERSION);
  });

  it("refuses a manifest that caps LODNARB below this build", () => {
    const manifest = parsed();
    const capped = {
      ...manifest,
      compatibility: { ...manifest.compatibility, maxVestaVersion: "0.2.9" },
    };
    expect(reason(checkCompatibilityAxes(capped.compatibility, thisBuild()))).toBe("vesta-too-new");
  });
});

describe("the whole screen, on the real build", () => {
  it("passes every axis", () => {
    expect(reason(checkCompatibilityAxes(parsed({ minVestaVersion: "0.3.0" }).compatibility, thisBuild()))).toBe(
      "ok",
    );
  });

  it("ADMITS an r2e2-shaped manifest end to end", () => {
    // The whole point of the pass. Status, engine, engine version, the four
    // version axes and both digests, in one answer.
    expect(
      checkManifestCompatibility(parsed({ minVestaVersion: "0.3.0" }), thisBuild()),
    ).toEqual({ ok: true });
  });

  it("refuses when one byte of the declared prompt digest differs", () => {
    // Byte identity, demonstrated rather than asserted. Every version axis still
    // passes; only the digest moves, and the refusal names the field. This is the
    // check that catches a model served an instruction it was never measured on.
    const mine = thisBuild().inferenceIdentity.systemPromptSha256!;
    const offByOne = mine.slice(0, 63) + (mine.endsWith("c") ? "d" : "c");
    expect(offByOne).not.toBe(mine);

    const result = checkManifestCompatibility(
      parsed({ minVestaVersion: "0.3.0", contract: { systemPromptSha256: offByOne } }),
      thisBuild(),
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe("inference-contract-mismatch");
    expect(result.ok === false && result.field).toBe("systemPromptSha256");
  });

  it("refuses when one byte of ROUTER_POLICY would change", () => {
    // The same guarantee from the host's side: the prompt is composed from
    // `ROUTER_POLICY`, so editing the policy moves the digest and every artifact
    // built against the old bytes stops verifying. Asserted by digesting the
    // edited composition rather than by mutating a module.
    const edited =
      ROUTER_POLICY.replace("required argument", "needed argument") +
      "\n\nYou are a model that can do function calling with the following functions";
    expect(sha256Utf8(edited)).not.toBe(
      thisBuild().inferenceIdentity.systemPromptSha256,
    );
  });

  it("refuses an artifact for an engine this host does not report", () => {
    // Not a silent downgrade to the other lane: the refusal names the engine.
    const result = checkManifestCompatibility(
      parsed({ minVestaVersion: "0.3.0" }),
      routerHostForThisBuild({
        vestaVersion: LODNARB_APP_VERSION,
        engines: [],
        inference: { engine: ENGINE },
      }),
    );

    expect(result.ok === false && result.reason).toBe("engine-mismatch");
  });
});
