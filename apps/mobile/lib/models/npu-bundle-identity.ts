// Identity for a Qualcomm bundle the USER supplied, derived from the bundle's
// own published file name.
//
// The curated path takes its identity from a catalog entry: a known model, a
// known chipset, a known precision. An arbitrary AI Hub export has no entry,
// and Qualcomm can delist a target that a previously published bundle still
// satisfies — so there has to be a way to install one without a card for it.
//
// What this module does NOT do is guess what the bundle is. AI Hub names its
// exports after exactly the facts that matter:
//
//   qwen3_4b_instruct_2507-genie-w4a16-qualcomm_snapdragon_8_elite_gen5.zip
//   └── model ──────────┘  └ runtime  └ precision └ chipset, AI Hub's spelling
//
// so the name is read, not interpreted: the first `-` segment is the model, a
// `w<n>a<n>` segment is the precision, and the last segment carrying the vendor
// prefix is the chipset. Nothing is inferred from a segment that is not there —
// a name with no chipset in it yields NO chipset, and the import is refused
// until the user states one. LODNARB never substitutes this device's own SoC for
// a missing target: that would turn "I don't know what this was built for" into
// "it was built for this phone", which is the one claim the compatibility guard
// exists to check.
//
// The chipset string is passed through to `npuRefusalFor` untouched beyond
// `normalizeChipsetId`, so `snapdragon-8-elite-gen5` and
// `snapdragon-8-elite-gen5-for-galaxy` are the same chip only if the RUNTIME's
// own table says so — see chipset-identity. No alias is written here.

import { normalizeChipsetId } from "./chipset-identity";
import type { NpuCatalogModel } from "./npu-catalog";

/** The org segment for a bundle the user supplied themselves. */
const IMPORTED_PREFIX = "imported/";

export interface ParsedBundleName {
  /** The file name with its `.zip` removed. */
  base: string;
  /** The leading segment — the model, as the exporter named it. */
  model: string;
  /** A `w4a16`-shaped precision segment, or null when the name has none. */
  precision: string | null;
  /** The chipset segment in AI Hub's own spelling, or null. */
  chipset: string | null;
}

/** What the file name says. Null when it is not a `.zip` at all. */
export function parseBundleFileName(name: string): ParsedBundleName | null {
  const file = name.split(/[\/]/).pop() ?? name;
  if (!/\.zip$/i.test(file)) return null;
  const base = file.slice(0, -4).trim();
  const segments = base.split("-").filter((s) => s.length > 0);
  if (segments.length === 0) return null;

  const precision =
    segments.find((s) => /^w\d+a\d+$/i.test(s))?.toLowerCase() ?? null;
  // Last, not first: the chipset is the trailing fact in every AI Hub name,
  // and a model whose own name began with the vendor prefix would otherwise
  // be read as its own target.
  const vendor = [...segments]
    .reverse()
    .find((s) => /^qualcomm[-_]/i.test(s));
  return {
    base,
    model: segments[0],
    precision,
    chipset: vendor ? vendor.replace(/_/g, "-").toLowerCase() : null,
  };
}

function slug(value: string, max: number): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max) || "model"
  );
}

/**
 * The model manager's cache key for this import — and therefore the registry
 * row's `runtimeModelName`, which is what decides whether two installs are the
 * same model or two.
 *
 * Built from model, precision AND chipset, with only the MODEL part truncated.
 * Two exports of one model for two targets must not collide, and truncating
 * the whole string would have collided exactly there:
 * `…elite_gen5` and `…elite_gen5_for_galaxy` share a 68-character prefix.
 *
 * The `imported/` org keeps this space disjoint from the hub's (`qualcomm/`,
 * `ai-hub-models/`) and from the GenieX GGUF spike's (`local/`), so an import
 * can never address — or overwrite — a bundle another path installed.
 */
export function importedBundleModelName(parsed: ParsedBundleName): string {
  const parts = [
    slug(parsed.model, 40),
    parsed.precision,
    parsed.chipset ? slug(parsed.chipset, 64) : null,
  ].filter((p): p is string => p !== null && p.length > 0);
  return `${IMPORTED_PREFIX}${parts.join("-")}`;
}

/** True for a row this import path created. */
export function isImportedBundleName(
  runtimeModelName: string | null | undefined,
): boolean {
  return (runtimeModelName ?? "").startsWith(IMPORTED_PREFIX);
}

export type ImportedBundleSpec =
  | { ok: true; spec: NpuCatalogModel }
  | { ok: false; message: string };

/**
 * The install spec for a picked bundle, or the reason there isn't one.
 *
 * `declaredChipset` is the user's own correction, for the case the file name
 * cannot cover: a renamed export, or an AI Hub spelling this runtime's table
 * does not carry. It is a DECLARATION, not a bypass — whatever ends up here is
 * compared against the device by the same `npuRefusalFor` gate the curated
 * download runs, before anything is unpacked.
 */
export function importedBundleSpec(
  fileName: string,
  declaredChipset?: string | null,
): ImportedBundleSpec {
  const parsed = parseBundleFileName(fileName);
  if (!parsed) {
    return {
      ok: false,
      message:
        "Pick the .zip Qualcomm AI Hub exported. A bundle is a single archive — " +
        "an unpacked folder cannot be chosen from Android's file picker.",
    };
  }

  const target = normalizeChipsetId(declaredChipset) ?? normalizeChipsetId(parsed.chipset);
  if (!target) {
    return {
      ok: false,
      message:
        `"${parsed.base}" does not say which chipset it was built for, and LODNARB will ` +
        "not assume it was this one. Enter the target chipset to import it anyway.",
    };
  }

  return {
    ok: true,
    spec: {
      id: `imported-bundle-${slug(parsed.base, 96)}`,
      displayName: `${parsed.model} (${target})`,
      description: "A Qualcomm bundle imported from this device.",
      modelName: importedBundleModelName(parsed),
      targetSoc: target,
      // No marketing name is known for an imported target, and inventing one
      // would put a guess in a refusal message. The id is what was read.
      socName: parsed.chipset ?? target,
      precision: parsed.precision,
      hub: "AUTO",
      // Every bundle this path accepts is checked for a `qairt` manifest by
      // checkBundle after unpacking; a non-QAIRT archive is refused there.
      artifact: "qairt_context",
      sizeBytesApprox: 0,
      // Unknown, and not invented: the real total is measured at install.
      minRamMb: 0,
      role: "primary",
      // The bundle declares no minimum runtime version. Empty is unparseable
      // to npu-compat, which SKIPS the version gate rather than failing it —
      // the chipset match is what protects this path.
      runtimeVersion: "",
      license: "Unknown — supplied by the user",
    },
  };
}
