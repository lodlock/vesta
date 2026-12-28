import { getConfig, setConfig } from "../storage/database";
import { FALLBACK_LANES, defaultFallbackProfile, emptyFallbackSlots, fallbackLane, type FallbackProfile,
  type FallbackSelection, type FallbackSlots } from "./fallback-profile";

export const FALLBACK_PROFILE_KEY = "fallback_profile_v1";
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const nullableString = (v: unknown) => v === null || typeof v === "string";
const oneOf = (v: unknown, values: readonly string[]) => typeof v === "string" && values.includes(v);

function selection(v: unknown): FallbackSelection | null {
  if (v === null) return null;
  if (!object(v) || !object(v.model)) throw new Error("Invalid fallback model selection.");
  const m = v.model;
  if (!oneOf(v.computeUnit, ["npu", "gpu", "cpu", "hybrid"]) ||
      !oneOf(m.backend, ["llama_cpp", "qualcomm_npu", "geniex_llama_cpp", "bigmoe"]) ||
      !oneOf(m.artifact, ["gguf", "qairt_context", "geniex_bundle"]) ||
      !oneOf(m.trust, ["verified_upstream", "verified_user_checksum", "user_supplied_baseline", "unverified"]) ||
      ["id", "displayName", "filePath"].some((k) => typeof m[k] !== "string" || !m[k]) ||
      ["hfRepo", "hfFile", "sha256", "quant", "targetSoc", "runtimeVersion", "runtimeModelName", "tokenizerPath"].some((k) => !nullableString(m[k])) ||
      typeof m.chipsetOverride !== "boolean" || typeof m.createdAt !== "number" || !Number.isFinite(m.createdAt) ||
      !Array.isArray(m.bundleFiles) || m.bundleFiles.some((f) => !object(f) || typeof f.path !== "string" ||
        !nullableString(f.sha256) || (f.sizeBytes !== undefined && (typeof f.sizeBytes !== "number" || !Number.isFinite(f.sizeBytes))))) {
    throw new Error("Invalid fallback model provenance.");
  }
  // Reconstruct in the same canonical order as fallbackSelection; don't retain unknown fields.
  return { computeUnit: v.computeUnit as FallbackSelection["computeUnit"], model: {
    id: m.id as string, displayName: m.displayName as string, backend: m.backend as FallbackSelection["model"]["backend"],
    artifact: m.artifact as FallbackSelection["model"]["artifact"], filePath: m.filePath as string,
    hfRepo: m.hfRepo as string | null, hfFile: m.hfFile as string | null, sha256: m.sha256 as string | null,
    quant: m.quant as string | null, targetSoc: m.targetSoc as string | null, runtimeVersion: m.runtimeVersion as string | null,
    runtimeModelName: m.runtimeModelName as string | null, tokenizerPath: m.tokenizerPath as string | null,
    trust: m.trust as FallbackSelection["model"]["trust"], chipsetOverride: m.chipsetOverride, createdAt: m.createdAt,
    bundleFiles: m.bundleFiles.map((f) => ({ path: f.path, sha256: f.sha256, ...(f.sizeBytes !== undefined ? { sizeBytes: f.sizeBytes } : {}) })),
  } };
}

export function parseFallbackProfile(raw: string): FallbackProfile {
  const v: unknown = JSON.parse(raw);
  if (!object(v) || v.version !== 1 || !oneOf(v.mode, ["recommended", "custom", "off"]) ||
      typeof v.askBeforeFallback !== "boolean" || !object(v.custom)) throw new Error("Unsupported or invalid fallback profile.");
  const profile = defaultFallbackProfile();
  profile.mode = v.mode as FallbackProfile["mode"];
  profile.askBeforeFallback = v.askBeforeFallback;
  profile.custom = slots(v.custom);
  if (v.customThen !== undefined) {
    if (!object(v.customThen)) throw new Error("Unsupported or invalid fallback profile.");
    profile.customThen = slots(v.customThen);
  }
  return profile;
}

/** Lanes that came with the app's own NPU engine. A list from before has none of them. */
const LATER: readonly string[] = ["npu", "npu_cpu", "gpu_cpu"];

function slots(v: Record<string, unknown>): FallbackSlots {
  const out = emptyFallbackSlots();
  for (const lane of FALLBACK_LANES) {
    const s = v[lane] === undefined && LATER.includes(lane) ? null : selection(v[lane]);
    if (s && fallbackLane({ backend: s.model.backend, computeUnit: s.computeUnit }) !== lane) {
      throw new Error("Fallback selection belongs to a different lane.");
    }
    out[lane] = s;
  }
  return out;
}

/** Read failure/unknown versions surface to UI; never silently overwrite them. */
export async function getFallbackProfile(): Promise<FallbackProfile> {
  const raw = await getConfig(FALLBACK_PROFILE_KEY);
  return raw === null ? defaultFallbackProfile() : parseFallbackProfile(raw);
}
export async function setFallbackProfile(profile: FallbackProfile): Promise<void> {
  const checked = parseFallbackProfile(JSON.stringify(profile));
  await setConfig(FALLBACK_PROFILE_KEY, JSON.stringify(checked));
}
