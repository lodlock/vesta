// Brief 095: Offline-first module catalog schema, validation, trust, compatibility,
// and user-triggered HTTPS fetch.
//
// Rules enforced:
//   - Offline first: nothing in this module runs automatically or in the background.
//   - Only HTTPS URLs (including after redirects); fixed User-Agent "LODNARB"; no cookies or ids.
//   - "Official" comes strictly from LODNARB's own source URL/id, never from module claims.
//   - Reads both legacy dependency shapes; writes only the canonical shape.
//   - Unknown fields are ignored; unknown schemaVersion is refused with an update message.

import appConfig from "../../app.json";
import { sha256Utf8 } from "../crypto/sha256";
import { t } from "../strings";
import { SUPPORTED_ABI_MAJOR, type Ed25519VerifyFn } from "./manifest";
import type { ModuleRegistryState } from "./registry";
import type { ModuleModelSpec, PinnedPublisherKey } from "./types";

export const OFFICIAL_SOURCE_ID = "lodnarb-official";
export const OFFICIAL_SOURCE_NAME = "LODNARB Official";
export const OFFICIAL_CATALOG_URL =
  "https://raw.githubusercontent.com/lodlock/lodnarb-modules/main/catalog.json";

export const CATALOG_SOURCES_CONFIG_KEY = "engine_module_catalog_sources";
export const CATALOG_CACHE_CONFIG_KEY = "engine_module_catalog_cache";
export const CATALOG_LAST_ANSWER_CONFIG_KEY = "engine_module_catalog_last_answer";
export const CATALOG_PREFS_CONFIG_KEY = "engine_module_catalog_prefs";

export const CATALOG_MAX_INDEX_BYTES = 2 * 1024 * 1024; // 2 MB
export const CATALOG_MAX_EXPLORE_BYTES = 1 * 1024 * 1024; // 1 MB
export const CATALOG_FETCH_TIMEOUT_MS = 15_000;
export const CATALOG_USER_AGENT = "LODNARB";
export const SUPPORTED_RUNTIME = "native-engine";
export const DEFAULT_HOST_VERSION: string = appConfig.expo.version;

const SHA256_RE = /^[0-9a-f]{64}$/;
const HEX_SIG_RE = /^[0-9a-f]{128}$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SUPPORTED_MODALITIES = new Set<string>([
  "text", "image", "audio", "video", "embedding", "custom",
]);

export type CatalogErrorCode =
  | "unsupported_schema"
  | "invalid_json"
  | "html_response"
  | "http_required"
  | "not_found"
  | "too_large"
  | "offline"
  | "timeout"
  | "http_error"
  | "hash_mismatch"
  | "invalid_source"
  | "package_mismatch";

export class CatalogError extends Error {
  constructor(
    readonly code: CatalogErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CatalogError";
  }
}

export interface CatalogSource {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly enabled: boolean;
  readonly isOfficial: boolean;
}

/** Canonical dependency shape (the only shape written by LODNARB). */
export interface CatalogDependency {
  readonly moduleId: string;
  readonly versionRange: string;
  readonly required: boolean;
  readonly capabilities: readonly string[];
  readonly reason: string;
}

export interface CatalogSignature {
  readonly url: string;
  readonly keyId: string;
  readonly algorithm: "Ed25519";
  readonly signatureHex?: string;
}

export interface CatalogRelease {
  readonly version: string;
  readonly channel: "stable" | "beta" | "experimental";
  readonly runtime: string;
  readonly packageUrl: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly minHostVersion: string;
  readonly abiMajor: number;
  readonly chip?: string;
  readonly minHexagonArch?: number;
  readonly minRamBytes?: number;
  readonly dependencies: readonly CatalogDependency[];
  readonly models: readonly ModuleModelSpec[];
  readonly permissions: readonly string[];
  readonly notes: string;
  readonly signature?: CatalogSignature;
}

export interface CatalogModuleEntry {
  readonly id: string;
  readonly name: string;
  readonly shortDescription: string;
  /** Free-text display category (e.g. "Audio & Music"). Never used as a manifest kind check. */
  readonly category: string;
  /** Optional manifest modalities (e.g. ["audio"], ["image"]). Missing means no kind judgement. */
  readonly modalities?: readonly string[];
  readonly tags: readonly string[];
  readonly publisherName: string;
  readonly license: string;
  readonly exploreUrl: string;
  readonly exploreSha256: string;
  readonly releases: readonly CatalogRelease[];
}

export interface CatalogIndex {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly updated: string;
  readonly homepage: string;
  readonly modules: readonly CatalogModuleEntry[];
}

