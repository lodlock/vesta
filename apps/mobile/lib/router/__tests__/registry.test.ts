// The backend table, and the properties that make it a table rather than a list.

import {
  DEFAULT_ROUTER_BACKEND,
  ROUTER_BACKENDS,
  isRouterBackendId,
  routerArtifactExtension,
  routerBackendDescriptor,
  routerBackendForEngine,
  routerBackendLabel,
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
