// Whether an experimental backend is available — and what it must never do when
// it is not.
//
// The question has two halves that were never joined: `RouterBackend.probe` knows
// about the runtime and nothing about models, and `screenForActivation` knows
// about a model and nothing about whether its engine is hosted. Either alone
// answers "available" wrongly in one direction, so `routerBackendReadiness` is
// the conjunction and these tests pin both the conjunction and the thing that
// matters more than any individual answer:
//
//     an unavailable FunctionGemma is reported as an unavailable FunctionGemma.
//
// Never as Needle, never as a different model, never by quietly relaxing an
// axis. That is the same rule the routing lane follows and the same one the NPU
// inference lane follows — a result attributed to an engine that did not produce
// it is worse than a refusal — and it is what keeps "explicitly selected
// FunctionGemma" meaningful.

import { ROUTER_ADMISSION_POLICY_VERSION } from "../../guards/admission-policy";
import { sha256Utf8 } from "../../crypto/sha256";
import { canonicalRouterToolSurface } from "../tool-surface";
import { routerBackendDescriptor, DEFAULT_ROUTER_BACKEND } from "../../router/registry";
import { validateRouterManifest } from "../../router-model/manifest";
import type { InstalledRouterModel, RouterHost } from "../../router-model/types";
import type { RouterBackendAvailability, RouterBackendId } from "../../router/types";
import { describeReadiness, routerBackendReadiness } from "../availability";
import { routerHostForThisBuild } from "../host";
import { SUPPORTED_MANIFEST_VERSIONS } from "../../router-model/manifest";
import {
  DIGEST_GEMMA,
  DIGEST_NEEDLE,
  FIXTURE_IDENTITY,
  host,
  manifestDoc,
} from "./fixtures";

const RUNNING: RouterBackendAvailability = { available: true, reason: null };
const ABSENT: RouterBackendAvailability = {
  available: false,
  reason: "the router host does not host functiongemma; it reports needle",
};

/** An installed, verified model for one engine, built from the real validator. */
function installed(
  engine: "needle" | "functiongemma",
  options: Parameters<typeof manifestDoc>[0] = {},
  overrides: Partial<InstalledRouterModel> = {},
): InstalledRouterModel {
  // Through `validateRouterManifest` rather than cast, so a fixture that the real
  // parser would refuse cannot quietly become the basis of an availability claim.
  const parsed = validateRouterManifest(manifestDoc({ engine, ...options }));
  if (!parsed.ok) throw new Error(`fixture manifest is invalid: ${JSON.stringify(parsed.problems)}`);
  return {
    manifest: parsed.manifest,
    source: "downloaded",
    filePath: `/files/router/models/needle/1.0.0/${parsed.manifest.artifact.filename}`,
    artifactState: "verified",
    provenLoadable: true,
    lastActivatedAt: "2026-10-02T08:00:00Z",
    lastLoadError: null,
    ...overrides,
  };
}

const ask = (
  backend: RouterBackendId,
  runtime: RouterBackendAvailability,
  active: InstalledRouterModel | null,
  hostOverrides: Partial<RouterHost> = {},
) => routerBackendReadiness({ backend, runtime, active, host: host(hostOverrides) });

describe("everything true — the only way to be available", () => {
  it("reports FunctionGemma available with a verified, compatible model", () => {
    const readiness = ask("functiongemma", RUNNING, installed("functiongemma"));

    expect(readiness).toMatchObject({
      backend: "functiongemma",
      engine: "functiongemma",
      available: true,
      code: null,
      reason: null,
      compatRefusal: null,
      modelVersion: "1.0.0",
      modelStatus: "stable",
      modelAdmissionPolicyVersion: ROUTER_ADMISSION_POLICY_VERSION,
    });
  });

  it("labels it experimental even when it is available", () => {
    // Availability is not promotion. A working experimental lane is still one the
    // user had to opt into, and every surface that reports readiness says so.
    expect(ask("functiongemma", RUNNING, installed("functiongemma")).experimental).toBe(true);
    expect(ask("needle3", RUNNING, installed("needle")).experimental).toBe(false);
  });
});

describe("the runtime half", () => {
  it("reports the runtime problem rather than a model problem", () => {
    // Order matters for the person reading it: a model complaint for what is a
    // build problem sends them looking for the wrong fix.
    const readiness = ask("functiongemma", ABSENT, installed("functiongemma"));

    expect(readiness.available).toBe(false);
    expect(readiness.code).toBe("runtime-unavailable");
    expect(readiness.reason).toContain("does not host functiongemma");
    expect(readiness.compatRefusal).toBeNull();
  });

  it("keeps the probe's own sentence instead of restating it generically", () => {
    expect(ask("functiongemma", ABSENT, null).reason).toBe(ABSENT.reason);
  });

  it("refuses a backend id this build does not have, and calls it experimental", () => {
    const readiness = routerBackendReadiness({
      backend: "needle4" as RouterBackendId,
      runtime: RUNNING,
      active: null,
      host: host(),
    });

    expect(readiness).toMatchObject({
      available: false,
      code: "unknown-backend",
      engine: null,
      // A backend this build cannot describe is not part of the shipped path.
      experimental: true,
    });
  });
});

