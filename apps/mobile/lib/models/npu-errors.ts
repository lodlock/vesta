// GenieX return codes, turned into sentences — without losing the code.
//
// A failed install used to reach the user as `rc=-100010: geniex_model_pull
// failed (rc=-100010)`. That is the right information in the wrong form: it
// says nothing about what went wrong or what to do, and it says the same thing
// twice. But the number is also the ONLY token that can be looked up against
// Qualcomm's error definitions, so it must survive into diagnostics verbatim.
//
// Hence two outputs from one input: a `message` for the person, and `rc` kept
// raw for the report.
//
// ## Why this table is short
//
// Only codes with a source are in it. Three come from the SDK's own bytecode
// (`ModelManagerWrapper`'s private constants, read with `javap -constants`),
// and one from Qualcomm's published error definitions. Everything else is
// reported as an unrecognised code with its number intact, because an invented
// explanation for a code nobody verified is worse than no explanation — it
// sends the reader somewhere that isn't the problem.

/** Codes with a verified meaning. Anything absent is reported raw. */
const KNOWN: Record<number, { name: string; message: string }> = {
  // GenieX's own Python bindings (bindings/python/geniex/auto.py) define
  // GENIEX_ERROR_COMMON_UNKNOWN = -100000, and comment it as what the
  // model-manager FFI returns "when manifest inference" fails. So it is a
  // SETUP failure, before any transfer, and it is the generic outer code for
  // something more specific that the FFI did not carry out.
  //
  // What it most often is on this path, confirmed on device: the model has no
  // pre-compiled Hexagon bundle. libgeniex.so carries the exact sentence, in
  // the same function that reads release-assets.json —
  //
  //   "No pre-compiled assets available for {} due to licensing restrictions.
  //    Please use the qai-hub-models Python package to manually export the
  //    model. See export instructions here: <url>"
  //
  // — and emits it through its `hub error: {}` LOG line before returning
  // -100000. The text does not reach PullEvent.Error.message, which is why a
  // real Falcon3-7B-Instruct install surfaced only "geniex_model_pull failed
  // (rc=-100000)". The one API that would return it,
  // ModelManager.lastErrorMessage(), is on a Kotlin-`internal` class.
  //
  // So the sentence below states what the code means and what to do, while
  // describeGenieXFailure still prints whatever text the runtime DID attach.
  // It does not claim the licensing cause as fact — "most often" is exactly as
  // strong as the evidence is.
  [-100000]: {
    name: "GENIEX_ERROR_COMMON_UNKNOWN",
    message:
      "The Qualcomm runtime could not resolve a downloadable bundle for this model. " +
      "This happens before any download starts. The most common cause is a model " +
      "Qualcomm publishes no pre-compiled Hexagon bundle for — those have to be " +
      "exported with the qai-hub-models Python package and added with Import bundle " +
      "(https://github.com/qualcomm/ai-hub-apps/blob/main/tutorials/llm_on_genie/export.md).",
  },

  // javap -constants on ModelManagerWrapper: GENIEX_SUCCESS = 0
  0: { name: "GENIEX_SUCCESS", message: "Succeeded." },

  // javap -constants: GENIEX_ERROR_CANCELLED = -100006
  [-100006]: {
    name: "GENIEX_ERROR_CANCELLED",
    message: "The download was canceled.",
  },

  // javap -constants: GENIEX_ERROR_ALREADY_INITIALIZED = -100008
  [-100008]: {
    name: "GENIEX_ERROR_ALREADY_INITIALIZED",
    message: "The Qualcomm runtime was already initialized.",
  },

  // Qualcomm's published GenieX error definitions: an HTTP 404 from the hub.
  // The distinction that matters to the reader is that this is about the
  // REMOTE catalogue, not about this phone: nothing about the device, the
  // chipset or the build changes the answer, so retrying the same request is
  // not a fix and neither is buying different hardware.
  [-100010]: {
    name: "GENIEX_ERROR_COMMON_HUB_MODEL_NOT_FOUND",
    message:
      "Qualcomm's model hub does not currently have this NPU model for the requested target. " +
      "You can retry later, or import a compatible SM8850 bundle manually.",
  },
};

export interface GenieXFailure {
  /** The runtime's own code, or null when the failure carried none. */
  rc: number | null;
  /** The constant's name, when the code is one we can source. */
  name: string | null;
  /** What to show the user. Always set. */
  message: string;
  /** The runtime's original string, unmodified, for diagnostics. */
  raw: string;
}

// The native side formats failures as `rc=<n>: <message>[: <nativeMessage>]`,
// with the code first and always. Parsed rather than passed as a separate
// field because a promise rejection across the RN bridge carries one string.
const RC = /(?:^|[^\w-])rc=(-?\d+)/;

