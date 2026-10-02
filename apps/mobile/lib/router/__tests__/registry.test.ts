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
} from "../registry";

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
