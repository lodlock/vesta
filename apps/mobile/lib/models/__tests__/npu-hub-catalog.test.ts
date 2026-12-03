// The hub AS the catalogue.
//
// A hard-coded list of one downloadable model was going to be wrong whenever
// Qualcomm's list changed. The device proved it twice over: `listHubModels()`
// returns 19 models, and the one LODNARB had hard-coded WAS among them — under
// `qualcomm/Qwen3-4B-Instruct-2507`, not the `ai-hub-models/…` the Android
// sample uses. The exact-match lookup missed, and the card reported "not
// available" for a model that was listed all along.
//
// Two lessons are pinned down below. Identifiers come from the hub, not from a
// sample file. And the hub's chipset METADATA is not the pull's chipset
// PARAMETER — see the asset-key test.
//
// These tests are written against a catalogue nobody here controls. Nothing
// below hard-codes which models exist; every case is about what the code does
// with whatever comes back.

import {
  aiHubDisplayName,
  breakDownHubModels,
  hubAvailability,
  hubModelLabel,
  isVisionType,
  parseSnapshot,
  serializeSnapshot,
  EMPTY_HUB,
  type HubModel,
  type HubState,
} from "../npu-hub";
import type { RuntimeChipset } from "../chipset-identity";

const TABLE: RuntimeChipset[] = [
  {
    name: "Snapdragon 8 Elite Gen 5 QRD",
    aliases: ["SM8850", "qualcomm-snapdragon-8-elite-gen5"],
  },
  { name: "Snapdragon 8 Elite QRD", aliases: ["SM8750", "qualcomm-snapdragon-8-elite"] },
];

const model = (
  name: string,
  chipsets: string[],
  modelType = "LLM",
): HubModel => ({ name, modelType, chipsets });

const snapshotOf = (models: HubModel[], over: Partial<HubState> = {}): HubState => ({
  snapshot: { models, checkedAt: 1_700_000_000_000, cached: false },
  error: null,
  checking: false,
  ...over,
});