/**
 * Reads a GenieX failure out of whatever the bridge threw.
 *
 * Never throws and never returns an empty message: an unparseable error still
 * has to reach the user as something, and the original text is the honest
 * fallback.
 */
export function readGenieXFailure(err: unknown): GenieXFailure {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const match = RC.exec(raw);
  const rc = match ? Number(match[1]) : null;

  if (rc === null) {
    return { rc: null, name: null, message: raw || "The install failed.", raw };
  }

  const known = KNOWN[rc];
  if (known) {
    return { rc, name: known.name, message: known.message, raw };
  }

  // No entry, so no claim about what it means — but the number is still the
  // thing to look up, so it leads.
  return {
    rc,
    name: null,
    message: `The Qualcomm runtime refused this install with code ${rc}.`,
    raw,
  };
}

/**
 * The one-line form for the Models screen: the readable sentence, the raw code,
 * and THE RUNTIME'S OWN WORDS.
 *
 * That last part was missing and it cost a diagnostic round trip. For -100010
 * the runtime composes its message as `"AI Hub model " + <name> + " not found
 * on hub"` — the two halves are visible as separate string constants in
 * libgeniex.so — so it names THE EXACT KEY IT LOOKED UP, after whatever
 * internal normalization it applied. Replacing that with a friendly sentence
 * threw away the one fact that distinguishes "the asset is absent" from "we
 * asked under the wrong name".
 *
 * So the sentence explains and the runtime's text substantiates. Only added
 * when it says something the sentence does not.
 */
export function describeGenieXFailure(err: unknown): string {
  const failure = readGenieXFailure(err);
  if (failure.rc === null) return failure.message;
  const head = `${failure.message} (${failure.name ?? "code"} ${failure.rc})`;
  const detail = runtimeDetail(failure);
  return detail ? `${head} — runtime said: ${detail}` : head;
}

/**
 * The runtime's message with our own `rc=` prefix stripped back off.
 *
 * The native side formats failures as `rc=<n>: <message>`, so the raw string
 * carries both. Null when nothing survives the strip — an empty quote adds
 * noise, not evidence.
 */
function runtimeDetail(failure: GenieXFailure): string | null {
  const withoutRc = failure.raw.replace(/^\s*rc=-?\d+\s*:?\s*/, "").trim();
  if (!withoutRc) return null;
  // The native wrapper repeats the code inside its own text; one mention is
  // enough and the head already carries it.
  return withoutRc === failure.raw.trim() && /^rc=-?\d+$/.test(failure.raw.trim())
    ? null
    : withoutRc;
}

/** True when the hub simply does not carry this asset — the manual-import case. */
export function isHubModelNotFound(err: unknown): boolean {
  return readGenieXFailure(err).rc === -100010;
}

/**
 * The one code an interrupted download is worth simply asking for again.
 *
 * ## What -100005 is, and what it is not
 *
 * It is not named anywhere available. `javap -constants` on
 * `ModelManagerWrapper` yields three codes and this is not among them
 * (`GENIEX_SUCCESS` 0, `GENIEX_ERROR_CANCELLED` -100006,
 * `GENIEX_ERROR_ALREADY_INITIALIZED` -100008); Qualcomm's published definitions
 * gave us -100010 and not this; and `libgeniex.so` carries no constant name for
 * it, because the -1000xx codes are Rust-side integers built as instruction
 * immediates, not strings and not data. Grepping the binary for the name would
 * find nothing because there is nothing to find. So this deliberately does NOT
 * claim a meaning — `npu-errors`' own rule is that an invented explanation for
 * an unverified code is worse than none, and that rule is not suspended because
 * a retry would be convenient.
 *
 * What IS established is the behaviour, from two independent directions.
 *
 * From the device: it appears repeatedly during large pulls, the SAME request
 * has failed and later succeeded with nothing changed, and a retry after a
 * failure at ~97% of 2.4 GB fetched roughly the remainder instead of starting
 * over. A code that resolves itself on an identical request is transient by
 * definition, and one whose partial work survives is safe to resume.
 *
 * From the SDK: `libgeniex.so` carries `GENIEX_DL_CHUNK_SIZE`,
 * `byte range starts at `, `local range short read for ` and two
 * `get_range retry ` messages — one formatted with a transport error, one with
 * an HTTP status — beside `.inflight` and `.progress`. The downloader fetches
 * ranged chunks, already retries them internally, and keeps what it has. A pull
 * failure is what the user sees when those internal retries run out; asking
 * again is resuming, not restarting.
 *
 * ## Why exactly one code
 *
 * Every other rc either has a verified meaning that is NOT transient
 * (-100010 is a 404: the asset is absent, and asking twice cannot publish it;
 * -100006 is the user's own cancel) or has no meaning we can source at all. An
 * unknown code is not evidence of transience — retrying one could mean burning
 * a user's data on a request that can never succeed. So the list is this single
 * number, and it grows only when another code has the same two kinds of
 * evidence behind it.
 */
