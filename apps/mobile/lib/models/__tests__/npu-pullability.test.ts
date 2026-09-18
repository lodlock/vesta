// Compatible is not downloadable.
//
// On device, every Qwen entry started downloading and every Llama entry and
// Falcon3 returned `rc=-100000` instantly. The reason is one field, and
// `AiHubSource::plan()` checks it before it does anything else:
//
//   let release_assets_url = &entry.manifest_urls.release_assets;
//   if release_assets_url.is_empty() {
//       return Err(Error::Hub("No pre-compiled assets available … due to
//           licensing restrictions … manually export the model"));
//   }
//
// `list_hub_models()` does not check it — it filters on the supported runtime
// and the chipset only — which is why models nobody can download were being
// offered with a Download button.
//
// The rule under test is that field and nothing else. Not the model family:
// "every Llama failed" is an observation, and Qualcomm can publish a Llama
// bundle tomorrow. Not `supported_runtimes`: Falcon3 advertises the runtime and
// ships nothing.

import {
  pullabilityIndex,
  pullabilityOf,
  hubRowAction,
  countPullability,
  describePullabilityCounts,
  NOT_DISTRIBUTED_LABEL,
  CHECK_AVAILABILITY_LABEL,
  type PullabilityReport,
} from "../npu-pullability";

/** The three models the device sweep actually covered. */
const REPORT: PullabilityReport = {
  manifestExists: true,
  modelCount: 220,
  models: [
    {
      id: "qwen3_4b_instruct_2507",
      displayName: "Qwen3-4B-Instruct-2507",
      hasReleaseAssets: true,
    },
    {
      id: "llama_v3_2_3b_chat",
      displayName: "Llama-v3.2-3B-Chat",
      hasReleaseAssets: false,
    },
    {
      id: "falcon3_7b_instruct",
      displayName: "Falcon3-7B-Instruct",
      hasReleaseAssets: false,
    },
  ],
};

const index = () => pullabilityIndex(REPORT);

describe("the rule", () => {
  it("calls a non-empty release_assets downloadable", () => {
    expect(pullabilityOf("qualcomm/Qwen3-4B-Instruct-2507", index())).toBe(
      "downloadable",
    );
  });

  it("calls an empty release_assets not-distributed", () => {
    // The Falcon3 case, verbatim: the runtime named it in logcat and returned
    // -100000 with the sentence dropped.
    expect(pullabilityOf("qualcomm/Falcon3-7B-Instruct", index())).toBe(
      "not-distributed",
    );
  });

  it("classifies a failing Llama the same way, on the same field", () => {
    expect(pullabilityOf("qualcomm/Llama-v3.2-3B-Chat", index())).toBe(
      "not-distributed",
    );
  });

  // The thing that must not creep back in.
  it("does not classify by model family", () => {
    // A Llama whose assets ARE published is downloadable, whatever the others
    // in its family do.
    const published = pullabilityIndex({
      models: [
        { id: "llama_v3_2_3b_chat", displayName: "Llama-v3.2-3B-Chat", hasReleaseAssets: true },
      ],
    });
    expect(pullabilityOf("qualcomm/Llama-v3.2-3B-Chat", published)).toBe("downloadable");
  });

  it("matches on the repo part, whatever org prefix the hub used", () => {
    for (const name of [
      "qualcomm/Falcon3-7B-Instruct",
      "ai-hub-models/Falcon3-7B-Instruct",
      "Falcon3-7B-Instruct",
    ]) {
      expect(pullabilityOf(name, index())).toBe("not-distributed");
    }
  });

  it("matches the manifest id as well as the display name", () => {
    expect(pullabilityOf("qualcomm/falcon3_7b_instruct", index())).toBe("not-distributed");
  });

  it("is case-insensitive, because the two spellings differ in case", () => {
    expect(pullabilityOf("qualcomm/QWEN3-4B-INSTRUCT-2507", index())).toBe(
      "downloadable",
    );
  });
});