describe("splitting the hub's catalogue against this device", () => {
  it("offers only what the hub lists for this silicon", () => {
    const breakdown = breakDownHubModels(
      [
        model("ai-hub-models/A", ["qualcomm-snapdragon-8-elite-gen5"]),
        model("ai-hub-models/B", ["qualcomm-snapdragon-8-elite"]),
        model("ai-hub-models/C", ["SM8850"]),
      ],
      "SM8850",
      TABLE,
    );
    expect(breakdown.compatible.map((m) => m.entry.name)).toEqual([
      "ai-hub-models/A",
      "ai-hub-models/C",
    ]);
    expect(breakdown.otherChipsets).toBe(1);
  });

  // The bug this pins down cost a second identical -100010. AI Hub's release
  // manifest keys assets as "qualcomm-snapdragon-8-elite-gen5"; GenieX's
  // ModelPullInput.chipset takes the SoC identifier, and Qualcomm's Android
  // docs give exactly this example (SM8750 = Snapdragon 8 Elite, SM8850 =
  // Snapdragon 8 Elite Gen 5). They are different fields on different beans —
  // HubModel.chipsets vs ModelPullInput.chipset — and the type system never
  // claimed they matched. An earlier revision passed the asset key to the pull
  // on the assumption that "the hub's own spelling" must be what the hub wants
  // back. It is not.
  it("separates the catalogue's asset key from the SoC id the pull takes", () => {
    const breakdown = breakDownHubModels(
      [model("qualcomm/Qwen3-4B-Instruct-2507", ["qualcomm-snapdragon-8-elite-gen5"])],
      "SM8850",
      TABLE,
    );
    const entry = breakdown.compatible[0];

    // What goes to ModelPullInput.chipset.
    expect(entry.canonicalSoc).toBe("SM8850");
    // What the manifest calls it. Display and matching only.
    expect(entry.hubChipsetKey).toBe("qualcomm-snapdragon-8-elite-gen5");
    // And they are genuinely not interchangeable.
    expect(entry.canonicalSoc).not.toBe(entry.hubChipsetKey);
  });

  it("still decides compatibility through the canonical equivalence machinery", () => {
    // The SoC id is DERIVED from the runtime's own chipset table, not pattern-
    // matched out of the asset key: strip the table and nothing resolves, which
    // is the same refusal the load-time guard makes.
    expect(
      breakDownHubModels(
        [model("qualcomm/Qwen3-4B-Instruct-2507", ["qualcomm-snapdragon-8-elite-gen5"])],
        "SM8850",
        undefined,
      ).compatible,
    ).toEqual([]);

    // And a neighbouring generation stays out, one character apart.
    expect(
      breakDownHubModels(
        [model("qualcomm/X", ["qualcomm-snapdragon-8-elite"])],
        "SM8850",
        TABLE,
      ).compatible,
    ).toEqual([]);
  });

  // This used to assert the opposite, and the assertion was the bug: a VLM row
  // was dropped into an unnamed count on the theory that an LlmWrapper cannot
  // take one. The published bundles say otherwise — their `genie_config.json`
  // describes a text dialog over the `part*_of_*.bin` shards and never mentions
  // the vision encoder — and five models Qualcomm publishes directly pullable
  // Gen 5 assets for were invisible because of it.
  it("offers a vision model for this silicon, because the text half loads", () => {
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/Vision", ["SM8850"], "VLM")],
      "SM8850",
      TABLE,
    );
    expect(breakdown.compatible.map((m) => m.entry.name)).toEqual([
      "ai-hub-models/Vision",
    ]);
    expect(breakdown.excluded).toEqual([]);
  });

  it("marks a vision row as one, so the card can say what it will do", () => {
    expect(isVisionType("VLM")).toBe(true);
    // Whatever casing the bridge hands over — the value crosses as a string.
    expect(isVisionType(" vlm ")).toBe(true);
    expect(isVisionType("LLM")).toBe(false);
  });

  it("names a model type no wrapper takes, rather than counting it", () => {
    // The SDK enum has two members today. A third arriving over the bridge is
    // a type this build has never seen, and it must land somewhere the user
    // can read — with its identifier and the type that put it there.
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/Diffusion", ["SM8850"], "IMAGE_GEN")],
      "SM8850",
      TABLE,
    );
    expect(breakdown.compatible).toEqual([]);
    expect(breakdown.excluded).toEqual([
      {
        entry: model("ai-hub-models/Diffusion", ["SM8850"], "IMAGE_GEN"),
        modelType: "IMAGE_GEN",
        hubChipsetKey: "SM8850",
        canonicalSoc: "SM8850",
      },
    ]);
  });

  it("offers nothing at all when the device reports no chipset", () => {
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/A", ["SM8850"])],
      null,
      TABLE,
    );
    expect(breakdown.compatible).toEqual([]);
    expect(breakdown.otherChipsets).toBe(1);
  });

  it("refuses to bridge spellings the runtime never declared equivalent", () => {
    // Without the table, the AI Hub slug and SM8850 are unrelated strings and
    // this code will not invent the connection — the same refusal the
    // compatibility guard makes.
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/A", ["qualcomm-snapdragon-8-elite-gen5"])],
      "SM8850",
      undefined,
    );
    expect(breakdown.compatible).toEqual([]);
  });

  it("keeps the previous generation out", () => {
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/A", ["SM8750"])],
      "SM8850",
      TABLE,
    );
    expect(breakdown.compatible).toEqual([]);
  });

  it("handles an empty catalogue without inventing one", () => {
    const breakdown = breakDownHubModels([], "SM8850", TABLE);
    expect(breakdown.compatible).toEqual([]);
    expect(breakdown.otherChipsets).toBe(0);
  });
});

