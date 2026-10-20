// "Current model & runtime": the selected row and the loaded session, as two
// facts.
//
// The regression under test is the card the device produced after a one-hop
// fallback: the selected model's NAME over the fallback session's FILE and
// runtime, with a warning badge and no sentence. Every assertion here is about
// never merging the two, and about every disagreement carrying its reason.

import {
  currentModelAttention,
  currentModelHeadline,
  currentModelNote,
  currentModelRelation,
  currentModelReportLines,
  currentModelRows,
  type CurrentModelState,
} from "../current-model";
import type { LoadedSessionIdentity } from "../../llm/cleanup-receipt";
import type { FallbackSessionClaim } from "../../llm/fallback-session";

const session = (over: Partial<LoadedSessionIdentity> = {}): LoadedSessionIdentity => ({
  serial: 3,
  backend: "qualcomm_npu",
  modelId: "qairt-row",
  installationKey: null,
  filePath: "/data/models/qwen3_4b_instruct_2507/bundle",
  computeUnit: "npu",
  loadFingerprint: null,
  loadedAt: 1_700_000_000_000,
  ...over,
});

const fallbackClaim = (over: Partial<FallbackSessionClaim> = {}): FallbackSessionClaim => ({
  sessionSerial: 4,
  openedAt: 1_700_000_000_000,
  runId: "fb-test-run",
  primaryModelId: "qairt-row",
  primaryModelName: "QAIRT qwen3_4b_instruct_2507",
  primaryLane: "qairt",
  failureClass: "generation-failed-before-output",
  reason: "no tokens were produced",
  fallbackModelId: "geniex-row",
  fallbackModelName: "HiFi GGUF (GenieX)",
  fallbackBackend: "geniex_llama_cpp",
  fallbackComputeUnit: "hybrid",
  generated: true,
  stoppedAtStall: null,
  originConversationId: "conv-1",
  ...over,
});

const state = (over: Partial<CurrentModelState> = {}): CurrentModelState => ({
  selected: {
    modelId: "qairt-row",
    displayName: "QAIRT qwen3_4b_instruct_2507",
    backend: "qualcomm_npu",
  },
  live: session(),
  liveModelName: "QAIRT qwen3_4b_instruct_2507",
  fallback: null,
  contextSize: 4096,
  kvType: "f16",
  ...over,
});

const rowValue = (s: CurrentModelState, label: string): string =>
  currentModelRows(s).find((r) => r.label === label)!.value;

describe("the relation between what is selected and what is loaded", () => {
  it("is `selected` when they are the same row on the declared runtime", () => {
    const s = state();
    expect(currentModelRelation(s)).toBe("selected");
    expect(currentModelAttention(s)).toBe(false);
    expect(currentModelNote(s)).toBeNull();
    expect(currentModelHeadline(s).summary).toBe(
      "QAIRT qwen3_4b_instruct_2507 — loaded on Qualcomm NPU (QAIRT)",
    );
  });

  it("is `nothing-loaded` for a selected row with no session, and is not a defect", () => {
    const s = state({ live: null, liveModelName: null });
    expect(currentModelRelation(s)).toBe("nothing-loaded");
    expect(currentModelAttention(s)).toBe(false);
    expect(currentModelNote(s)).toBeNull();
    expect(currentModelHeadline(s).summary).toMatch(/nothing loaded/);
  });

  it("is `different-lane` when the selected model runs on a runtime its row does not declare", () => {
    const s = state({ live: session({ backend: "llama_cpp", computeUnit: "cpu" }) });
    expect(currentModelRelation(s)).toBe("different-lane");
    expect(currentModelAttention(s)).toBe(true);
    expect(currentModelHeadline(s).summary).toContain("BACKEND MISMATCH");
    expect(currentModelNote(s)).toMatch(/registered for Qualcomm NPU \(QAIRT\)/);
  });

  it("is `fallback` when another model is loaded and a fallback says why", () => {
    const s = state({
      live: session({
        serial: 4,
        backend: "geniex_llama_cpp",
        modelId: "geniex-row",
        computeUnit: "hybrid",
        filePath: "/data/models/hifi/model.gguf",
      }),
      liveModelName: "HiFi GGUF (GenieX)",
      fallback: fallbackClaim(),
    });
    expect(currentModelRelation(s)).toBe("fallback");
    // Explained, but still flagged: the conversation is running on a model the
    // user did not pick, and the badge is what gets the sentence read.
    expect(currentModelAttention(s)).toBe(true);
    const note = currentModelNote(s)!;
    expect(note).toMatch(/A FALLBACK SESSION IS ACTIVE/);
    expect(note).toMatch(/QAIRT qwen3_4b_instruct_2507 on QAIRT \/ NPU failed/);
    expect(note).toMatch(/generation-failed-before-output/);
    expect(note).toMatch(/selection above is untouched on purpose/);
  });

  it("is `unexplained` when another model is loaded and nothing accounts for it", () => {
    const s = state({
      live: session({ serial: 9, modelId: "someone-elses-row" }),
      liveModelName: "Another model",
      fallback: null,
    });
    expect(currentModelRelation(s)).toBe("unexplained");
    expect(currentModelAttention(s)).toBe(true);
    expect(currentModelNote(s)).toMatch(/nothing in this process\s+accounts for it/);
  });

  it("is `no-selection` when something is loaded and no row is selected", () => {
    const s = state({ selected: null });
    expect(currentModelRelation(s)).toBe("no-selection");
    expect(currentModelAttention(s)).toBe(true);
    expect(currentModelHeadline(s).summary).toMatch(/no model selected/);
  });

  it("is `unidentified-session` for a bare-path load, rather than a guess", () => {
    const s = state({ live: session({ modelId: null }), liveModelName: null });
    expect(currentModelRelation(s)).toBe("unidentified-session");
    expect(currentModelNote(s)).toMatch(/carries no registry id/);
    // No file-path comparison stands in for an id: the two GenieX lanes and
    // llama.rn can address the same bytes on disk.
    expect(currentModelNote(s)).toMatch(/Nothing is inferred\s+from the file name/);
  });
});