describe("the model half", () => {
  it("is unavailable with a hosted runtime and nothing active", () => {
    const readiness = ask("functiongemma", RUNNING, null);

    expect(readiness.available).toBe(false);
    expect(readiness.code).toBe("no-model-installed");
    expect(readiness.modelVersion).toBeNull();
  });

  it.each(["incomplete", "unverified", "quarantined"] as const)(
    "refuses a %s artifact",
    (artifactState) => {
      const readiness = ask(
        "functiongemma",
        RUNNING,
        installed("functiongemma", {}, { artifactState }),
      );

      expect(readiness.available).toBe(false);
      expect(readiness.code).toBe("artifact-not-verified");
      expect(readiness.compatRefusal).toBe("artifact-not-verified");
      // Still reported, so a developer screen can name the model it refused.
      expect(readiness.modelVersion).toBe("1.0.0");
    },
  );

  it("refuses a model filed under this engine whose manifest names another", () => {
    // `installRouterModel` makes this impossible, so reaching it means a store
    // written by something else — and the manifest wins, not the slot.
    const readiness = ask("functiongemma", RUNNING, installed("needle"));

    expect(readiness.available).toBe(false);
    expect(readiness.code).toBe("engine-mismatch");
    expect(readiness.reason).toContain("needle");
  });
});

describe("the admission policy axis, through readiness", () => {
  it("refuses a model evaluated behind protections this build does not provide", () => {
    const readiness = ask(
      "functiongemma",
      RUNNING,
      installed("functiongemma", { minRouterAdmissionPolicyVersion: 99 }),
    );

    expect(readiness.available).toBe(false);
    expect(readiness.code).toBe("incompatible");
    expect(readiness.compatRefusal).toBe("admission-policy-too-old");
    // The model's own claim is surfaced, so a reviewer sees the gap rather than
    // only that there was one.
    expect(readiness.modelAdmissionPolicyVersion).toBe(99);
  });

  it("reports a legacy v1 model that claims nothing as claiming nothing", () => {
    // Manifest v1 is the only envelope that may be silent about the admission
    // policy, and it is Needle-only. So this is the legacy allowance end to end:
    // the artifact in the field stays available, and its silence is REPORTED
    // rather than rendered as a number it never declared.
    const readiness = ask("needle3", RUNNING, installed("needle", { manifestVersion: 1 }));

    expect(readiness.available).toBe(true);
    expect(readiness.modelAdmissionPolicyVersion).toBeNull();
  });

  it("requires the field of a v2 model, so silence is not an option there", () => {
    // The bound on that allowance: a v2 document cannot be silent, so there is no
    // way to reach "available and claiming nothing" on the current envelope.
    expect(() => installed("functiongemma", { minRouterAdmissionPolicyVersion: 0 })).toThrow(
      /minRouterAdmissionPolicyVersion/,
    );
  });

  it("refuses an engine older than the model requires", () => {
    const readiness = ask("functiongemma", RUNNING, installed("functiongemma"), {
      engines: [
        { name: "needle", version: "3.0.0" },
        { name: "functiongemma", version: "0.1.0" },
      ],
    });

    expect(readiness.available).toBe(false);
    expect(readiness.compatRefusal).toBe("engine-too-old");
  });

  it("refuses a runtime that will not report its version", () => {
    const readiness = ask("functiongemma", RUNNING, installed("functiongemma"), {
      engines: [
        { name: "needle", version: "3.0.0" },
        { name: "functiongemma", version: null },
      ],
    });

    expect(readiness.available).toBe(false);
    expect(readiness.compatRefusal).toBe("engine-version-unknown");
  });
});

