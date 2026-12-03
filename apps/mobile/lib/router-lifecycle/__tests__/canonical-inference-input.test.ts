// The two things a router engine is handed, and the fact that neither varies.
//
// These are the cross-repo details that were still open when the contract was
// otherwise settled, and both are the kind of thing that fails silently.
//
// 1. THE TOOL SURFACE IS ENGLISH ON EVERY TURN.
//
//    LODNARB is bilingual and `MVP_TOOLS` carries both descriptions, so declaring
//    the surface in the user's language looks obviously right. It is wrong for
//    the model that exists: FunctionGemma r2e2 was trained and evaluated against
//    the canonical ENGLISH bytes. Serving an Italian turn the Italian surface
//    would hand it 3822 bytes it has never seen in place of the 3713 it was
//    measured on — same `toolSchemaVersion`, same tool names — and the eval
//    number on record would stop describing it, for Italian users only.
//
//    So the assertions below are about the ABSENCE of a choice: there is no
//    language parameter on the inference path, the two surfaces are proven
//    different so the test is not vacuous, and the digest a manifest declares is
//    the digest of those exact English bytes.
//
//    The user's own words are untouched and reach the engine in whatever
//    language they were spoken — that is `RouterRequest.text`, and nothing here
//    goes near it. Router protocol localization is not UI localization.
//
// 2. THE SYSTEM PROMPT DIGEST IS OVER CANONICAL BYTES.
//
//    Defined in LODNARB's own terms: SHA-256 of the exact UTF-8 bytes supplied to
//    the engine, where canonical means non-empty and trim-normalized.
//    Deliberately NOT defined in terms of LiteRT-LM's or Jinja's template
//    trimming — a runtime's rendering behaviour differs between runtimes and
//    versions, and a digest defined by it is a digest of something this build
//    cannot reproduce.
//
//    A prompt with stray whitespace is REFUSED, not trimmed. Trimming would make
//    the bytes sent differ from the bytes a producer believed they sent, which is
//    exactly what the digest exists to catch — and it would surface as a mismatch
//    against the artifact rather than as the local mistake it is.

import { sha256Utf8 } from "../../crypto/sha256";
import {
  canonicalRouterSystemPrompt,
  routerInferenceIdentity,
} from "../../router/inference-identity";
import { ROUTER_POLICY } from "../../router/policy";
import { initRouter } from "../../native/router-spike";
import { ROUTER_ERRORS } from "../../router-spike/errors";
import { validateRouterManifest } from "../../router-model/manifest";
import { checkInferenceContract } from "../../router-model/compat";
import { deviceRouterEngineLoader } from "../device-loader";
import { routerEngineSystemPrompt } from "../../router/registry";
import { routerHostForThisBuild } from "../host";
import {
  ROUTER_TOOL_SURFACE_LANGUAGE,
  canonicalRouterToolSurface,
  toolSchemaV2Json,
} from "../tool-surface";
import { manifestDocV2 } from "../../router-model/__tests__/fixtures";
import type { RouterModelManifest } from "../../router-model/types";

jest.mock("../../native/router-spike", () => ({
  bindRouter: jest.fn(async () => ({ code: "OK" })),
  killRouter: jest.fn(async () => ({ code: "OK" })),
  loadRouterModel: jest.fn(async () => ({ code: "OK" })),
  initRouter: jest.fn(async () => ({ code: "OK" })),
}));

const mockInit = initRouter as jest.MockedFunction<typeof initRouter>;

/** A trim-normalized stand-in for a router model's instruction. */
const PROMPT = `You are LODNARB's router.\n\n${ROUTER_POLICY}`;

beforeEach(() => {
  jest.clearAllMocks();
  mockInit.mockResolvedValue({ code: ROUTER_ERRORS.OK } as never);
});

/** The `toolsJson` argument of the one `initRouter` call. */
const sentToolSurface = (): string => String(mockInit.mock.calls[0][2]);
/** The `systemPrompt` argument of the one `initRouter` call. */
const sentPrompt = (): string => String(mockInit.mock.calls[0][1]);