describe("the rows", () => {
  it("name the selected model and the loaded session separately, always", () => {
    const s = state({
      live: session({
        serial: 4,
        backend: "geniex_llama_cpp",
        modelId: "geniex-row",
        computeUnit: "hybrid",
        filePath: "/data/models/hifi/model.gguf",
      }),
      liveModelName: "HiFi GGUF (GenieX)",
      fallback: fallbackClaim(),
    });
    expect(rowValue(s, "Selected primary")).toBe(
      "QAIRT qwen3_4b_instruct_2507 — registered for Qualcomm NPU (QAIRT)",
    );
    expect(rowValue(s, "Currently loaded")).toContain("HiFi GGUF (GenieX)");
    expect(rowValue(s, "Backend")).toBe("Qualcomm GenieX / llama.cpp");
    expect(rowValue(s, "Compute")).toBe("Hexagon HTP + CPU (hybrid)");
    expect(rowValue(s, "File / artifact")).toBe("model.gguf");
    expect(rowValue(s, "Reason")).toBe("fallback session active");
    // The defect: a selected model's name must never appear as the loaded one.
    expect(rowValue(s, "Currently loaded")).not.toContain("QAIRT qwen3_4b");
  });

  it("does not borrow the selection's name for a session the registry has no row for", () => {
    const s = state({
      live: session({ serial: 9, modelId: "unknown-row" }),
      liveModelName: null,
    });
    expect(rowValue(s, "Currently loaded")).toBe(
      "name not in the registry — row unknown-row",
    );
  });

  it("says nothing loaded with dashes, never a zero or a borrowed value", () => {
    const s = state({ live: null, liveModelName: null });
    expect(rowValue(s, "Currently loaded")).toBe("nothing loaded");
    for (const label of ["Backend", "Compute", "File / artifact", "Session serial"]) {
      expect(rowValue(s, label)).toBe("—");
    }
  });

  it("gives every row to both reports, with the note appended when there is one", () => {
    const plain = currentModelReportLines(state());
    expect(plain).toContain("selected primary: QAIRT qwen3_4b_instruct_2507 — registered for Qualcomm NPU (QAIRT)");
    expect(plain.some((l) => l.startsWith("note:"))).toBe(false);

    const fallback = currentModelReportLines(
      state({
        live: session({ serial: 4, backend: "geniex_llama_cpp", modelId: "geniex-row" }),
        liveModelName: "HiFi GGUF (GenieX)",
        fallback: fallbackClaim(),
      }),
    );
    expect(fallback.some((l) => l.startsWith("note: A FALLBACK SESSION IS ACTIVE"))).toBe(true);
  });

  it("says so when the screen had not finished gathering", () => {
    expect(currentModelHeadline(null)).toEqual({
      summary: "state not gathered",
      attention: false,
    });
    expect(currentModelReportLines(null)[0]).toMatch(/unavailable/);
  });
});

// ── Thread routing: the conversation's own model, as a third fact ─────────