export interface CachedCatalogRecord {
  readonly sourceId: string;
  readonly sourceUrl: string;
  readonly fetchedAt: number;
  readonly index: CatalogIndex;
}

export interface ExplorePermissionInfo {
  readonly requested: readonly string[];
  readonly networkClass: string | null;
  readonly storageAccess: string | null;
  readonly rationale: string | null;
}

export interface ExploreResourceInfo {
  readonly downloadSizeBytes: number | null;
  readonly installedSizeBytes: number | null;
  readonly requiredFreeSpaceBytes: number | null;
  readonly estimatedPeakRamBytes: number | null;
  readonly cpuRequired: boolean | null;
  readonly gpuRequired: boolean | null;
  readonly npuRequired: boolean | null;
}

export interface ExploreSigningInfo {
  readonly algorithm: string | null;
  readonly publisherKeyId: string | null;
  readonly certificateFingerprint: string | null;
  readonly signatureAsset: string | null;
}

export interface ExploreDetails {
  readonly description: string;
  readonly tags: readonly string[];
  readonly publisher: string;
  readonly license: string;
  readonly compatibility: Readonly<Record<string, unknown>>;
  readonly permissions: readonly string[];
  readonly permissionInfo?: ExplorePermissionInfo;
  readonly dependencies: readonly CatalogDependency[];
  readonly models: readonly ModuleModelSpec[];
  readonly resources?: ExploreResourceInfo;
  readonly knownIssues: readonly string[];
  readonly source: string;
  readonly signing: string;
  readonly signingInfo?: ExploreSigningInfo;
}

export function createDefaultCatalogSources(): CatalogSource[] {
  return [
    {
      id: OFFICIAL_SOURCE_ID,
      name: OFFICIAL_SOURCE_NAME,
      url: OFFICIAL_CATALOG_URL,
      enabled: true,
      isOfficial: true,
    },
  ];
}

export function isStrictlyOfficialSource(source: CatalogSource): boolean {
  return (
    source.isOfficial === true &&
    source.id === OFFICIAL_SOURCE_ID &&
    source.url === OFFICIAL_CATALOG_URL
  );
}

export function parseCatalogSources(raw: unknown): CatalogSource[] {
  if (!Array.isArray(raw) || raw.length === 0) return createDefaultCatalogSources();
  const out: CatalogSource[] = [];
  let sawOfficial = false;
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const s = item as Partial<CatalogSource>;
    if (typeof s.id !== "string" || !s.id.trim()) continue;
    if (typeof s.name !== "string" || !s.name.trim()) continue;
    if (typeof s.url !== "string" || !s.url.trim()) continue;
    try {
      validateSourceUrl(s.url);
    } catch {
      continue;
    }
    const isOfficial =
      s.id === OFFICIAL_SOURCE_ID && s.url === OFFICIAL_CATALOG_URL;
    if (isOfficial) sawOfficial = true;
    out.push({
      id: s.id.trim(),
      name: s.name.trim(),
      url: s.url.trim(),
      enabled: s.enabled !== false,
      isOfficial,
    });
  }
  if (!sawOfficial) {
    out.unshift(createDefaultCatalogSources()[0]!);
  }
  return out;
}

export function validateSourceUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CatalogError("invalid_source", t("modules.catalog.invalidUrl"));
  }
  if (parsed.protocol !== "https:") {
    throw new CatalogError("http_required", t("modules.catalog.httpsOnly"));
  }
  if (parsed.username || parsed.password) {
    throw new CatalogError("invalid_source", t("modules.catalog.invalidUrl"));
  }
  return parsed;
}

/** Brief 096 C6: Normalizes a catalog URL so re-adding the same source matches installed modules. */
export function normalizeCatalogUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol === "https:" && parsed.port === "443") parsed.port = "";
    parsed.hash = "";
    const out = parsed.toString();
    return out.endsWith("/") && parsed.pathname !== "/" ? out.slice(0, -1) : out.replace(/\/+$/, "");
  } catch {
    return rawUrl.trim().toLowerCase().replace(/\/+$/, "");
  }
}