describe("there is exactly one tool surface, and it is English", () => {
  it("declares English as the canonical language", () => {
    expect(ROUTER_TOOL_SURFACE_LANGUAGE).toBe("en");
    expect(canonicalRouterToolSurface()).toBe(toolSchemaV2Json("en"));
  });

  it("is a different document from the Italian one — so the rest is not vacuous", () => {
    // If these ever became equal, every assertion in this file would pass while
    // checking nothing.
    const en = toolSchemaV2Json("en");
    const it = toolSchemaV2Json("it");
    expect(it).not.toBe(en);
    expect(sha256Utf8(it)).not.toBe(sha256Utf8(en));
    // Same tool names, different descriptions: the mismatch a version number
    // cannot see.
    const names = (json: string) => (JSON.parse(json) as { name: string }[]).map((t) => t.name);
    expect(names(it)).toEqual(names(en));
  });

  it("takes no language on the inference path", () => {
    // The structural half of the rule: `canonicalRouterToolSurface` has no
    // parameter, so there is nothing for a caller to get wrong. A function that
    // accepted a language would eventually be given one.
    expect(canonicalRouterToolSurface).toHaveLength(0);
  });
});

describe("an Italian turn initializes the engine with the same bytes", () => {
  it.each(["en", "it"] as const)("declares the canonical English surface for lang=%s", async (lang) => {
    // `DeviceLoaderConfig` carries no language, which is the point: there is no
    // argument that could make this differ. The parameterization asserts the
    // absence rather than a branch.
    void lang;
    const loader = deviceRouterEngineLoader({ systemPrompt: PROMPT });

    await loader.init("functiongemma");

    expect(mockInit).toHaveBeenCalledTimes(1);
    expect(sentToolSurface()).toBe(canonicalRouterToolSurface());
    expect(sentToolSurface()).not.toBe(toolSchemaV2Json("it"));
  });

  it("sends byte-identical surfaces across two inits", async () => {
    const loader = deviceRouterEngineLoader({ systemPrompt: PROMPT });

    await loader.init("needle");
    await loader.init("functiongemma");

    const [first, second] = mockInit.mock.calls.map((call) => String(call[2]));
    expect(first).toBe(second);
    expect(sha256Utf8(first)).toBe(sha256Utf8(canonicalRouterToolSurface()));
  });

  it("gives both engines the identical surface", async () => {
    // One renderer for every engine, the same rule protocol 3 applies to the
    // temporal block. A per-engine surface would make two eval runs
    // incomparable.
    const loader = deviceRouterEngineLoader({ systemPrompt: PROMPT });
    await loader.init("needle");
    await loader.init("functiongemma");
    expect(String(mockInit.mock.calls[0][2])).toBe(String(mockInit.mock.calls[1][2]));
  });
});