describe("where LODNARB's preferred model stands", () => {
  const QWEN = "ai-hub-models/Qwen3-4B-Instruct-2507";

  it("claims nothing before the hub has been asked", () => {
    expect(hubAvailability(EMPTY_HUB, QWEN, "SM8850", TABLE).status).toBe(
      "unchecked",
    );
  });

  it("reports listed, with the string to pull with", () => {
    const availability = hubAvailability(
      snapshotOf([model(QWEN, ["qualcomm-snapdragon-8-elite-gen5"])]),
      QWEN,
      "SM8850",
      TABLE,
    );
    expect(availability.status).toBe("listed");
    if (availability.status === "listed") {
      // Same split as above: the SoC id is the pull parameter, the asset key
      // is metadata.
      expect(availability.canonicalSoc).toBe("SM8850");
      expect(availability.hubChipsetKey).toBe("qualcomm-snapdragon-8-elite-gen5");
    }
  });

  it("reports absent only when the name is genuinely not in the catalogue", () => {
    const availability = hubAvailability(
      snapshotOf([model("ai-hub-models/Something-Else", ["SM8850"])]),
      QWEN,
      "SM8850",
      TABLE,
    );
    expect(availability.status).toBe("absent");
  });

  it("treats listed-for-another-chip as absent HERE", () => {
    const availability = hubAvailability(
      snapshotOf([model(QWEN, ["SM8750"])]),
      QWEN,
      "SM8850",
      TABLE,
    );
    expect(availability.status).toBe("absent");
  });

  it("carries the age of the answer, so absence is never permanent", () => {
    // The UI renders this timestamp beside "Check again". An absence with no
    // age reads as a fact about the future, which it never is.
    const availability = hubAvailability(
      snapshotOf([], { snapshot: { models: [], checkedAt: 42, cached: true } }),
      QWEN,
      "SM8850",
      TABLE,
    );
    if (availability.status !== "absent") throw new Error("expected absent");
    expect(availability.checkedAt).toBe(42);
    expect(availability.cached).toBe(true);
  });

  it("misses a model listed under a different org segment — exactly what happened", () => {
    // The hub lists `qualcomm/Qwen3-4B-Instruct-2507`; LODNARB asked for
    // `ai-hub-models/…`. Matching is exact by design — a loose match would
    // install a different model than the card promised — so the fix is to
    // carry the identifier the hub actually publishes, not to relax this.
    const availability = hubAvailability(
      snapshotOf([model("qualcomm/Qwen3-4B-Instruct-2507", ["SM8850"])]),
      "ai-hub-models/Qwen3-4B-Instruct-2507",
      "SM8850",
      TABLE,
    );
    expect(availability.status).toBe("absent");

    // With the right identifier it resolves, and the pull gets the SoC id.
    const fixed = hubAvailability(
      snapshotOf([
        model("qualcomm/Qwen3-4B-Instruct-2507", [
          "qualcomm-snapdragon-8-elite-gen5",
        ]),
      ]),
      "qualcomm/Qwen3-4B-Instruct-2507",
      "SM8850",
      TABLE,
    );
    expect(fixed.status).toBe("listed");
    if (fixed.status === "listed") expect(fixed.canonicalSoc).toBe("SM8850");
  });

  it("finds it under an alias the manager resolved", () => {
    const availability = hubAvailability(
      snapshotOf([model(QWEN, ["SM8850"])]),
      "ai-hub-models/Qwen3-4B",
      "SM8850",
      TABLE,
      QWEN,
    );
    expect(availability.status).toBe("listed");
  });
});

describe("naming a hub model", () => {
  it("shows the repo segment, readably", () => {
    expect(hubModelLabel("ai-hub-models/Qwen3-4B-Instruct-2507")).toBe(
      "Qwen3 4B Instruct 2507",
    );
  });

  it("copes with a name that has no org segment", () => {
    expect(hubModelLabel("solo")).toBe("solo");
  });

  it("never returns nothing", () => {
    expect(hubModelLabel("org/").length).toBeGreaterThan(0);
  });
});

describe("the cached catalogue", () => {
  it("round-trips, and comes back marked as cached", () => {
    const models = [model("ai-hub-models/A", ["SM8850"])];
    const restored = parseSnapshot(
      serializeSnapshot({ models, checkedAt: 99, cached: false }),
    );
    expect(restored).toEqual({ models, checkedAt: 99, cached: true });
  });

  it("degrades to 'never checked' rather than to a half-list", () => {
    // A partially-trusted catalogue would be read as the hub's answer, and an
    // absence derived from it would be a claim nobody made.
    expect(parseSnapshot(null)).toBeNull();
    expect(parseSnapshot("")).toBeNull();
    expect(parseSnapshot("not json")).toBeNull();
    expect(parseSnapshot("[]")).toBeNull();
    expect(parseSnapshot('{"models":[]}')).toBeNull();
    expect(parseSnapshot('{"checkedAt":1}')).toBeNull();
    expect(parseSnapshot('{"models":[{"name":"a"}],"checkedAt":1}')).toBeNull();
    expect(
      parseSnapshot('{"models":[{"name":"a","modelType":"LLM","chipsets":[1]}],"checkedAt":1}'),
    ).toBeNull();
  });

  it("accepts a well-formed empty catalogue — the hub may genuinely have none", () => {
    expect(parseSnapshot('{"models":[],"checkedAt":7}')).toEqual({
      models: [],
      checkedAt: 7,
      cached: true,
    });
  });
});