/** Brief 096 C8: Maps native Android rejection codes to our own strings; never leaks system text or hostnames. */
export function mapNativeCatalogError(err: unknown): CatalogError {
  if (err instanceof CatalogError) return err;
  const code =
    err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  switch (code) {
    case "MODULE_OFFLINE":
      return new CatalogError("offline", t("modules.catalog.offline"));
    case "MODULE_TIMEOUT":
      return new CatalogError("timeout", t("modules.catalog.timeout"));
    case "MODULE_NOT_FOUND":
      return new CatalogError("not_found", t("modules.catalog.notPublishedYet"));
    case "MODULE_INSECURE_URL":
      return new CatalogError("http_required", t("modules.catalog.httpsOnly"));
    case "MODULE_TOO_LARGE":
      return new CatalogError("too_large", t("modules.catalog.tooLarge"));
    case "MODULE_HASH_MISMATCH":
      return new CatalogError("hash_mismatch", t("modules.catalog.hashMismatch"));
    case "MODULE_DOWNLOAD_FAILED":
      return new CatalogError("http_error", t("modules.catalog.downloadFailed"));
    case "MODULE_NO_SPACE":
      return new CatalogError("http_error", t("modules.catalog.noSpace"));
    default:
      return new CatalogError("offline", t("modules.catalog.downloadFailed"));
  }
}

/**
 * Brief 103 #4: True when the error means the remote server actually answered
 * (e.g. 404, HTTP error, HTML page, invalid JSON, unsupported schema, too large, hash mismatch),
 * as opposed to no answer (offline, timeout, or refused locally before connecting).
 */
export function isServerAnswerCatalogError(code: CatalogErrorCode): boolean {
  return (
    code === "not_found" ||
    code === "http_error" ||
    code === "html_response" ||
    code === "invalid_json" ||
    code === "unsupported_schema" ||
    code === "too_large" ||
    code === "hash_mismatch"
  );
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/**
 * Reads both legacy dependency shapes and the canonical shape:
 *   - Legacy A (22 entries): { id, capabilities[], versionRange?, required?, reason? }
 *   - Legacy B (11 entries): { moduleId, requiredCapabilities[]?, optionalCapabilities[]?, ... }
 *   - Canonical: { moduleId, versionRange, required, capabilities[], reason }
 */
export function normalizeCatalogDependencies(raw: unknown): CatalogDependency[] {
  if (!Array.isArray(raw)) return [];
  const out: CatalogDependency[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const d = item as Record<string, unknown>;
    const moduleId =
      typeof d.moduleId === "string" && d.moduleId.trim()
        ? d.moduleId.trim()
        : typeof d.id === "string" && d.id.trim()
          ? d.id.trim()
          : "";
    if (!moduleId) continue;
    const caps = new Set<string>();
    for (const c of asStringArray(d.capabilities)) caps.add(c);
    for (const c of asStringArray(d.requiredCapabilities)) caps.add(c);
    for (const c of asStringArray(d.optionalCapabilities)) caps.add(c);
    out.push({
      moduleId,
      versionRange:
        typeof d.versionRange === "string" && d.versionRange.trim() ? d.versionRange.trim() : "*",
      required: typeof d.required === "boolean" ? d.required : true,
      capabilities: Array.from(caps),
      reason: typeof d.reason === "string" ? d.reason : "",
    });
  }
  return out;
}

/** Writes strictly the canonical dependency shape. */
export function serializeCatalogDependency(dep: CatalogDependency): CatalogDependency {
  return {
    moduleId: dep.moduleId,
    versionRange: dep.versionRange || "*",
    required: Boolean(dep.required),
    capabilities: [...dep.capabilities],
    reason: dep.reason || "",
  };
}

function parseModels(raw: unknown): ModuleModelSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: ModuleModelSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const m = item as Partial<ModuleModelSpec>;
    if (
      typeof m.id !== "string" || !m.id.trim() ||
      typeof m.fileName !== "string" || !m.fileName.trim() ||
      typeof m.sizeBytes !== "number" || !Number.isFinite(m.sizeBytes) || m.sizeBytes < 0 ||
      typeof m.sha256 !== "string" || !SHA256_RE.test(m.sha256.toLowerCase()) ||
      typeof m.sourceUrl !== "string" || !m.sourceUrl.trim()
    ) {
      continue;
    }
    out.push({
      id: m.id.trim(),
      fileName: m.fileName.trim(),
      sizeBytes: Math.round(m.sizeBytes),
      sha256: m.sha256.toLowerCase(),
      sourceUrl: m.sourceUrl.trim(),
      licenseSpdx: typeof m.licenseSpdx === "string" && m.licenseSpdx.trim() ? m.licenseSpdx.trim() : "UNKNOWN",
      ...(typeof m.label === "string" && m.label.trim() ? { label: m.label.trim() } : {}),
    });
  }
  return out;
}

function parseSignature(raw: unknown): CatalogSignature | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const s = raw as Record<string, unknown>;
  if (
    typeof s.url !== "string" || !s.url.trim() ||
    typeof s.keyId !== "string" || !s.keyId.trim() ||
    s.algorithm !== "Ed25519"
  ) {
    return undefined;
  }
  return {
    url: s.url.trim(),
    keyId: s.keyId.trim(),
    algorithm: "Ed25519",
    ...(typeof s.signatureHex === "string" && s.signatureHex.trim()
      ? { signatureHex: s.signatureHex.trim().toLowerCase() }
      : {}),
  };
}