describe("the manifest digest is the digest of those exact bytes", () => {
  /** A v2 manifest declaring this build's real canonical surface. */
  const manifestForThisBuild = (): RouterModelManifest => {
    const doc = manifestDocV2({
      contract: { toolSurfaceSha256: sha256Utf8(canonicalRouterToolSurface()) },
    });
    const parsed = validateRouterManifest(doc);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
    return parsed.manifest;
  };

  it("admits a manifest whose digest is the canonical English surface", () => {
    const host = routerHostForThisBuild({
      vestaVersion: "0.3.0",
      engines: [{ name: "functiongemma", version: "0.9.0-beta" }],
      // The already-computed shape, because this section needs a host that can
      // state a real prompt while the registry carries none for either engine.
      // `routerHostForThisBuild` itself takes no bytes — see
      // `__tests__/availability.test.ts` for the `{ engine }` shape.
      inference: routerInferenceIdentity({
        systemPrompt: PROMPT,
        toolSurfaceJson: canonicalRouterToolSurface(),
      }),
    });

    // The host's digest is this build's real canonical surface, not a fixture
    // stand-in — which is what makes the Italian and reworded cases below mean
    // something.
    expect(host.inferenceIdentity.toolSurfaceSha256).toBe(
      sha256Utf8(canonicalRouterToolSurface()),
    );
    expect(
      checkInferenceContract(
        { ...manifestForThisBuild(), inferenceContract: {
          ...manifestForThisBuild().inferenceContract!,
          systemPromptSha256: sha256Utf8(PROMPT),
        } },
        host,
      ),
    ).toEqual({ ok: true });
  });

  it("refuses a manifest built against the ITALIAN surface", () => {
    // The regression this whole section exists for. Every version axis passes;
    // only the bytes disagree.
    const host = routerHostForThisBuild({
      vestaVersion: "0.3.0",
      engines: [{ name: "functiongemma", version: "0.9.0-beta" }],
      // The already-computed shape, because this section needs a host that can
      // state a real prompt while the registry carries none for either engine.
      // `routerHostForThisBuild` itself takes no bytes — see
      // `__tests__/availability.test.ts` for the `{ engine }` shape.
      inference: routerInferenceIdentity({
        systemPrompt: PROMPT,
        toolSurfaceJson: canonicalRouterToolSurface(),
      }),
    });
    const parsed = validateRouterManifest(
      manifestDocV2({
        contract: {
          toolSurfaceSha256: sha256Utf8(toolSchemaV2Json("it")),
          systemPromptSha256: sha256Utf8(PROMPT),
        },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = checkInferenceContract(parsed.manifest, host);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe("inference-contract-mismatch");
    expect(result.ok === false && result.field).toBe("toolSurfaceSha256");
  });

  it("refuses a manifest built against a CHANGED English surface", () => {
    // Not a language difference — a reworded description, which is what a
    // registry edit looks like. `toolSchemaVersion` would not move.
    const changed = canonicalRouterToolSurface().replace("timer", "countdown");
    expect(changed).not.toBe(canonicalRouterToolSurface());

    const host = routerHostForThisBuild({
      vestaVersion: "0.3.0",
      engines: [{ name: "functiongemma", version: "0.9.0-beta" }],
      // The already-computed shape, because this section needs a host that can
      // state a real prompt while the registry carries none for either engine.
      // `routerHostForThisBuild` itself takes no bytes — see
      // `__tests__/availability.test.ts` for the `{ engine }` shape.
      inference: routerInferenceIdentity({
        systemPrompt: PROMPT,
        toolSurfaceJson: canonicalRouterToolSurface(),
      }),
    });
    const parsed = validateRouterManifest(
      manifestDocV2({
        contract: {
          toolSurfaceSha256: sha256Utf8(changed),
          systemPromptSha256: sha256Utf8(PROMPT),
        },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = checkInferenceContract(parsed.manifest, host);
    expect(result.ok === false && result.field).toBe("toolSurfaceSha256");
  });
});

describe("the canonical system prompt is trim-normalized", () => {
  it("accepts a prompt that equals its own trim", () => {
    expect(canonicalRouterSystemPrompt(PROMPT)).toBe(PROMPT);
    expect(PROMPT).toBe(PROMPT.trim());
  });

  it("holds for ROUTER_POLICY, the block every prompt must contain", () => {
    // The one prompt-shaped string this repository actually commits, with a SHA
    // recorded in docs/router-temporal-rules.md §7. Asserting it is
    // trim-normalized is what makes "the canonical prompt is trim-normalized" a
    // property rather than an aspiration — and it leaves that SHA unchanged.
    expect(ROUTER_POLICY).toBe(ROUTER_POLICY.trim());
    expect(sha256Utf8(ROUTER_POLICY)).toBe(
      "66a474c330cb5321190b7825869065a8b76f9d526a4b26896ae096554f5a38d1",
    );
  });

  it.each([
    [" leading", " x"],
    ["trailing ", "x "],
    ["newline before", "\nx"],
    ["newline after", "x\n"],
    ["tab after", "x\t"],
    ["both", "  x  "],
    ["only whitespace", "   "],
    ["empty", ""],
  ])("refuses %s rather than trimming it", (_label, raw) => {
    expect(canonicalRouterSystemPrompt(raw)).toBeNull();
  });

  it.each([null, undefined, 7, {}])("refuses %p", (raw) => {
    expect(canonicalRouterSystemPrompt(raw as unknown as string)).toBeNull();
  });

  it("does NOT treat added whitespace as the same contract", () => {
    // Both halves matter. The padded prompt is not canonical at all, AND if it
    // were hashed as-is it would be a different digest. Silent trimming would
    // have made both false.
    const padded = `  ${PROMPT}  `;
    expect(canonicalRouterSystemPrompt(padded)).toBeNull();
    expect(sha256Utf8(padded)).not.toBe(sha256Utf8(PROMPT));
  });

  it("reports the digest as null for a non-canonical prompt, which fails closed", () => {
    // Not a mismatch and not a pass: this build cannot state a canonical prompt,
    // so `compat.ts` answers `inference-contract-unverifiable`.
    const identity = routerInferenceIdentity({
      systemPrompt: ` ${PROMPT} `,
      toolSurfaceJson: canonicalRouterToolSurface(),
    });
    expect(identity.systemPromptSha256).toBeNull();
    expect(identity.toolSurfaceSha256).not.toBeNull();
  });

  it("digests the exact canonical bytes when it is canonical", () => {
    const identity = routerInferenceIdentity({
      systemPrompt: PROMPT,
      toolSurfaceJson: canonicalRouterToolSurface(),
    });
    expect(identity.systemPromptSha256).toBe(sha256Utf8(PROMPT));
  });
});

describe("the prompt the loader sends is the one the host digested", () => {
  // The half of the inference contract that used to depend on two call sites
  // passing the same string. `routerEngineSystemPrompt(engine)` is the one
  // source: `init` reads it before calling `initRouter`, and
  // `routerHostForThisBuild({ inference: { engine } })` reads it to compute
  // `systemPromptSha256`. Neither takes bytes, so there is nothing to get out of
  // step.

  const R2E2_SYSTEM_PROMPT_SHA256 =
    "c7ec5d64074622786004e404a6192b572e9cb28a4a6ef59b8195794f36939c4c";

  const hostFor = (engine: string) =>
    routerHostForThisBuild({
      vestaVersion: "0.3.0",
      engines: [{ name: engine, version: "0.9.0-beta" }],
      inference: { engine },
    });

  it("hands LiteRT-LM exactly the bytes the host declared, with no override", async () => {
    // THE END-TO-END PROPERTY. Nothing is passed to the loader; it reads the
    // registry, and the digest the compatibility screen compares is a digest of
    // the string `initRouter` actually received — not of a second copy that
    // happened to be equal.
    const loader = deviceRouterEngineLoader();

    const result = await loader.init("functiongemma");

    expect(result).toEqual({ ok: true });
    expect(sentPrompt()).toBe(routerEngineSystemPrompt("functiongemma"));
    expect(sha256Utf8(sentPrompt())).toBe(R2E2_SYSTEM_PROMPT_SHA256);
    expect(hostFor("functiongemma").inferenceIdentity.systemPromptSha256).toBe(
      sha256Utf8(sentPrompt()),
    );
  });

  it("sends 694 trim-normalized bytes containing ROUTER_POLICY verbatim", async () => {
    await deviceRouterEngineLoader().init("functiongemma");

    const sent = sentPrompt();
    expect(Buffer.byteLength(sent, "utf8")).toBe(694);
    expect(sent).toBe(sent.trim());
    expect(sent).toContain(ROUTER_POLICY);
  });

  it("sends byte-identical prompts across two inits", async () => {
    // A prompt assembled per call could differ between turns, which would make
    // the first turn's digest a statement about nothing.
    const loader = deviceRouterEngineLoader();
    await loader.init("functiongemma");
    await loader.init("functiongemma");

    const [first, second] = mockInit.mock.calls.map((call) => String(call[1]));
    expect(first).toBe(second);
  });

  it("refuses to initialize Needle, which has no deployable prompt", async () => {
    // Two engines, two models, two contracts. The refusal names the engine, so a
    // reader is not sent to the wrong half of the deployment — and no FunctionGemma
    // prompt is ever substituted for a missing Needle one.
    expect(routerEngineSystemPrompt("needle")).toBeNull();

    const result = await deviceRouterEngineLoader().init("needle");

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain("needle");
    expect(result.ok === false && result.error).toContain("no canonical router system prompt");
    expect(mockInit).not.toHaveBeenCalled();
    expect(hostFor("needle").inferenceIdentity.systemPromptSha256).toBeNull();
  });

  it("digests exactly what an override sends, when one is given", async () => {
    // The override exists for the spike screen and for these tests; production
    // omits it. The property asserted is the one that matters either way: the
    // digest states a digest of the bytes `initRouter` received.
    const loader = deviceRouterEngineLoader({ systemPrompt: PROMPT });
    await loader.init("functiongemma");

    expect(sentPrompt()).toBe(PROMPT);
    expect(sentPrompt()).not.toBe(routerEngineSystemPrompt("functiongemma"));
    expect(
      routerInferenceIdentity({
        systemPrompt: PROMPT,
        toolSurfaceJson: canonicalRouterToolSurface(),
      }).systemPromptSha256,
    ).toBe(sha256Utf8(sentPrompt()));
  });
});

describe("the loader refuses a non-canonical prompt instead of repairing it", () => {
  it("does not call the engine at all", async () => {
    const loader = deviceRouterEngineLoader({ systemPrompt: `  ${PROMPT}  ` });

    const result = await loader.init("functiongemma");

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain("not canonical");
    // The important half: nothing was sent. A silently trimmed prompt would have
    // initialized the engine with bytes whose digest nobody declared.
    expect(mockInit).not.toHaveBeenCalled();
  });

  it("sends the prompt unchanged when it is canonical", async () => {
    const loader = deviceRouterEngineLoader({ systemPrompt: PROMPT });

    const result = await loader.init("functiongemma");

    expect(result).toEqual({ ok: true });
    expect(sentPrompt()).toBe(PROMPT);
    expect(sha256Utf8(sentPrompt())).toBe(sha256Utf8(PROMPT));
  });
});