describe("no silent fallback, in either direction", () => {
  it.each([
    ["runtime absent", ABSENT, null],
    ["no model", RUNNING, null],
    ["policy too old", RUNNING, installed("functiongemma", { minRouterAdmissionPolicyVersion: 99 })],
    ["quarantined", RUNNING, installed("functiongemma", {}, { artifactState: "quarantined" })],
  ] as const)("answers about FunctionGemma when FunctionGemma is %s", (_label, runtime, active) => {
    const readiness = ask("functiongemma", runtime, active);

    expect(readiness.available).toBe(false);
    // The answer names the backend that was asked about and no other. There is
    // no parameter for a second backend and no branch that returns one.
    expect(readiness.backend).toBe("functiongemma");
    expect(readiness.engine).toBe("functiongemma");

    // Every STRUCTURAL field — the ones a caller branches on — is about this
    // backend. `reason` is excluded on purpose and is the one interesting
    // exception: a probe that says "the host hosts needle and not functiongemma"
    // is naming what IS there, which is the most useful sentence available, and
    // suppressing it to satisfy a blunt rule would cost a developer the fix.
    const { backend, engine, code, compatRefusal, modelVersion } = readiness;
    expect(JSON.stringify({ backend, engine, code, compatRefusal, modelVersion })).not.toContain(
      "needle",
    );
  });

  it("leaves Needle's readiness untouched by a broken FunctionGemma", () => {
    // Independence, asserted on one host: a missing or corrupt FunctionGemma
    // artifact must not cost the default backend its availability.
    const gemma = ask(
      "functiongemma",
      ABSENT,
      installed("functiongemma", {}, { artifactState: "quarantined" }),
    );
    const needle = ask("needle3", RUNNING, installed("needle"));

    expect(gemma.available).toBe(false);
    expect(needle.available).toBe(true);
    expect(needle.backend).toBe("needle3");
  });

  it("leaves FunctionGemma's readiness untouched by a broken Needle", () => {
    const needle = ask("needle3", RUNNING, installed("needle", {}, { artifactState: "quarantined" }));
    const gemma = ask("functiongemma", RUNNING, installed("functiongemma"));

    expect(needle.available).toBe(false);
    expect(gemma.available).toBe(true);
  });
});

describe("artifact format per engine", () => {
  it("accepts a .cact for needle and a .litertlm for functiongemma", () => {
    expect(installed("needle").manifest.artifact.filename).toMatch(/\.cact$/);
    expect(installed("functiongemma").manifest.artifact.filename).toMatch(/\.litertlm$/);
  });

  it.each([
    ["needle", "vesta-router-1.0.0.litertlm"],
    ["functiongemma", "vesta-router-1.0.0.cact"],
    ["needle", "vesta-router-1.0.0.gguf"],
  ] as const)("refuses the wrong extension for %s", (engine, filename) => {
    const doc = manifestDoc({ engine, sha256: engine === "needle" ? DIGEST_NEEDLE : DIGEST_GEMMA });
    const result = validateRouterManifest({
      ...doc,
      artifact: { ...(doc.artifact as Record<string, unknown>), filename },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "artifact.filename" })]),
    );
  });

  it("reads the expected extension off the registry rather than hard-coding one", () => {
    // The seam: a third engine is a table entry, not a change to the validator.
    expect(routerBackendDescriptor("needle3")?.artifactExtension).toBe(".cact");
    expect(routerBackendDescriptor("functiongemma")?.artifactExtension).toBe(".litertlm");
  });
});

describe("the default is unchanged, and the host carries this build's policy", () => {
  it("still defaults to Needle, which is not the experimental lane", () => {
    expect(DEFAULT_ROUTER_BACKEND).toBe("needle3");
    expect(routerBackendDescriptor(DEFAULT_ROUTER_BACKEND)?.experimental).toBe(false);
  });

  it("stamps the real policy version into the host it assembles", () => {
    // The one producer of a `RouterHost`. A host assembled at a call site is a
    // host that call site can get wrong, and this field is the easiest to omit.
    const built = routerHostForThisBuild({
      vestaVersion: "0.3.0",
      engines: [{ name: "functiongemma", version: "0.9.0-beta" }],
      // Neither half of the model input is a parameter. Naming the ENGINE is the
      // whole production shape: the prompt comes from `lib/router/registry.ts`
      // and the surface from this build's canonical English one, so there is no
      // way to hand it other bytes — per language or otherwise.
      inference: { engine: "functiongemma" },
    });

    expect(built.routerAdmissionPolicyVersion).toBe(ROUTER_ADMISSION_POLICY_VERSION);
    expect(built.engines).toEqual([{ name: "functiongemma", version: "0.9.0-beta" }]);
    // The engine's own canonical prompt, read from `lib/router/registry.ts`
    // rather than supplied. A builder that defaulted to something plausible
    // would admit a model built against input this build never sends; a builder
    // that took bytes would let a caller digest one prompt and send another.
    expect(built.inferenceIdentity.systemPromptSha256).toBe(
      "c7ec5d64074622786004e404a6192b572e9cb28a4a6ef59b8195794f36939c4c",
    );
    expect(built.inferenceIdentity.toolSurfaceSha256).toBe(
      sha256Utf8(canonicalRouterToolSurface()),
    );
    expect(built.inferenceIdentity.toolSurfaceSha256).not.toBe(
      FIXTURE_IDENTITY.toolSurfaceSha256,
    );
    // One manifest-version list, shared with the validator.
    expect(built.supportedManifestVersions).toEqual([...SUPPORTED_MANIFEST_VERSIONS]);
  });
});

describe("the one-line description", () => {
  it("names the backend, the model, the experimental flag and the axis", () => {
    const line = describeReadiness(
      ask("functiongemma", RUNNING, installed("functiongemma", { minRouterAdmissionPolicyVersion: 99 })),
    );

    expect(line).toContain("functiongemma");
    expect(line).toContain("1.0.0");
    expect(line).toContain("[experimental]");
    expect(line).toContain("admission-policy-too-old");
  });
});