// Unknown is a real state and must never collapse into either of the others:
// declaring a model undownloadable on no evidence hides one that works.
describe("before anything has been read", () => {
  it("is unknown with no index at all", () => {
    expect(pullabilityOf("qualcomm/Qwen3-4B-Instruct-2507", null)).toBe("unknown");
  });

  it("is unknown when the manifest has not been cached yet", () => {
    const report: PullabilityReport = {
      manifestExists: false,
      error: "no cached manifest yet",
    };
    expect(pullabilityIndex(report)).toBeNull();
    expect(pullabilityOf("qualcomm/Falcon3-7B-Instruct", pullabilityIndex(report))).toBe(
      "unknown",
    );
  });

  it("is unknown when the read failed", () => {
    expect(pullabilityIndex({ error: "boom" })).toBeNull();
  });

  it("is unknown for a model the manifest does not list", () => {
    expect(pullabilityOf("qualcomm/Something-Else", index())).toBe("unknown");
  });

  it("is unknown for an empty name", () => {
    expect(pullabilityOf("qualcomm/", index())).toBe("unknown");
  });
});

// The device's own numbers: 14 compatible, and not 14 installable.
describe("the counts the screen shows", () => {
  const compatible = [
    "qualcomm/Qwen3-4B-Instruct-2507",
    "qualcomm/Llama-v3.2-3B-Chat",
    "qualcomm/Falcon3-7B-Instruct",
    "qualcomm/Not-In-The-Manifest",
  ];

  it("separates compatible from downloadable", () => {
    const counts = countPullability(compatible, index());
    expect(counts).toEqual({
      compatible: 4,
      downloadable: 1,
      notDistributed: 2,
      unknown: 1,
    });
  });

  it("never folds unknown into either real answer", () => {
    const counts = countPullability(compatible, null);
    expect(counts.downloadable).toBe(0);
    expect(counts.notDistributed).toBe(0);
    expect(counts.unknown).toBe(4);
  });

  it("reads as a sentence, and omits what it has nothing to say about", () => {
    expect(
      describePullabilityCounts({
        compatible: 14,
        downloadable: 10,
        notDistributed: 4,
        unknown: 0,
      }),
    ).toBe(
      "14 compatible · 10 directly downloadable · 4 not distributed by Qualcomm",
    );

    // Before the manifest is read, the only honest line is the first one.
    expect(
      describePullabilityCounts({
        compatible: 14,
        downloadable: 0,
        notDistributed: 0,
        unknown: 14,
      }),
    ).toBe("14 compatible · 14 not yet known");
  });
});

// What the row actually draws, which is where the damage was.
//
// The Models screen tested `pullabilityOf(...) !== "manual-export"` and drew
// Install when that was true. "unknown" is not "manual-export", so a device
// that had never read the manifest — every cold start — offered a download for
// every listed model on no evidence at all. These four cases are the contract
// that replaced it, and the third one is the bug.
describe("what a hub row's control is", () => {
  it("offers Install only when Qualcomm is known to publish a bundle", () => {
    expect(hubRowAction("downloadable")).toBe("install");
    expect(hubRowAction(pullabilityOf("qualcomm/Qwen3-4B-Instruct-2507", index()))).toBe(
      "install",
    );
  });

  it("never offers Install for a model nobody has established anything about", () => {
    expect(hubRowAction("unknown")).toBe("check-availability");
    // The whole cold-start path: no manifest read, so no index, so unknown.
    expect(hubRowAction(pullabilityOf("qualcomm/Qwen3-4B-Instruct-2507", null))).toBe(
      "check-availability",
    );
    // And a model that is in nobody's manifest under any spelling we know.
    expect(hubRowAction(pullabilityOf("qualcomm/Not-In-The-Manifest", index()))).toBe(
      "check-availability",
    );
  });

  it("says what is true when Qualcomm distributes nothing", () => {
    expect(hubRowAction("not-distributed")).toBe("not-distributed");
    expect(hubRowAction(pullabilityOf("qualcomm/Falcon3-7B-Instruct", index()))).toBe(
      "not-distributed",
    );
  });

  it("gives the two non-install states their own words", () => {
    // The label is the claim. "Requires manual export" read as a step the user
    // had skipped; what the metadata says is that Qualcomm publishes nothing,
    // and the AI Hub website has no download for it either.
    expect(NOT_DISTRIBUTED_LABEL).toBe("Not distributed by Qualcomm");
    expect(NOT_DISTRIBUTED_LABEL).not.toMatch(/install/i);
    expect(CHECK_AVAILABILITY_LABEL).toBe("Check availability");
    expect(CHECK_AVAILABILITY_LABEL).not.toMatch(/install|download/i);
  });

  it("maps every state to exactly one control, and no state to Install twice", () => {
    const actions = (["downloadable", "not-distributed", "unknown"] as const).map(
      hubRowAction,
    );
    expect(new Set(actions).size).toBe(3);
    expect(actions.filter((a) => a === "install")).toHaveLength(1);
  });
});