describe("the display_name a catalogue identifier implies", () => {
  // listHubModels() builds every row as `qualcomm/<display_name>`, so the
  // hub's own display name comes back exactly by removing the prefix.
  it("is the catalogue name with the qualcomm/ prefix removed", () => {
    expect(aiHubDisplayName("qualcomm/Qwen3-4B-Instruct-2507")).toBe(
      "Qwen3-4B-Instruct-2507",
    );
  });

  // The rule is generic. Nothing here knows or cares which model it is.
  it("applies to any catalogue row, not one known model", () => {
    expect(aiHubDisplayName("qualcomm/Llama-v3.2-3B-Chat")).toBe(
      "Llama-v3.2-3B-Chat",
    );
    expect(aiHubDisplayName("qualcomm/Baichuan2-7B")).toBe("Baichuan2-7B");
  });

  // The whole point of not reusing hubModelLabel(): that one relaxes
  // separators for a card title, and the relaxed string is what GenieX 0.4.0
  // has been quoting back as not found.
  it("changes no punctuation and no case", () => {
    expect(aiHubDisplayName("qualcomm/Qwen3-4B-Instruct-2507")).not.toContain(" ");
    expect(hubModelLabel("qualcomm/Qwen3-4B-Instruct-2507")).toBe(
      "Qwen3 4B Instruct 2507",
    );
    expect(aiHubDisplayName("qualcomm/MiXeD_Case-Name")).toBe("MiXeD_Case-Name");
  });

  it("declines anything that is not exactly qualcomm/<non-empty>", () => {
    expect(aiHubDisplayName("ai-hub-models/Qwen3-4B-Instruct-2507")).toBeNull();
    expect(aiHubDisplayName("Qwen3-4B-Instruct-2507")).toBeNull();
    expect(aiHubDisplayName("qualcomm/")).toBeNull();
    expect(aiHubDisplayName("")).toBeNull();
    // Case-sensitive on purpose: normalising it would be a guess.
    expect(aiHubDisplayName("Qualcomm/Qwen3-4B-Instruct-2507")).toBeNull();
    // A prefix that merely starts the same way is not the prefix.
    expect(aiHubDisplayName("qualcomm-labs/Thing")).toBeNull();
  });
});