describe("a conversation's thread model beside the selection and the session", () => {
  const gpuTarget = {
    lane: "gpu" as const,
    selection: {
      computeUnit: "gpu" as const,
      model: {
        id: "geniex-row", displayName: "Qwen3 4B HiFi", backend: "geniex_llama_cpp" as const,
        artifact: "gguf" as const, filePath: "/m/hifi.gguf", hfRepo: null, hfFile: null, sha256: null,
        quant: "Q4_0", targetSoc: null, runtimeVersion: null, runtimeModelName: "local/hifi",
        tokenizerPath: null, bundleFiles: [], trust: "unverified" as const, chipsetOverride: false, createdAt: 1,
      },
    },
  };
  const threadLive = session({ serial: 9, backend: "geniex_llama_cpp", modelId: "geniex-row", computeUnit: "gpu" });

  it("names the thread's routing as its own row, never merged into the selection", () => {
    const s = state({
      thread: {
        conversationId: "conv-A",
        routing: { kind: "override", override: { version: 1, target: gpuTarget, setAt: 1, origin: { kind: "thread-picker" } } },
      },
    });
    expect(rowValue(s, "Selected primary")).toMatch(/QAIRT qwen3_4b_instruct_2507/);
    expect(rowValue(s, "Thread routing (this conversation)")).toMatch(/Qwen3 4B HiFi · GPU — chosen from this conversation's model picker/);
  });

  it("says default routing when the conversation has none", () => {
    const s = state({ thread: { conversationId: "conv-B", routing: { kind: "default" } } });
    expect(rowValue(s, "Thread routing (this conversation)")).toMatch(/default routing/);
  });

  it("explains a session a thread model loaded — and does not call it a defect", () => {
    const s = state({
      live: threadLive,
      liveModelName: "Qwen3 4B HiFi",
      threadSession: { sessionSerial: 9, conversationId: "conv-A", target: gpuTarget, loadedAt: 1 },
    });
    expect(currentModelRelation(s)).toBe("thread-session");
    expect(currentModelAttention(s)).toBe(false);
    expect(currentModelNote(s)).toMatch(/CONVERSATION'S OWN MODEL IS LOADED/);
    expect(currentModelNote(s)).toMatch(/global selection above is unchanged/);
    expect(rowValue(s, "Loaded for")).toMatch(/conversation conv-A's thread model/);
  });

  it("keeps a fallback a fallback, and says when it belongs to one thread's routing", () => {
    const s = state({
      live: session({ serial: 4, backend: "geniex_llama_cpp", modelId: "geniex-row", computeUnit: "hybrid" }),
      fallback: fallbackClaim({ routing: { requestedBy: "selected", targetChosenBy: "user-thread-choice" } }),
    });
    expect(currentModelRelation(s)).toBe("fallback");
    expect(currentModelNote(s)).toMatch(/belongs to ONE conversation's routing/);
  });

  it("distinguishes setting a thread model from returning one to default", () => {
    const set = state({
      threadChanges: [{ at: 0, conversationId: "conv-A", kind: "set", label: "Qwen3 4B HiFi · GPU",
        origin: { kind: "fallback-consent", choice: "alternate", runId: "fb-1",
          failed: { modelName: "QAIRT", lane: "qairt", failureClass: "generation-failed-before-output" },
          proposed: { modelName: "HiFi", lane: "htp" } } }],
    });
    expect(rowValue(set, "Last thread routing change")).toMatch(/set to Qwen3 4B HiFi · GPU/);
    expect(rowValue(set, "Last thread routing change")).toMatch(/profile proposed HiFi · llama \/ HTP NPU and the user chose a different eligible fallback/);
    const cleared = state({
      threadChanges: [{ at: 0, conversationId: "conv-A", kind: "cleared", label: "Qwen3 4B HiFi · GPU", origin: null }],
    });
    expect(rowValue(cleared, "Last thread routing change")).toMatch(/returned to default routing \(was Qwen3 4B HiFi · GPU\)/);
  });

  it("calls the SELECTED ROW on a conversation's own lane a thread session, not 'selected' (L4)", () => {
    // The selection is the GenieX row; a conversation chose that same row on
    // the GPU, and its session is live. The ids agree; the lane is the thread's.
    const sameRow = state({
      selected: { modelId: "geniex-row", displayName: "Qwen3 4B HiFi", backend: "geniex_llama_cpp" },
      live: threadLive,
      liveModelName: "Qwen3 4B HiFi",
      threadSession: { sessionSerial: 9, conversationId: "conv-A", target: gpuTarget, loadedAt: 1 },
    });
    expect(currentModelRelation(sameRow)).toBe("thread-session");
    expect(currentModelAttention(sameRow)).toBe(false);
    // And a fallback the user picked for a thread on the selected row is a
    // fallback, not the selection.
    const viaClaim = state({
      selected: { modelId: "geniex-row", displayName: "Qwen3 4B HiFi", backend: "geniex_llama_cpp" },
      live: threadLive,
      fallback: fallbackClaim({ sessionSerial: 9, routing: { requestedBy: "selected", targetChosenBy: "user-thread-choice" } }),
    });
    expect(currentModelRelation(viaClaim)).toBe("fallback");
    // Without anything attributing it to thread routing, the same row is still "selected".
    expect(currentModelRelation(state({
      selected: { modelId: "geniex-row", displayName: "Qwen3 4B HiFi", backend: "geniex_llama_cpp" },
      live: threadLive,
    }))).toBe("selected");
  });

  it("renders exactly as before for a caller that supplies no thread facts", () => {
    const labels = currentModelRows(state()).map((r) => r.label);
    expect(labels).not.toContain("Thread routing (this conversation)");
    expect(labels).not.toContain("Loaded for");
  });
});
