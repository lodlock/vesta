// The backend table, and the properties that make it a table rather than a list.

import {
  DEFAULT_ROUTER_BACKEND,
  ROUTER_BACKENDS,
  engineAllowsManifestVersion,
  isRouterBackendId,
  routerArtifactExtension,
  routerBackendDescriptor,
  routerBackendForEngine,
  routerBackendLabel,
  routerEngineRuntimeVersion,
  routerEngineSystemPrompt,
} from "../registry";
import { canonicalRouterSystemPrompt } from "../inference-identity";
import { sha256Utf8 } from "../../crypto/sha256";
import { ROUTER_POLICY } from "../policy";

describe("the table", () => {
  it("offers both backends", () => {
    expect(ROUTER_BACKENDS.map((b) => b.id)).toEqual(["needle3", "functiongemma"]);
  });

  it("gives every backend a distinct id, engine and extension", () => {
    // Two backends claiming one engine string would make `routerBackendForEngine`
    // answer with whichever was declared last, silently, and a manifest would be
    // hosted by a backend nobody chose.
    const ids = ROUTER_BACKENDS.map((b) => b.id);
    const engines = ROUTER_BACKENDS.map((b) => b.engine);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(engines).size).toBe(engines.length);
  });

  it("defaults to a backend that is in the table", () => {
    expect(isRouterBackendId(DEFAULT_ROUTER_BACKEND)).toBe(true);
  });
});

describe("the canonical system prompt", () => {
  // The bytes a deployed router model was trained and evaluated against, which a
  // v2 manifest declares the digest of. They live in this table because two
  // things have to agree about them — what `initRouter` receives
  // (`lib/router-lifecycle/device-loader.ts`) and what the host digests
  // (`lib/router-lifecycle/host.ts`) — and a second copy of model input is how
  // those two come to disagree with nothing in the output to say so.

  /**
   * The digest `vesta-router` release `0.1.0-exp.1` (r2e2) declares.
   *
   * Agreed by four independent records in that repository: the release manifest,
   * its `provenance.json`, the r2 build record's `serving` block, and the
   * evaluation run of the released artifact `34f6df0f0a88…`, which carries the
   * prompt bytes themselves. Written here as a literal on purpose — it is the
   * cross-repository pin, and a test that recomputed it from the same source it
   * is checking would assert nothing.
   */
  const R2E2_SYSTEM_PROMPT_SHA256 =
    "c7ec5d64074622786004e404a6192b572e9cb28a4a6ef59b8195794f36939c4c";

  it("supplies r2e2's exact bytes for FunctionGemma", () => {
    const prompt = routerEngineSystemPrompt("functiongemma");
    expect(prompt).not.toBeNull();
    expect(Buffer.byteLength(prompt!, "utf8")).toBe(694);
    expect(sha256Utf8(prompt!)).toBe(R2E2_SYSTEM_PROMPT_SHA256);
  });

  it("is the policy block plus the model's activation line, composed not pasted", () => {
    // The composition matters as much as the digest. A pasted 694-byte literal
    // would be a second copy of the grounding policy, free to drift from
    // `lib/router/policy.ts` — the block `lib/router/grounding.ts` actually
    // enforces — which would mean the model was told one thing and screened
    // against another.
    const prompt = routerEngineSystemPrompt("functiongemma")!;
    expect(prompt.startsWith(ROUTER_POLICY)).toBe(true);
    expect(prompt.slice(ROUTER_POLICY.length)).toBe(
      "\n\nYou are a model that can do function calling with the following functions",
    );
    // And the policy half is the real constant, byte for byte.
    expect(sha256Utf8(ROUTER_POLICY)).toBe(
      "66a474c330cb5321190b7825869065a8b76f9d526a4b26896ae096554f5a38d1",
    );
  });

  it("moves the digest if ROUTER_POLICY is ever edited", () => {
    // The consequence of composing, asserted so it reads as intended rather
    // than as an accident: editing the policy changes what the model is shown,
    // so every artifact built against the old bytes must stop verifying.
    const edited =
      ROUTER_POLICY.replace("required argument", "needed argument") +
      "\n\nYou are a model that can do function calling with the following functions";
    expect(sha256Utf8(edited)).not.toBe(R2E2_SYSTEM_PROMPT_SHA256);
  });

  it("gives Needle no prompt, because no Needle router model is deployable", () => {
    // Not an oversight and not symmetry for its own sake. That repository's only
    // Needle prompt is a 105-byte stand-in over four toy tools with no policy
    // block, so it would fail the two properties below if it were installed.
    expect(routerEngineSystemPrompt("needle")).toBeNull();
  });

  it("reports null for an engine this build does not carry", () => {
    // Indistinguishable from "carries no prompt" by this function alone, which
    // is the same shape `routerEngineRuntimeVersion` has: the distinction is
    // `routerBackendForEngine` returning null, and the two refusals it feeds —
    // `engine-mismatch` and `inference-contract-unverifiable` — are different.
    expect(routerEngineSystemPrompt("gemma")).toBeNull();
    expect(routerBackendForEngine("gemma")).toBeNull();
  });

  it.each(ROUTER_BACKENDS.map((backend) => [backend.id, backend] as const))(
    "requires any prompt declared for %s to be canonical and to contain ROUTER_POLICY",
    (_id, backend) => {
      // Two properties, both load-bearing. The bytes must be trim-normalized, or
      // the loader refuses them at `init` and the digest is null — a mistake that
      // would surface as the artifact's fault. And they must contain the
      // grounding policy verbatim, because a model told something different is
      // being trained to fail a screen it was never shown
      // (`lib/router/policy.ts`).
      if (backend.systemPrompt === null) return;
      expect(canonicalRouterSystemPrompt(backend.systemPrompt)).toBe(backend.systemPrompt);
      expect(backend.systemPrompt).toContain(ROUTER_POLICY);
    },
  );
});

