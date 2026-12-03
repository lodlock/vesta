// The router tool surface has ONE source and it is LODNARB's registry.
//
// THE PROBLEM THIS EXISTS TO END
//
// `vesta-router` carried its own `tools/tool-schema-v2.json` with its own tool
// descriptions, hand-written and hand-synchronized. Tool descriptions are MODEL
// INPUT — `tool_definitions()` puts them straight into the definitions an engine
// tokenizes into its static prefix — so two spellings of one surface are two
// different routers, and a host baseline measured against one is not comparable
// with a device run against the other. The two had already drifted: different
// wording on every tool, `general_chat` present on one side and absent on the
// other, `format` carried on one side and dropped on the other, and
// `get_time.kind` had lost the four values `lib/router/grounding.ts` enforces.
//
// THE ARRANGEMENT
//
// `toolSchemaV2Json(lang)` is the canonical serializer — it is what the device
// itself hands to `initRouter`, derived from `MVP_TOOLS` rather than restated.
// Its exact bytes are committed under `docs/router-model/tool-surface/`, and this
// test regenerates them and compares. A registry edit therefore fails HERE, with
// the new digest printed, rather than silently producing a model input nobody
// declared.
//
// The committed file is the artifact both repositories consume. It is bytes, not
// a description of bytes: a consumer that re-serializes it has changed it.
//
// To re-freeze after an intended registry change:
//
//     UPDATE_TOOL_SURFACE=1 npx jest tool-surface-freeze
//
// and commit the rewritten files together with the registry change, because the
// pair is what makes a run's `toolSurfaceSha256` meaningful.

import { createHash } from "crypto";
import fs from "fs";
import path from "path";

import { canonicalRouterToolSurface, toolSchemaV2Json } from "../tool-surface";
import { MVP_TOOLS } from "../../tools/tool-registry";

const SURFACE = path.resolve(__dirname, "../../../../../docs/router-model/tool-surface");
const MANIFEST = path.join(SURFACE, "tool-surface-v2.manifest.json");
const LANGUAGES = ["en", "it"] as const;

interface SurfaceFile {
  path: string;
  language: string;
  bytes: number;
  sha256: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const manifest = (): { toolSchemaVersion: number; files: SurfaceFile[] } =>
  JSON.parse(fs.readFileSync(MANIFEST, "utf8"));

// Writing is opt-in and loud. A test that silently rewrote its own expectation
// would turn the freeze into a rubber stamp.
const rewriting = process.env.UPDATE_TOOL_SURFACE === "1";

describe("the committed tool surface is the registry's own serialization", () => {
  it.each(LANGUAGES)("matches byte for byte in %s", (lang) => {
    const generated = toolSchemaV2Json(lang);
    const file = path.join(SURFACE, `tool-surface-v2.${lang}.json`);

    if (rewriting) {
      fs.writeFileSync(file, generated, "utf8");
    }

    const committed = fs.readFileSync(file, "utf8");
    if (committed !== generated) {
      throw new Error(
        `The ${lang} tool surface has drifted from lib/tools/tool-registry.ts.\n` +
          `Committed sha256 ${sha256(committed)} (${committed.length} bytes)\n` +
          `Registry  sha256 ${sha256(generated)} (${generated.length} bytes)\n` +
          "If the registry change was intended, re-freeze with " +
          "UPDATE_TOOL_SURFACE=1 npx jest tool-surface-freeze and note the new digest " +
          "in docs/router-evaluation.md — a run scored against the old surface is not " +
          "comparable with one scored against the new one.",
      );
    }
  });

  it("records the digest a run reports as toolSurfaceSha256", () => {
    const doc = manifest();
    for (const lang of LANGUAGES) {
      const entry = doc.files.find((f) => f.language === lang);
      expect(entry).toBeDefined();
      const bytes = toolSchemaV2Json(lang);
      // Written by the same rule the manifest states: over the file's exact UTF-8
      // bytes, never over a re-serialization of the parsed document.
      expect(entry!.sha256).toBe(sha256(bytes));
      expect(entry!.bytes).toBe(Buffer.byteLength(bytes, "utf8"));
    }
  });

  it("covers every tool the registry declares, and nothing else", () => {
    // The surface is the registry's, so a tool added to one and not the other is
    // a surface the screen and the dispatcher disagree about.
    const surface = JSON.parse(toolSchemaV2Json("en")) as { name: string }[];
    expect(surface.map((t) => t.name)).toEqual(MVP_TOOLS.map((t) => t.name));
  });

  it("is a document a consumer can read without re-serializing it", () => {
    // Parseable, and its parse is the registry's shape — `format` included,
    // `required` as the declared array. A consumer that rebuilds this from its
    // own idea of the shape has produced different model input.
    const surface = JSON.parse(
      fs.readFileSync(path.join(SURFACE, "tool-surface-v2.en.json"), "utf8"),
    ) as { name: string; description: string; parameters: unknown }[];
    const alarm = surface.find((t) => t.name === "set_alarm");
    expect(alarm).toBeDefined();
    expect(alarm!.parameters).toEqual(MVP_TOOLS.find((t) => t.name === "set_alarm")!.parameters);
  });
});