function parseRelease(raw: unknown): CatalogRelease | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.version !== "string" || !SEMVER_RE.test(r.version) ||
    typeof r.packageUrl !== "string" || !r.packageUrl.trim() ||
    typeof r.sizeBytes !== "number" || !Number.isFinite(r.sizeBytes) || r.sizeBytes < 0 ||
    typeof r.sha256 !== "string" || !SHA256_RE.test(r.sha256.toLowerCase())
  ) {
    return null;
  }
  const channel =
    r.channel === "beta" || r.channel === "experimental" ? r.channel : "stable";
  const sig = parseSignature(r.signature);
  return {
    version: r.version,
    channel,
    runtime: typeof r.runtime === "string" && r.runtime.trim() ? r.runtime.trim() : SUPPORTED_RUNTIME,
    packageUrl: r.packageUrl.trim(),
    sizeBytes: Math.round(r.sizeBytes),
    sha256: r.sha256.toLowerCase(),
    minHostVersion:
      typeof r.minHostVersion === "string" && SEMVER_RE.test(r.minHostVersion)
        ? r.minHostVersion
        : "0.0.0",
    abiMajor: typeof r.abiMajor === "number" && Number.isFinite(r.abiMajor) ? r.abiMajor : SUPPORTED_ABI_MAJOR,
    ...(typeof r.chip === "string" && r.chip.trim() ? { chip: r.chip.trim() } : {}),
    ...(typeof r.minHexagonArch === "number" && Number.isFinite(r.minHexagonArch)
      ? { minHexagonArch: r.minHexagonArch }
      : {}),
    ...(typeof r.minRamBytes === "number" && Number.isFinite(r.minRamBytes) && r.minRamBytes >= 0
      ? { minRamBytes: Math.round(r.minRamBytes) }
      : {}),
    dependencies: normalizeCatalogDependencies(r.dependencies),
    models: parseModels(r.models),
    permissions: asStringArray(r.permissions),
    notes: typeof r.notes === "string" ? r.notes : "",
    ...(sig ? { signature: sig } : {}),
  };
}

export function parseCatalogIndex(input: unknown): CatalogIndex {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CatalogError("invalid_json", t("modules.catalog.invalidJson"));
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new CatalogError(
      "unsupported_schema",
      t("modules.catalog.unsupportedSchema", { version: String(obj.schemaVersion) }),
    );
  }
  if (typeof obj.id !== "string" || !obj.id.trim()) {
    throw new CatalogError("invalid_json", t("modules.catalog.invalidJson"));
  }
  if (typeof obj.name !== "string" || !obj.name.trim()) {
    throw new CatalogError("invalid_json", t("modules.catalog.invalidJson"));
  }
  const revision = typeof obj.revision === "number" && Number.isFinite(obj.revision) ? Math.floor(obj.revision) : -1;
  if (revision < 0) {
    throw new CatalogError("invalid_json", t("modules.catalog.invalidJson"));
  }
  const modules: CatalogModuleEntry[] = [];
  if (Array.isArray(obj.modules)) {
    for (const rawEntry of obj.modules) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const e = rawEntry as Record<string, unknown>;
      if (typeof e.id !== "string" || !e.id.trim()) continue;
      const releases = Array.isArray(e.releases)
        ? e.releases.map(parseRelease).filter((x): x is CatalogRelease => x !== null)
        : [];
      const modalities = asStringArray(e.modalities);
      modules.push({
        id: e.id.trim(),
        name: typeof e.name === "string" && e.name.trim() ? e.name.trim() : e.id.trim(),
        shortDescription: typeof e.shortDescription === "string" ? e.shortDescription : "",
        category: typeof e.category === "string" && e.category.trim() ? e.category.trim() : "custom",
        ...(modalities.length > 0 ? { modalities } : {}),
        tags: asStringArray(e.tags),
        publisherName: typeof e.publisherName === "string" ? e.publisherName : "",
        license: typeof e.license === "string" && e.license.trim() ? e.license.trim() : "UNKNOWN",
        exploreUrl: typeof e.exploreUrl === "string" ? e.exploreUrl.trim() : "",
        exploreSha256:
          typeof e.exploreSha256 === "string" && SHA256_RE.test(e.exploreSha256.toLowerCase())
            ? e.exploreSha256.toLowerCase()
            : "",
        releases,
      });
    }
  }
  return {
    schemaVersion: 1,
    id: obj.id.trim(),
    name: obj.name.trim(),
    revision,
    updated: typeof obj.updated === "string" ? obj.updated : "",
    homepage: typeof obj.homepage === "string" ? obj.homepage : "",
    modules,
  };
}

function nullableNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function nullableBoolean(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function nullableString(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function parseExploreDetails(input: unknown): ExploreDetails {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CatalogError("invalid_json", t("modules.catalog.invalidJson"));
  }
  const obj = input as Record<string, unknown>;
  const pub =
    typeof obj.publisher === "string"
      ? obj.publisher
      : obj.publisher && typeof obj.publisher === "object" && typeof (obj.publisher as { name?: unknown }).name === "string"
        ? (obj.publisher as { name: string }).name
        : "";
  // Brief 096 C2: Support both plain string license and 0.1.0-draft { codeLicense, licenseUrl, ... }.
  let license = "UNKNOWN";
  if (typeof obj.license === "string" && obj.license.trim()) {
    license = obj.license.trim();
  } else if (obj.license && typeof obj.license === "object" && !Array.isArray(obj.license)) {
    const lic = obj.license as Record<string, unknown>;
    license = nullableString(lic.codeLicense) ?? nullableString(lic.licenseSpdx) ?? nullableString(lic.licenseUrl) ?? "UNKNOWN";
  } else if (typeof obj.licenseSpdx === "string" && obj.licenseSpdx.trim()) {
    license = obj.licenseSpdx.trim();
  }
  // Brief 096 C2: Support both string[] permissions and 0.1.0-draft { requested, networkClass, storageAccess, rationale }.
  let permissions: string[] = [];
  let permissionInfo: ExplorePermissionInfo | undefined;
  if (Array.isArray(obj.permissions)) {
    permissions = asStringArray(obj.permissions);
  } else if (obj.permissions && typeof obj.permissions === "object") {
    const p = obj.permissions as Record<string, unknown>;
    const requested = asStringArray(p.requested);
    permissionInfo = {
      requested,
      networkClass: nullableString(p.networkClass),
      storageAccess: nullableString(p.storageAccess),
      rationale: nullableString(p.rationale),
    };
    permissions = [...requested];
  }
  // Brief 096 C2: Support both string source and 0.1.0-draft { repositoryUrl, releasePageUrl, ... }.
  let source = "";
  if (typeof obj.source === "string") {
    source = obj.source;
  } else if (obj.source && typeof obj.source === "object" && !Array.isArray(obj.source)) {
    const s = obj.source as Record<string, unknown>;
    source =
      nullableString(s.repositoryUrl) ??
      nullableString(s.sourceUrl) ??
      nullableString(s.releasePageUrl) ??
      nullableString(s.releaseIndexUrl) ??
      nullableString(s.documentationUrl) ??
      "";
  } else if (typeof obj.sourceUrl === "string") {
    source = obj.sourceUrl;
  }
  // Brief 096 C2: Support both string signing and 0.1.0-draft { algorithm, publisherKeyId, ... }.
  let signing = "";
  let signingInfo: ExploreSigningInfo | undefined;
  if (typeof obj.signing === "string") {
    signing = obj.signing;
  } else if (obj.signing && typeof obj.signing === "object" && !Array.isArray(obj.signing)) {
    const sg = obj.signing as Record<string, unknown>;
    signingInfo = {
      algorithm: nullableString(sg.algorithm),
      publisherKeyId: nullableString(sg.publisherKeyId),
      certificateFingerprint: nullableString(sg.certificateFingerprint),
      signatureAsset: nullableString(sg.signatureAsset),
    };
    signing = signingInfo.algorithm ?? "";
  }
  // Brief 096 C2: Read resource sizes/requirements when present.
  let resources: ExploreResourceInfo | undefined;
  if (obj.resources && typeof obj.resources === "object" && !Array.isArray(obj.resources)) {
    const r = obj.resources as Record<string, unknown>;
    resources = {
      downloadSizeBytes: nullableNumber(r.downloadSizeBytes),
      installedSizeBytes: nullableNumber(r.installedSizeBytes),
      requiredFreeSpaceBytes: nullableNumber(r.requiredFreeSpaceBytes),
      estimatedPeakRamBytes: nullableNumber(r.estimatedPeakRamBytes),
      cpuRequired: nullableBoolean(r.cpuRequired),
      gpuRequired: nullableBoolean(r.gpuRequired),
      npuRequired: nullableBoolean(r.npuRequired),
    };
  }
  return {
    description: typeof obj.description === "string" ? obj.description : "",
    tags: asStringArray(obj.tags),
    publisher: pub,
    license,
    compatibility:
      obj.compatibility && typeof obj.compatibility === "object" && !Array.isArray(obj.compatibility)
        ? (obj.compatibility as Record<string, unknown>)
        : {},
    permissions,
    ...(permissionInfo ? { permissionInfo } : {}),
    dependencies: normalizeCatalogDependencies(obj.dependencies),
    models: parseModels(obj.models ?? obj.modelsNeeded ?? obj.modelRequirements),
    ...(resources ? { resources } : {}),
    knownIssues: asStringArray(obj.knownIssues),
    source,
    signing,
    ...(signingInfo ? { signingInfo } : {}),
  };
}

/** Never replaces a cached catalog with an equal or lower revision from the same source. */
export function shouldReplaceCachedCatalog(
  existing: CachedCatalogRecord | null,
  incoming: CatalogIndex,
): boolean {
  if (!existing) return true;
  return incoming.revision > existing.index.revision;
}

export function resolveCatalogTrust(
  release: CatalogRelease,
  source: CatalogSource,
  pinnedKeys: readonly PinnedPublisherKey[],
  verifyEd25519?: Ed25519VerifyFn,
): {
  readonly isOfficial: boolean;
  readonly sourceLabel: string;
  readonly trustState: "signed_trusted" | "unsigned" | "untrusted_key" | "invalid_signature";
} {
  const isOfficial = isStrictlyOfficialSource(source);
  const sourceLabel = isOfficial ? OFFICIAL_SOURCE_NAME : source.name;
  const sig = release.signature;
  if (!sig || pinnedKeys.length === 0) {
    return { isOfficial, sourceLabel, trustState: "unsigned" };
  }
  const key = pinnedKeys.find((k) => k.keyId === sig.keyId);
  if (!key) {
    return { isOfficial, sourceLabel, trustState: "untrusted_key" };
  }
  if (!sig.signatureHex || !HEX_SIG_RE.test(sig.signatureHex) || !verifyEd25519) {
    return { isOfficial, sourceLabel, trustState: "unsigned" };
  }
  const ok = verifyEd25519(release.sha256, sig.signatureHex, key.publicKeyHex);
  return {
    isOfficial,
    sourceLabel,
    trustState: ok ? "signed_trusted" : "invalid_signature",
  };
}

export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i += 1) {
    const da = Number.parseInt(ma[i]!, 10);
    const db = Number.parseInt(mb[i]!, 10);
    if (da !== db) return da < db ? -1 : 1;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa.localeCompare(pb);
}