export function isTransientPullFailure(err: unknown): boolean {
  return readGenieXFailure(err).rc === TRANSIENT_PULL_RC;
}

/**
 * True when the runtime gave up before any transfer began.
 *
 * -100000 is GENIEX_ERROR_COMMON_UNKNOWN, which the SDK's own Python bindings
 * document as what the model-manager FFI returns when manifest inference fails.
 * Retrying it is pointless by construction: nothing about asking a second time
 * changes which assets Qualcomm published. It is listed here so the distinction
 * from -100005 is a named fact rather than an omission from a list.
 */
export function isSetupPullFailure(err: unknown): boolean {
  return readGenieXFailure(err).rc === SETUP_PULL_RC;
}

/** GENIEX_ERROR_COMMON_UNKNOWN — manifest inference failed, before transfer. */
export const SETUP_PULL_RC = -100000;

/**
 * Observed on device as a transient download failure. Named, not inlined, so
 * the number appears once and the tests can state which code they mean.
 */
export const TRANSIENT_PULL_RC = -100005;

// ── Context-capacity failures ────────────────────────────────────────────
//
// Two distinct QAIRT generation failures, and the difference decides what to do
// about them. Both come from the SAME comparison against `max_cl`, the largest
// context length compiled into the bundle's graphs — GenieX derives it by
// parsing `cl<N>` out of each graph name and takes the largest. Neither has
// anything to do with a caller-supplied context size: the QAIRT plugin rejects
// a non-zero n_ctx outright.
//
//   PROMPT_TOO_LONG (-200103)   n_past + prompt > max_cl, refused at PREFILL.
//                               Nothing was generated. Recoverable: reset the
//                               session (n_past -> 0) and re-send a prompt that
//                               fits on its own.
//   CONTEXT_LENGTH  (-200004)   n_past + 1 > max_cl, hit mid-DECODE. A partial
//                               answer exists and the KV is full. Resetting
//                               helps the NEXT turn, not this one.
//
// ## Why these are matched on text rather than on a number
//
// The number never crosses the bridge. `llm_bridge_jni.cpp` throws
// `"LLM generate failed: %s"` with `geniex_get_error_message(code)` and nothing
// else, so Kotlin receives a sentence and no code. The `ErrorCode[-200103](…)`
// form that appears in logcat is a log formatter (`sdk/include/logging.h`), not
// part of the exception.
//
// What makes matching the text sound rather than a guess: these strings are a
// fixed switch in the SDK's own `error.cpp`, not runtime-assembled prose, so
// within a pinned SDK version they are exactly as stable as the integer would
// have been. The codes are recorded here anyway, because they are what a reader
// looks up against Qualcomm's definitions.

/** GENIEX_ERROR_LLM_GENERATION_PROMPT_TOO_LONG — refused at prefill. */
export const PROMPT_TOO_LONG_RC = -200103;

/** GENIEX_ERROR_LLM_TOKENIZATION_CONTEXT_LENGTH — hit during decode. */
export const CONTEXT_LENGTH_RC = -200004;

/** The SDK's own message for each, from `sdk/src/error.cpp`'s table. */
const PROMPT_TOO_LONG_TEXT = "input prompt too long";
const CONTEXT_LENGTH_TEXT = "context length exceeded";

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message.toLowerCase();
  if (typeof err === "string") return err.toLowerCase();
  return String(err ?? "").toLowerCase();
}

/**
 * True when generation was refused because the prompt could not fit alongside
 * whatever the session already holds.
 *
 * The retained half is the part worth remembering: a prompt that succeeded once
 * can be refused later unchanged, because `n_past` grew underneath it.
 */
export function isPromptTooLong(err: unknown): boolean {
  return messageOf(err).includes(PROMPT_TOO_LONG_TEXT);
}

/** True when the context filled up part-way through generating an answer. */
export function isContextLengthExceeded(err: unknown): boolean {
  return messageOf(err).includes(CONTEXT_LENGTH_TEXT);
}

/**
 * A sentence for a context failure, or null when the error is something else.
 *
 * Says what happened and what will be done about it, without claiming a cause
 * it cannot see — the runtime reports neither `n_past` nor `max_cl` across the
 * bridge, so no number is quoted that was not measured on this side.
 */
export function describeContextFailure(err: unknown): string | null {
  if (isPromptTooLong(err)) {
    return (
      "This conversation no longer fits in the model's context window. " +
      "LODNARB is starting the model's session over and retrying once with the " +
      "oldest messages trimmed; your saved messages are not affected."
    );
  }
  if (isContextLengthExceeded(err)) {
    return (
      "The model ran out of context while answering, so the reply may be cut " +
      "short. Starting a new conversation clears the window."
    );
  }
  return null;
}
