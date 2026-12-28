/**
 * Which diagnostics sections start open, and how expansion state changes.
 *
 * Pure, and deliberately separate from the screen: expansion is PRESENTATION
 * and nothing else. Nothing here reads a runtime, gathers a snapshot, runs a
 * probe, loads a model or writes to the database, and nothing here is consulted
 * when either report is built — `reportSections` in app/diagnostics.tsx takes
 * the gathered state and never this state, so a collapsed section cannot
 * shorten the exported full report. There is a test for exactly that.
 *
 * ## Why `all` is a tri-state rather than a map of every id
 *
 * The screen's sections are known statically, but the execution-plan groups are
 * derived from the snapshot — how many candidates, how many receipts, whether
 * there is a compute-evidence row at all. A map of booleans would therefore
 * have to be rebuilt whenever the snapshot changed, and rebuilding it is how a
 * user's expansion gets silently thrown away on a refresh.
 *
 * So state is an override map plus one bulk answer, and resolution is
 * `override ?? all ?? the section's own default`. "Expand all" is one field,
 * covers ids nobody has enumerated, and survives a refresh.
 */

/** Every section the screen can collapse, in the order it renders them. */
export type DiagnosticsSectionId =
  | "build"
  | "foreground-turn"
  | "extraction-run"
  | "qualcomm-runtime"
  | "qualcomm-hub"
  | "hub-probe"
  | "geniex-spike"
  | "backends"
  | "startup"
  | "current-model"
  | "app-ends"
  | "engine-ownership"
  | "fallback-stickiness"
  | "fallback-execution"
  | "turn-trace"
  | "assist-turn"
  | "storage";

export interface DiagnosticsSectionSpec {
  id: DiagnosticsSectionId;
  /** The header text. Also what the collapsed row is identified by on screen. */
  title: string;
  /**
   * Whether this section is open before anyone touches it.
   *
   * Open means "a reader opening this screen to answer "what state is this
   * device in" needs this without a tap": which APK, what is loaded now, what
   * the last turn cost, and whether the Qualcomm runtime exists at all.
   * Everything detail-heavy — per-backend field dumps, the startup breakdown,
   * hub inventory counts, the GenieX spike harness, assistant-turn timings —
   * starts closed, with its one-line headline doing the work instead.
   */
  defaultExpanded: boolean;
}

export const DIAGNOSTICS_SECTIONS: readonly DiagnosticsSectionSpec[] = [
  { id: "build", title: "Build", defaultExpanded: true },
  { id: "foreground-turn", title: "Last foreground turn", defaultExpanded: true },
  { id: "extraction-run", title: "Last background extraction", defaultExpanded: false },
  { id: "qualcomm-runtime", title: "Qualcomm runtime", defaultExpanded: true },
  { id: "qualcomm-hub", title: "Qualcomm Hub", defaultExpanded: false },
  { id: "hub-probe", title: "Hub identity probe", defaultExpanded: false },
  { id: "geniex-spike", title: "GenieX llama.cpp (spike)", defaultExpanded: false },
  { id: "backends", title: "Backends", defaultExpanded: false },
  { id: "startup", title: "Startup", defaultExpanded: false },
  { id: "current-model", title: "Current model & runtime", defaultExpanded: true },
  { id: "app-ends", title: "Ends of the app", defaultExpanded: false },
  // Closed by default: the common answer is "nothing owns the engine", which is
  // what the headline says. It carries `attention` for a confirmation parked on
  // a turn that has gone, because approving one of those cannot execute and the
  // user has no other way to find that out. See `engineOwnershipSummary`.
  { id: "engine-ownership", title: "Engine ownership", defaultExpanded: false },
  // Closed by default: the common answer is "no sticky fallback", which the
  // headline says. It carries `attention` when the SELECTED model is not
  // loaded and nothing accounts for it — the one state in this area that is a
  // defect rather than a policy, and one the user has no other way to see.
  // See `fallbackStickinessSummary`.
  { id: "fallback-stickiness", title: "Fallback stickiness", defaultExpanded: false },
  // Closed by default, and the headline does the work. It is the right default
  // because the common answer is "the primary answered" — but the headline
  // carries `attention` for every blocked or failed outcome, so a closed
  // section still shows a refusal conspicuously. See `fallbackHeadline`.
  { id: "fallback-execution", title: "Last fallback execution", defaultExpanded: false },
  // Closed by default for the same reason, and with the same escape hatch: the
  // headline carries `attention` when a turn re-generated an earlier turn's raw
  // output, which is the shape of a stale-session bug and must not need a tap
  // to be noticed. See `turnTraceHeadline`.
  { id: "turn-trace", title: "Recent turns (raw → parsed → rendered)", defaultExpanded: false },
  { id: "assist-turn", title: "Last assistant turn", defaultExpanded: false },
  { id: "storage", title: "Storage", defaultExpanded: false },
];

const BY_ID: Record<string, DiagnosticsSectionSpec> = Object.fromEntries(
  DIAGNOSTICS_SECTIONS.map((s) => [s.id, s]),
);

export function diagnosticsSection(id: DiagnosticsSectionId): DiagnosticsSectionSpec {
  return BY_ID[id];
}

export interface CollapseState {
  /** Sections the user has toggled individually, newest answer wins. */
  readonly overrides: Readonly<Record<string, boolean>>;
  /**
   * The last bulk answer, or null when per-section defaults still apply.
   *
   * Applies to ids this state has never seen, which is the point: "Collapse
   * all" must close a candidate group that does not exist until the next
   * snapshot adds it.
   */
  readonly all: boolean | null;
}

export const INITIAL_COLLAPSE: CollapseState = { overrides: {}, all: null };

export function isSectionExpanded(
  state: CollapseState,
  id: string,
  defaultExpanded: boolean,
): boolean {
  const override = state.overrides[id];
  if (override !== undefined) return override;
  return state.all ?? defaultExpanded;
}

export function toggleSection(
  state: CollapseState,
  id: string,
  defaultExpanded: boolean,
): CollapseState {
  return {
    all: state.all,
    overrides: { ...state.overrides, [id]: !isSectionExpanded(state, id, defaultExpanded) },
  };
}

/**
 * Open everything, including sections this state has never named.
 *
 * The overrides are DROPPED rather than rewritten: keeping them would mean
 * enumerating ids, and the one id that matters is the one the next snapshot
 * introduces.
 */
export function expandAllSections(): CollapseState {
  return { overrides: {}, all: true };
}

export function collapseAllSections(): CollapseState {
  return { overrides: {}, all: false };
}

/** Back to each section's own default, which is neither all-open nor all-closed. */
export function resetCollapseState(): CollapseState {
  return INITIAL_COLLAPSE;
}