export interface HostCompatibilityInfo {
  readonly hostVersion?: string;
  readonly abiMajor?: number;
  readonly chip?: string | null;
  readonly availableRamBytes?: number | null;
  /** Optional manifest kind/modality; missing means make no kind judgement (Brief 096 C1). */
  readonly kind?: string;
  readonly modalities?: readonly string[];
  /** Brief 096 C3: Include beta and experimental releases (default false = stable only). */
  readonly includePrerelease?: boolean;
}

export interface CatalogCompatibility {
  readonly runnable: boolean;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
}

export function checkReleaseCompatibility(
  release: CatalogRelease,
  host: HostCompatibilityInfo = {},
): CatalogCompatibility {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const hostVersion = host.hostVersion ?? DEFAULT_HOST_VERSION;
  const abiMajor = host.abiMajor ?? SUPPORTED_ABI_MAJOR;

  if (release.runtime !== SUPPORTED_RUNTIME) {
    blockers.push(t("modules.catalog.unsupportedRuntime"));
  }
  if (release.abiMajor !== abiMajor) {
    blockers.push(
      t("modules.catalog.incompatibleAbi", {
        required: release.abiMajor,
        host: abiMajor,
      }),
    );
  }
  if (compareSemver(hostVersion, release.minHostVersion) < 0) {
    blockers.push(
      t("modules.catalog.requiresHostVersion", {
        version: release.minHostVersion,
      }),
    );
  }
  // Brief 096 C1: Only check explicit manifest modalities/kind — never free-text display category.
  if (host.modalities && host.modalities.length > 0) {
    for (const mod of host.modalities) {
      if (!SUPPORTED_MODALITIES.has(mod)) {
        blockers.push(t("modules.catalog.unsupportedKind", { kind: mod }));
      }
    }
  } else if (host.kind && !SUPPORTED_MODALITIES.has(host.kind)) {
    blockers.push(t("modules.catalog.unsupportedKind", { kind: host.kind }));
  }
  // Brief 095 §6: Unknown chip or memory limits WARN rather than block.
  if (release.chip) {
    if (!host.chip || host.chip.toUpperCase() !== release.chip.toUpperCase()) {
      warnings.push(
        t("modules.catalog.chipWarning", {
          chip: release.chip,
        }),
      );
    }
  }
  if (
    typeof release.minRamBytes === "number" &&
    release.minRamBytes > 0 &&
    typeof host.availableRamBytes === "number" &&
    host.availableRamBytes > 0 &&
    host.availableRamBytes < release.minRamBytes
  ) {
    warnings.push(
      t("modules.catalog.lowMemoryWarning", {
        requiredMb: Math.round(release.minRamBytes / (1024 * 1024)),
      }),
    );
  }
  return { runnable: blockers.length === 0, blockers, warnings };
}