describe("neither backend is described as the better one", () => {
  // Not a style rule. The two have never been benchmarked against each other, so
  // a label or a description that implied a ranking would be an unmeasured claim
  // shown to a user at the moment they are choosing.
  const FORBIDDEN = [
    "recommended",
    "best",
    "preferred",
    "faster",
    "better",
    "more accurate",
    "default",
  ];

  it.each(ROUTER_BACKENDS.map((b) => [b.id, b] as const))("%s", (_id, backend) => {
    const text = `${backend.label} ${backend.description}`.toLowerCase();
    for (const word of FORBIDDEN) {
      expect(text).not.toContain(word);
    }
  });
});

describe("ids", () => {
  it("recognises the ones it has", () => {
    expect(isRouterBackendId("needle3")).toBe(true);
    expect(isRouterBackendId("functiongemma")).toBe(true);
  });

  it("rejects an engine name used as an id", () => {
    // `needle` is an ENGINE; `needle3` is a backend. Accepting the engine name
    // here would make two different concepts interchangeable in a persisted value.
    expect(isRouterBackendId("needle")).toBe(false);
  });

  it("rejects anything that is not a known id", () => {
    expect(isRouterBackendId("")).toBe(false);
    expect(isRouterBackendId(null)).toBe(false);
    expect(isRouterBackendId(3)).toBe(false);
    expect(isRouterBackendId("Needle3")).toBe(false);
  });

  it("returns null for a descriptor it does not have, rather than a fallback", () => {
    // A build that no longer carries a backend must say so. Substituting another
    // backend's descriptor would route the user somewhere they did not pick.
    expect(routerBackendDescriptor("ggml-wishful")).toBeNull();
  });

  it("shows an unknown id rather than hiding it behind a label", () => {
    expect(routerBackendLabel("needle3")).toBe("Needle 3");
    expect(routerBackendLabel("ggml-wishful")).toBe("ggml-wishful");
  });
});