// Gemma-4-E4B-it, with the facts read out of Qualcomm's own release manifest
// (aihm 0.62.2) rather than invented for this test:
//
//   supported_runtimes  RUNTIME_GENIE, RUNTIME_GENIEX_QAIRT, RUNTIME_GENIEX_LLAMACPP
//   supported_chipsets  includes qualcomm-snapdragon-8-elite-gen5
//   release_assets      published — gemma_4_e4b_it-geniex_qairt-w4a16-
//                       qualcomm_snapdragon_8_elite_gen5.zip, 8.44 GB
//   tags                MODEL_TAG_LLM, MODEL_TAG_VLM
//
// GenieX types it VLM, and that single fact removed it from the Models screen
// entirely — into a count, under the words "unsupported model type", while the
// asset sat on the same S3 release tree as the Qwen bundle LODNARB already runs.
describe("a vision-tagged model Qualcomm publishes a Gen 5 asset for", () => {
  const GEMMA = "qualcomm/Gemma-4-E4B-it";
  const gemma = model(GEMMA, ["qualcomm-snapdragon-8-elite-gen5"], "VLM");

  it("is offered for this silicon instead of vanishing into a count", () => {
    const breakdown = breakDownHubModels([gemma], "SM8850", TABLE);

    expect(breakdown.compatible.map((m) => m.entry.name)).toEqual([GEMMA]);
    expect(breakdown.excluded).toEqual([]);
  });

  it("carries the pull parameters the normal hub install path takes", () => {
    const [entry] = breakDownHubModels([gemma], "SM8850", TABLE).compatible;

    // Exactly what installHubModel hands to ModelPullInput — the SoC id, never
    // the catalogue's asset key.
    expect(entry.canonicalSoc).toBe("SM8850");
    expect(entry.hubChipsetKey).toBe("qualcomm-snapdragon-8-elite-gen5");
    expect(entry.entry.name).toBe(GEMMA);
  });

  it("is still marked a vision model, so the card can say what LODNARB will do", () => {
    const [entry] = breakDownHubModels([gemma], "SM8850", TABLE).compatible;
    expect(isVisionType(entry.entry.modelType)).toBe(true);
  });

  it("is not a special case — the rule is the type, never the name", () => {
    // The same identifier typed LLM, and a different one typed VLM, land the
    // same way. A name rule is what this codebase keeps refusing to write.
    expect(
      breakDownHubModels([model(GEMMA, ["SM8850"], "LLM")], "SM8850", TABLE).compatible,
    ).toHaveLength(1);
    expect(
      breakDownHubModels(
        [model("qualcomm/Some-Other-VLM", ["SM8850"], "VLM")],
        "SM8850",
        TABLE,
      ).compatible,
    ).toHaveLength(1);
  });

  it("stays out when the silicon is wrong, vision or not", () => {
    // Lifting the type gate lifts the type gate, and nothing else.
    const breakdown = breakDownHubModels(
      [model(GEMMA, ["qualcomm-snapdragon-8-elite"], "VLM")],
      "SM8850",
      TABLE,
    );
    expect(breakdown.compatible).toEqual([]);
    expect(breakdown.otherChipsets).toBe(1);
  });
});

// ── What the table's silence does, and does not, do to the listing ───────────
//
// On a OnePlus 15 (SM8850) `listChipsets()` returns 19 entries with no SM8850
// among them, and LODNARB classified all 22 returned hub rows as "other
// chipsets". These cases pin WHY, because the two candidate causes call for
// opposite fixes and only one of them is real.
describe("a runtime chipset table that omits this device's chip", () => {
  // The device's real answer, shortened: other silicon only.
  const INCOMPLETE: RuntimeChipset[] = [
    { name: "Snapdragon 8 Elite QRD", aliases: ["SM8750", "qualcomm-snapdragon-8-elite"] },
    { name: "Snapdragon 8 Gen 3 QRD", aliases: ["SM8650"] },
  ];

  it("does not by itself exclude a row the hub lists under this SoC id", () => {
    // The table is not a gate here. A hub key that SPELLS the device's own SoC
    // id needs no equivalence class to be recognised, so an incomplete table
    // costs this row nothing — "the table omitted SM8850" is not what makes a
    // catalogue read as 0 compatible.
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/C", ["SM8850"])],
      "SM8850",
      INCOMPLETE,
    );
    expect(breakdown.compatible.map((c) => c.entry.name)).toEqual([
      "ai-hub-models/C",
    ]);
    expect(breakdown.otherChipsets).toBe(0);
  });

  it("excludes a row offered only under a key no table entry declares equivalent", () => {
    // This IS what 0-of-22 was: the hub's asset keys and Android's SoC id are
    // different vocabularies, the runtime's table is the only thing that bridges
    // them, and for this chip it has nothing to say. Calling them the same chip
    // anyway would be a guessed marketing-name mapping, which is the one thing
    // chipset-identity exists to refuse — so the row stays excluded and the
    // diagnostics report the hub's own keys as evidence.
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/A", ["qualcomm-snapdragon-8-elite-gen5"])],
      "SM8850",
      INCOMPLETE,
    );
    expect(breakdown.compatible).toEqual([]);
    expect(breakdown.otherChipsets).toBe(1);
  });

  it("still excludes a row for genuinely different silicon", () => {
    const breakdown = breakDownHubModels(
      [model("ai-hub-models/B", ["SM8750"])],
      "SM8850",
      INCOMPLETE,
    );
    expect(breakdown.compatible).toEqual([]);
    expect(breakdown.otherChipsets).toBe(1);
  });
});