export interface CatalogModuleStatus {
  readonly state: "installed" | "update_available" | "other_source" | "not_installed" | "incompatible";
  readonly latestRelease: CatalogRelease | null;
  readonly newerIncompatible: { readonly release: CatalogRelease; readonly blockers: readonly string[] } | null;
  readonly installedVersion: string | null;
  readonly installedSourceId: string | null;
  readonly compatibility: CatalogCompatibility | null;
}

export function checkCatalogModuleStatus(
  entry: CatalogModuleEntry,
  source: CatalogSource,
  registry: ModuleRegistryState,
  host: HostCompatibilityInfo = {},
): CatalogModuleStatus {
  // Brief 096 C3: Filter to stable unless user opted into beta/experimental.
  const includePrerelease = host.includePrerelease === true;
  const candidates = entry.releases
    .filter((r) => includePrerelease || r.channel === "stable")
    .sort((a, b) => compareSemver(b.version, a.version));
  // Brief 096 C1: Never pass free-text entry.category as kind; use explicit modalities only.
  const hostForEntry: HostCompatibilityInfo = {
    ...host,
    ...(entry.modalities && entry.modalities.length > 0 ? { modalities: entry.modalities } : {}),
  };
  let chosen: CatalogRelease | null = null;
  let chosenCompat: CatalogCompatibility | null = null;
  let newerIncompatible: { release: CatalogRelease; blockers: readonly string[] } | null = null;
  for (const r of candidates) {
    const c = checkReleaseCompatibility(r, hostForEntry);
    if (c.runnable) {
      chosen = r;
      chosenCompat = c;
      break;
    } else if (!newerIncompatible) {
      newerIncompatible = { release: r, blockers: c.blockers };
    }
  }
  const latest = chosen ?? candidates[0] ?? null;
  const compat = chosenCompat ?? (latest ? checkReleaseCompatibility(latest, hostForEntry) : null);
  const installedEntry = registry.modules[entry.id];
  const activeVer = installedEntry?.currentVersion
    ? installedEntry.versions[installedEntry.currentVersion] ?? null
    : null;

  if (!activeVer) {
    if (!chosen || !chosenCompat?.runnable) {
      return {
        state: "incompatible",
        latestRelease: latest,
        newerIncompatible,
        installedVersion: null,
        installedSourceId: null,
        compatibility: compat,
      };
    }
    return {
      state: "not_installed",
      latestRelease: chosen,
      newerIncompatible,
      installedVersion: null,
      installedSourceId: null,
      compatibility: chosenCompat,
    };
  }

  const installedSourceId = activeVer.sourceId ?? null;
  // Brief 096 C6: Compare by normalized source URL when present (fallback to sourceId for older records).
  const sameSource = activeVer.sourceUrl
    ? normalizeCatalogUrl(activeVer.sourceUrl) === normalizeCatalogUrl(source.url)
    : installedSourceId === source.id;
  if (!sameSource) {
    // Brief 095 §5: Same id from another source or file is flagged and asked about, never silent.
    return {
      state: "other_source",
      latestRelease: latest,
      newerIncompatible,
      installedVersion: activeVer.version,
      installedSourceId,
      compatibility: compat,
    };
  }

  if (chosen && chosenCompat?.runnable && compareSemver(chosen.version, activeVer.version) > 0) {
    return {
      state: "update_available",
      latestRelease: chosen,
      newerIncompatible,
      installedVersion: activeVer.version,
      installedSourceId,
      compatibility: chosenCompat,
    };
  }

  return {
    state: "installed",
    latestRelease: latest,
    newerIncompatible,
    installedVersion: activeVer.version,
    installedSourceId,
    compatibility: compat,
  };
}

