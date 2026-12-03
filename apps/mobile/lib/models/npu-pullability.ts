// Compatible is not the same as downloadable, and the hub says so.
//
// `listHubModels()` filters on two things — the supported runtime and the
// chipset — and on nothing else. In particular it never checks whether Qualcomm
// distributes a bundle at all. So the catalogue returns models this device
// could run, some of which cannot be downloaded by anyone, and LODNARB offered
// Download for every one of them.
//
// On device that read as a fault: every Qwen entry started downloading, every
// Llama entry and Falcon3 returned `rc=-100000` instantly. The runtime's own
// words, in logcat and nowhere else:
//
//   hub error: No pre-compiled assets available for "Falcon3-7B-Instruct" due
//   to licensing restrictions. Please use the qai-hub-models Python package to
//   manually export the model.
//
// And the rule behind it, from `AiHubSource::plan()`:
//
//   let release_assets_url = &entry.manifest_urls.release_assets;
//   if release_assets_url.is_empty() {
//       return Err(Error::Hub("No pre-compiled assets available …"));
//   }
//
// That is the first thing a pull does. One empty string, checked before any
// network call — which means it is knowable before the button is drawn, and a
// pull for such a model should never be attempted.
//
// ## What this is NOT
//
// Not a license gate: there is no acceptance flow to offer, the asset simply is
// not published. Not a name rule: "every Llama failed" is an observation, not a
// classifier, and Qualcomm can publish a Llama bundle tomorrow. Not
// `supported_runtimes`: a model can advertise the QAIRT runtime and still ship
// nothing, which is exactly the Falcon3 case. The field is
// `manifest_urls.release_assets`, and only that field.
//
// ## Unknown is a real answer
//
// The manifest arrives with the first hub query and is cached under our own
// data directory, where it SURVIVES a restart — so "unknown" is a much smaller
// window than it was, and the cached file is read back before anything is drawn
// (see loadCachedNpuHub). Guessing "not distributed" from an absent manifest
// would still hide a model that works, so a miss stays unknown.
//
// What unknown must never do is render as Install. It did: the row tested
// `!== "manual-export"`, so a state meaning "nobody has looked" drew the same
// button as a state meaning "Qualcomm publishes this". Unknown now has its own
// control and its own sentence — see hubRowAction.

/** One manifest entry, reduced to the identity and the one field that decides. */
export interface PullabilityEntry {
  /** The manifest's `id`, e.g. "falcon3_7b_instruct". */
  id: string;
  /** The manifest's `display_name`, e.g. "Falcon3-7B-Instruct". */
  displayName: string;
  /** Whether `manifest_urls.release_assets` is a non-empty string. */
  hasReleaseAssets: boolean;
}

/** What the native side read out of the cached manifest. */
export interface PullabilityReport {
  manifestExists?: boolean;
  models?: PullabilityEntry[];
  modelCount?: number;
  error?: string | null;
}

export type Pullability =
  /** The hub publishes a bundle. Download is real. */
  | "downloadable"
  /**
   * Qualcomm distributes nothing for this model, to anybody.
   *
   * Named for the fact rather than for the user's remedy. It was
   * "manual-export", after the sentence the runtime raises, and that put the
   * emphasis on a step the user had supposedly skipped — when what the metadata
   * says is that `manifest_urls.release_assets` is the empty string and the AI
   * Hub website has no download for it either. Exporting it yourself is still
   * the way out; it is just not what this state IS.
   */
  | "not-distributed"
  /** No manifest read yet. Behave as before rather than claim either. */
  | "unknown";

/**
 * An index from the report, ready to answer about a hub model name.
 *
 * Null when the report says nothing usable — an absent manifest, a parse
 * failure, an empty list. A caller holding null gets "unknown" for everything,
 * which is the honest state before the first hub query.
 */
export function pullabilityIndex(
  report: PullabilityReport | null | undefined,
): Map<string, boolean> | null {
  const models = report?.models;
  if (!models || models.length === 0) return null;

  const index = new Map<string, boolean>();
  for (const entry of models) {
    // Both keys, lower-cased. `listHubModels()` builds its names as
    // `qualcomm/<display_name>`, but the manifest is also keyed by `id`, and a
    // caller should not have to know which one it is holding.
    if (entry.displayName) index.set(entry.displayName.toLowerCase(), entry.hasReleaseAssets);
    if (entry.id) index.set(entry.id.toLowerCase(), entry.hasReleaseAssets);
  }
  return index;
}