describe("the engine seam", () => {
  it("maps a manifest's engine to the backend that can host it", () => {
    expect(routerBackendForEngine("needle")?.id).toBe("needle3");
    expect(routerBackendForEngine("functiongemma")?.id).toBe("functiongemma");
  });

  it("claims no backend for an engine nothing hosts", () => {
    expect(routerBackendForEngine("llama.cpp")).toBeNull();
    expect(routerArtifactExtension("llama.cpp")).toBeNull();
  });

  it("derives the artifact extension from the engine", () => {
    expect(routerArtifactExtension("needle")).toBe(".cact");
    expect(routerArtifactExtension("functiongemma")).toBe(".litertlm");
  });

  it("names no model file", () => {
    // Extensions are formats. A filename would be a guess about an artifact this
    // app does not produce, and the filename is derived from version + engine.
    for (const backend of ROUTER_BACKENDS) {
      expect(backend.artifactExtension.startsWith(".")).toBe(true);
      expect(backend.artifactExtension).not.toMatch(/[a-z0-9_-]\./i);
    }
  });
});

describe("the engine facts the table now carries", () => {
  it("pins the LiteRT-LM version to the Gradle coordinate itself", () => {
    // Two copies of a version are how an APK comes to disagree with its own
    // compatibility screen: the plugin writes the `implementation` line that
    // decides what is linked, and the registry is what `compat.ts` compares a
    // manifest's `minEngineVersion` against. Read off disk rather than restated,
    // so bumping one without the other fails here instead of on device.
    const plugin = require("../../../plugins/with-needle-router.js") as {
      LITERTLM_VERSION: string;
    };
    expect(routerBackendDescriptor("functiongemma")?.runtimeVersion).toBe(
      plugin.LITERTLM_VERSION,
    );
    // The suffix is part of the version and must survive: `compareRuntimeVersions`
    // orders `0.9.0-beta` below `0.9.0`, so dropping it here would silently admit
    // an artifact that requires the final release.
    expect(plugin.LITERTLM_VERSION).toBe("0.9.0-beta");
  });

  it("says Needle's runtime version is unknown rather than inventing one", () => {
    // A vendored native drop with no version string anywhere in this repository.
    // Null is truthful and its consequence is deliberate: an artifact for this
    // engine refuses with `engine-version-unknown` until the host reports a
    // version. Inventing one would be the "probably current" assumption
    // `compat.ts` exists to refuse.
    expect(routerBackendDescriptor("needle3")?.runtimeVersion).toBeNull();
  });

  it("lets only Needle use the legacy v1 envelope", () => {
    // Manifest v1 predates the admission-policy floor and the inference
    // contract. Needle has artifacts in the field issued under it; FunctionGemma
    // has none, so there is no reason to accept one in an envelope that cannot
    // state what it was evaluated behind.
    expect(routerBackendDescriptor("needle3")?.manifestVersions).toEqual([1, 2]);
    expect(routerBackendDescriptor("functiongemma")?.manifestVersions).toEqual([2]);
  });

  it("answers the envelope question through the registry, not a hard-coded engine name", () => {
    expect(engineAllowsManifestVersion("needle", 1)).toBe(true);
    expect(engineAllowsManifestVersion("functiongemma", 1)).toBe(false);
    expect(engineAllowsManifestVersion("functiongemma", 2)).toBe(true);
    // Fail closed for an engine no backend claims — this must not be the thing
    // that lets an unknown engine through.
    expect(engineAllowsManifestVersion("gemma", 1)).toBe(false);
    expect(engineAllowsManifestVersion("gemma", 2)).toBe(false);
  });

  it("reports a runtime version only for an engine it carries", () => {
    expect(routerEngineRuntimeVersion("functiongemma")).toBe("0.9.0-beta");
    expect(routerEngineRuntimeVersion("needle")).toBeNull();
    // Indistinguishable from "no version" by this function alone, which is why
    // `engine-mismatch` is decided by `routerBackendForEngine` returning null.
    expect(routerEngineRuntimeVersion("nothing")).toBeNull();
    expect(routerBackendForEngine("nothing")).toBeNull();
  });

  it("marks exactly one lane experimental, and it is not the default", () => {
    const experimental = ROUTER_BACKENDS.filter((backend) => backend.experimental);
    expect(experimental.map((backend) => backend.id)).toEqual(["functiongemma"]);
    expect(routerBackendDescriptor(DEFAULT_ROUTER_BACKEND)?.experimental).toBe(false);
  });
});