export function verifyDownloadedPackageMatchesEntry(
  entry: CatalogModuleEntry,
  release: CatalogRelease,
  manifest: { id: string; version: string },
  packageSha256: string,
  sizeBytes: number,
): void {
  if (manifest.id !== entry.id) {
    throw new CatalogError(
      "package_mismatch",
      t("modules.catalog.packageIdMismatch", { expected: entry.id, actual: manifest.id }),
    );
  }
  if (manifest.version !== release.version) {
    throw new CatalogError(
      "package_mismatch",
      t("modules.catalog.packageVersionMismatch", { expected: release.version, actual: manifest.version }),
    );
  }
  if (release.sizeBytes > 0 && sizeBytes !== release.sizeBytes) {
    throw new CatalogError(
      "package_mismatch",
      t("modules.catalog.packageSizeMismatch"),
    );
  }
  if (packageSha256.toLowerCase() !== release.sha256.toLowerCase()) {
    throw new CatalogError("hash_mismatch", t("modules.catalog.hashMismatch"));
  }
}

export interface CatalogFetchOptions {
  fetchFn?: typeof fetch;
  nativeFetchText?: (url: string, maxBytes: number, expectedSha256?: string | null) => Promise<string>;
  timeoutMs?: number;
}

function byteLengthUtf8(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function looksLikeHtml(text: string, contentType: string | null): boolean {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml")) return true;
  const head = text.trimStart().slice(0, 64).toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html");
}

/**
 * Fetches bounded JSON text over HTTPS with fixed User-Agent "LODNARB",
 * no cookies/credentials, redirect-to-HTTP refusal, size cap, timeout,
 * and plain offline/404 messages.
 */
export async function fetchCatalogJson(
  url: string,
  maxBytes: number,
  opts: CatalogFetchOptions & { expectedSha256?: string | null } = {},
): Promise<unknown> {
  validateSourceUrl(url);

  if (opts.nativeFetchText && !opts.fetchFn) {
    let raw: string;
    try {
      raw = await opts.nativeFetchText(url, maxBytes, opts.expectedSha256 ?? null);
    } catch (err) {
      throw mapNativeCatalogError(err);
    }
    if (byteLengthUtf8(raw) > maxBytes) {
      throw new CatalogError("too_large", t("modules.catalog.tooLarge"));
    }
    if (looksLikeHtml(raw, null)) {
      throw new CatalogError("html_response", t("modules.catalog.htmlResponse"));
    }
    if (opts.expectedSha256 && sha256Utf8(raw) !== opts.expectedSha256.toLowerCase()) {
      throw new CatalogError("hash_mismatch", t("modules.catalog.hashMismatch"));
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new CatalogError("invalid_json", t("modules.catalog.invalidJson"));
    }
  }

  const fetchImpl = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? CATALOG_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      headers: {
        "User-Agent": CATALOG_USER_AGENT,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === "AbortError") {
      throw new CatalogError("timeout", t("modules.catalog.timeout"));
    }
    throw new CatalogError("offline", t("modules.catalog.offline"));
  }
  clearTimeout(timer);

  // Check final URL after any redirect: HTTPS only!
  if (res.url) {
    validateSourceUrl(res.url);
  }
  if (res.status === 404) {
    throw new CatalogError("not_found", t("modules.catalog.notPublishedYet"));
  }
  if (!res.ok) {
    throw new CatalogError("http_error", t("modules.catalog.httpError", { status: res.status }));
  }
  const ct = res.headers?.get("content-type") ?? null;
  const cl = Number(res.headers?.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new CatalogError("too_large", t("modules.catalog.tooLarge"));
  }
  const body = await res.text();
  if (byteLengthUtf8(body) > maxBytes) {
    throw new CatalogError("too_large", t("modules.catalog.tooLarge"));
  }
  if (looksLikeHtml(body, ct)) {
    throw new CatalogError("html_response", t("modules.catalog.htmlResponse"));
  }
  if (opts.expectedSha256) {
    const actual = sha256Utf8(body);
    if (actual !== opts.expectedSha256.toLowerCase()) {
      throw new CatalogError("hash_mismatch", t("modules.catalog.hashMismatch"));
    }
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new CatalogError("invalid_json", t("modules.catalog.invalidJson"));
  }
}

export async function fetchCatalogIndex(
  source: CatalogSource,
  opts: CatalogFetchOptions = {},
): Promise<CatalogIndex> {
  const json = await fetchCatalogJson(source.url, CATALOG_MAX_INDEX_BYTES, opts);
  return parseCatalogIndex(json);
}

export async function fetchExploreDetails(
  entry: CatalogModuleEntry,
  opts: CatalogFetchOptions = {},
): Promise<ExploreDetails> {
  if (!entry.exploreUrl) {
    throw new CatalogError("invalid_source", t("modules.catalog.invalidUrl"));
  }
  const json = await fetchCatalogJson(entry.exploreUrl, CATALOG_MAX_EXPLORE_BYTES, {
    ...opts,
    expectedSha256: entry.exploreSha256 || null,
  });
  return parseExploreDetails(json);
}