/**
 * Whether the hub will actually hand over this model.
 *
 * @param modelName the hub's own identifier, `qualcomm/<display_name>` or a
 *   bare name. Only the part after the last `/` is matched, because the org
 *   prefix is the hub's and the manifest's key is not.
 */
export function pullabilityOf(
  modelName: string,
  index: Map<string, boolean> | null,
): Pullability {
  if (!index) return "unknown";
  const repo = modelName.slice(modelName.lastIndexOf("/") + 1).trim().toLowerCase();
  if (!repo) return "unknown";

  const direct = index.get(repo);
  if (direct !== undefined) return direct ? "downloadable" : "not-distributed";

  // The manifest's `id` is the display name lower-cased with `-` for `_`, which
  // is a convention rather than a guarantee — so it is tried second, and a miss
  // is still "unknown" rather than a guess.
  const asId = index.get(repo.replace(/-/g, "_"));
  if (asId !== undefined) return asId ? "downloadable" : "not-distributed";

  // In the manifest's model list but under neither spelling we know: say so.
  return "unknown";
}

/** How the three states divide a set of compatible models. */
export interface PullabilityCounts {
  compatible: number;
  downloadable: number;
  notDistributed: number;
  unknown: number;
}

/**
 * The counts the Models screen shows.
 *
 * "14 compatible" on its own was a claim the screen could not support: four of
 * those fourteen could not be downloaded by anybody. Unknown is counted
 * separately and never folded into either of the other two — a number that
 * quietly includes guesses is worse than one that admits what it does not know.
 */
export function countPullability(
  modelNames: string[],
  index: Map<string, boolean> | null,
): PullabilityCounts {
  const counts: PullabilityCounts = {
    compatible: modelNames.length,
    downloadable: 0,
    notDistributed: 0,
    unknown: 0,
  };
  for (const name of modelNames) {
    const state = pullabilityOf(name, index);
    if (state === "downloadable") counts.downloadable += 1;
    else if (state === "not-distributed") counts.notDistributed += 1;
    else counts.unknown += 1;
  }
  return counts;
}

/** The counts as one line, omitting what there is nothing to say about. */
export function describePullabilityCounts(counts: PullabilityCounts): string {
  const parts = [`${counts.compatible} compatible`];
  if (counts.downloadable > 0) parts.push(`${counts.downloadable} directly downloadable`);
  if (counts.notDistributed > 0) {
    parts.push(`${counts.notDistributed} not distributed by Qualcomm`);
  }
  if (counts.unknown > 0) parts.push(`${counts.unknown} not yet known`);
  return parts.join(" · ");
}

/**
 * What a hub row's primary control IS, from what is known about the model.
 *
 * One exhaustive switch over the three states, in one place, because the bug
 * this replaces was a NEGATIVE test — the row drew Install whenever pullability
 * was `!== "manual-export"`, which is true of "unknown", so a cold start
 * advertised a download nobody had established existed. Every state now has to
 * be named to be rendered, and a fourth state added later will fail to compile
 * here rather than silently fall into Install.
 */
export type HubRowAction =
  /** Established: Qualcomm publishes a bundle. */
  | "install"
  /** Established: Qualcomm publishes nothing. */
  | "not-distributed"
  /** Nothing established yet. Asking is the action, not downloading. */
  | "check-availability";

export function hubRowAction(pullability: Pullability): HubRowAction {
  switch (pullability) {
    case "downloadable":
      return "install";
    case "not-distributed":
      return "not-distributed";
    case "unknown":
      return "check-availability";
  }
}

/** What the card says instead of Install, and why. */
export const NOT_DISTRIBUTED_LABEL = "Not distributed by Qualcomm";

export const NOT_DISTRIBUTED_EXPLANATION =
  "Qualcomm publishes no pre-compiled bundle for this model — the AI Hub " +
  "website has none either. Export it yourself with the qai-hub-models Python " +
  "package and add it with Import bundle.";

/** What the card says while nothing is established. Never a download. */
export const CHECK_AVAILABILITY_LABEL = "Check availability";

export const CHECK_AVAILABILITY_EXPLANATION =
  "Whether Qualcomm publishes a bundle for this model has not been checked " +
  "yet. Checking reads Qualcomm's catalogue; nothing is downloaded.";
