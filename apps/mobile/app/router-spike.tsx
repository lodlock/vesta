// Developer surface for the router service.
//
// Additive and self-contained: it adds a route and one card in Settings, and
// changes no existing screen. Nothing here touches LODNARB's chat, model or
// orchestrator state — the whole point is to prove the router process is
// separate from all of that, and a debug screen that reached into the model
// store would be quietly disproving its own claim.
//
// Reachable only in a build made with LODNARB_ENABLE_ROUTER=1; otherwise it says
// so and every button stays disabled.
//
// WHAT CHANGED WHEN ROUTING BECAME SELECTABLE
//
// Two things, and the second matters more than the first.
//
// The lifecycle buttons now name an ENGINE on every call, because protocol v2
// requires it — the engine of the backend selected in Settings, so the choice
// reaches the wire rather than sitting in the database. The Needle device
// procedure is otherwise unchanged: same transport, same defaults, same raw
// output kept verbatim including when it does not parse.
//
// And the test prompts now go through `routeRequest`, so what this screen shows is
// the CANONICAL decision — the same normalized object any future caller gets,
// with LODNARB's grounding screen already applied. That is deliberate: a developer
// screen that displayed a backend's own output would be testing a path nothing
// else uses, and the first real caller would be the first thing to exercise the
// normalization.
//
// Raw model output IS shown here, and only here. A developer screen is where it
// belongs; a chat bubble is not.

import { useCallback, useEffect, useState } from "react";
import {
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";

import {
  bindRouter,
  completeRouter,
  crashRouter,
  initRouter,
  isRouterAvailable,
  killRouter,
  loadRouterModel,
  resetRouter,
  routerStatus,
  unbindRouter,
  type RouterStatus,
} from "../lib/native/router-spike";
import { classifyFunctionGemma, classifyNeedle, type ArtifactAccess } from "../lib/router-spike/artifact-access";
import { type RouterEnvelope } from "../lib/router-spike/envelope";
import { ROUTER_ERRORS, explain } from "../lib/router-spike/errors";
import { livenessLabel } from "../lib/router-spike/liveness";
import { SPIKE_PROMPTS, repeatSequence, type SpikePrompt } from "../lib/router-spike/prompts";
import { SPIKE_SYSTEM_PROMPT, spikeToolsJson } from "../lib/router-spike/tools";
import { getPreferredRouterBackend } from "../lib/router/preference";
import { routerBackend as routerBackendFor } from "../lib/router/backends";
import { DEFAULT_ROUTER_BACKEND, routerBackendDescriptor } from "../lib/router/registry";
import { mintRouterDeveloperBypass } from "../lib/router/developer-bypass";
import { routeRequest } from "../lib/router/route";
import { captureRouterTemporalContext } from "../lib/router/temporal-context";
import type {
  RouterBackendAvailability,
  RouterBackendId,
  RouterCallVerdict,
  RouterDecision,
} from "../lib/router/types";
import { colors, radii, spacing, typography } from "../lib/theme";

/** This screen's pass past the chat session gate. Never handed to anything else. */
const SPIKE_SCREEN_BYPASS = mintRouterDeveloperBypass("router-spike-screen");

/** One recorded run, exactly as it came back. */
interface LogEntry {
  id: number;
  label: string;
  code: string;
  detail?: string;
  /** Needle's raw output, kept verbatim including when it does not parse. */
  raw?: string;
  queuedMs?: number;
  nativeMs?: number;
  roundTripMs?: number;
  serialized?: boolean;
  /**
   * LODNARB's own verdict on each call the engine emitted.
   *
   * Authoritative, and separate from whatever the engine decided: a call listed
   * here as not admitted is one a dispatcher would refuse, whatever confidence
   * came with it.
   */
  verdicts?: RouterCallVerdict[];
  /** Which backend produced this entry, so a mixed log is still readable. */
  backend?: RouterBackendId;
  /** The canonical outcome, for a routed entry. */
  outcome?: RouterDecision["outcome"];
}

let logId = 0;

export default function RouterSpikeScreen() {
  const available = isRouterAvailable();
  const [status, setStatus] = useState<RouterStatus | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [customPrompt, setCustomPrompt] = useState("");
  const [backend, setBackend] = useState<RouterBackendId>(DEFAULT_ROUTER_BACKEND);
  const [availability, setAvailability] = useState<RouterBackendAvailability | null>(null);

  const descriptor = routerBackendDescriptor(backend);
  // The engine on the wire. Every engine-running call names it, so the selection
  // in Settings is what the host is actually asked for — not a default the client
  // happened to compile in.
  const engine = descriptor?.engine ?? "";

  const refresh = useCallback(async () => {
    setStatus(await routerStatus());
  }, []);

  // Re-read the preference on every focus-independent mount, and re-probe whenever
  // it changes: availability is a question about the HOST, and the answer differs
  // per backend. Probing once for whichever backend happened to be selected first
  // would leave the row describing the wrong one.
  useEffect(() => {
    // A stored id this build no longer carries leaves the selection alone: the
    // developer screen must not show Needle as the choice when the choice was
    // something else. See `lib/router/preference.ts`.
    getPreferredRouterBackend()
      .then((preference) => {
        if (preference.kind !== "unknown") setBackend(preference.id);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    setAvailability(null);
    routerBackendFor(backend)
      .probe()
      .then((result) => {
        if (!cancelled) setAvailability(result);
      })
      .catch(() => {
        if (!cancelled) setAvailability(null);
      });
    return () => {
      cancelled = true;
    };
  }, [backend, status]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const record = useCallback((entry: Omit<LogEntry, "id">) => {
    logId += 1;
    // Newest first, and capped: a 50-call run should not become a scroll
    // exercise, and the interesting entry is always the most recent one.
    setLog((previous) => [{ ...entry, id: logId }, ...previous].slice(0, 200));
  }, []);

  /** Runs one LIFECYCLE operation, records its envelope, refreshes status. */
  const run = useCallback(
    async (label: string, fn: () => Promise<RouterEnvelope>) => {
      setBusy(label);
      try {
        const envelope = await fn();
        record(entryFor(label, envelope));
      } finally {
        setBusy(null);
        await refresh();
      }
    },
    [record, refresh],
  );

  /**
   * Routes one prompt through the SELECTED backend and records the canonical
   * decision.
   *
   * `includeRawOutput` is on because this is the developer screen — the one place
   * raw model output belongs. Nothing else in LODNARB asks for it.
   */
  const routePrompt = useCallback(
    async (label: string, text: string) => {
      setBusy(label);
      try {
        const decision = await routeRequest(
          {
            text,
            // Protocol 3. Captured here, once per press, from the instant the
            // developer sent the prompt — the screen's stand-in for the turn instant
            // `processMessage` passes on a real chat turn.
            temporal: captureRouterTemporalContext(new Date()),
            includeRawOutput: true,
          },
          // Whatever the host holds right now, on purpose: this screen inits it with the
          // spike surface, which the chat session gate would (correctly) refuse.
          { backend, developerBypass: SPIKE_SCREEN_BYPASS },
        );
        record(entryForDecision(label, decision));
      } finally {
        setBusy(null);
        await refresh();
      }
    },
    [backend, record, refresh],
  );

  const sendPrompt = useCallback(
    (prompt: SpikePrompt) => routePrompt(prompt.text, prompt.text),
    [routePrompt],
  );

  /** 25 sequential completions — the repeated-call test. */
  const runRepeated = useCallback(async () => {
    setBusy("25 sequential calls");
    const sequence = repeatSequence(25);
    try {
      for (let i = 0; i < sequence.length; i += 1) {
        const prompt = sequence[i];
        // The raw transport, not routeRequest: this is the IPC's repeated-call
        // test, and it measures queueing, serialization and process survival. A
        // normalization step in the middle of it would be one more thing to
        // explain when a number looks wrong.
        const envelope = await completeRouter(
          engine,
          prompt.text,
          captureRouterTemporalContext(new Date()),
        );
        record(entryFor(`[${i + 1}/25] ${prompt.text}`, envelope));
        if (envelope.code === ROUTER_ERRORS.SERVICE_DIED) break;
      }
    } finally {
      setBusy(null);
      await refresh();
    }
  }, [engine, record, refresh]);

  /**
   * Fires two completions WITHOUT awaiting the first — the concurrency test.
   *
   * The expected result is that both succeed and the second reports a non-zero
   * queuedMs with serialized=true, proving the service queued it rather than
   * letting two threads into a runtime documented as non-thread-safe. Seeing
   * ERR_CONCURRENT here would mean the JNI try_lock caught what the executor
   * should have prevented, which is a bug report, not a passing test.
   */
  const runOverlapping = useCallback(async () => {
    setBusy("two overlapping calls");
    // ONE context for both, deliberately: the two calls belong to one test, and a
    // second capture between them would make the overlap test's own inputs differ.
    const overlapContext = captureRouterTemporalContext(new Date());
    const a = completeRouter(engine, "Set a timer for 20 minutes.", overlapContext);
    const b = completeRouter(engine, "Turn off the kitchen light.", overlapContext);
    try {
      const [first, second] = await Promise.all([a, b]);
      record(entryFor("overlap A", first));
      record(entryFor("overlap B", second));
    } finally {
      setBusy(null);
      await refresh();
    }
  }, [engine, record, refresh]);

  const router = status?.router ?? null;
  const disabled = !available || busy !== null;

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {!available && (
        <View style={[styles.card, styles.warnCard]}>
          <Text style={styles.warnText}>
            This build has no router module. Rebuild with LODNARB_ENABLE_ROUTER=1.
          </Text>
        </View>
      )}

      {/* ---- which backend is selected, and whether it can run here ----
          Read-only. The choice is made in Settings and this screen reports it,
          rather than offering a second control that could disagree with the
          first. Availability is the HOST's answer, per backend, and an
          unavailable backend is never silently answered by the other one. */}
      <Text style={styles.sectionTitle}>Routing backend</Text>
      <View style={styles.card}>
        <Row label="Selected" value={descriptor?.label ?? backend} />
        <Row label="Engine on the wire" value={engine || ABSENT} />
        <Row
          label="Available here"
          value={availability === null ? "checking…" : availability.available ? "yes" : "no"}
          tone={
            availability === null ? undefined : availability.available ? "good" : "bad"
          }
        />
        {availability?.reason ? (
          <Text style={styles.hintTight}>{availability.reason}</Text>
        ) : null}
        <Row
          label="Engines this build hosts"
          value={
            status?.hostedEngines === null || status?.hostedEngines === undefined
              ? ABSENT
              : status.hostedEngines.length > 0
                ? status.hostedEngines.join(", ")
                : "none"
          }
        />
        <Row label="Engine loaded" value={status?.engine ?? ABSENT} />
        <Row label="Router protocol" value={fmt(status?.protocolVersion)} />
        <Text style={styles.hint}>
          Change the backend in Settings → Tool routing. A blank value means the
          host did not report it — not that it is none.
        </Text>
      </View>

      {/* ---- process separation: the spike's central claim ---- */}
      <Text style={styles.sectionTitle}>Processes</Text>
      <View style={styles.card}>
        <Row label="LODNARB main PID" value={fmt(status?.mainPid)} />
        <Row label="Router PID" value={fmt(status?.routerPid)} />
        <Row
          label="Separate process"
          value={status?.processSeparated ? "yes" : "no"}
          tone={status?.processSeparated ? "good" : "bad"}
        />
        <Row
          label="Router alive"
          value={status ? livenessLabel(status.liveness.state) : ABSENT}
          tone={
            status?.liveness.state === "alive"
              ? "good"
              : status?.liveness.state === "dead"
                ? "bad"
                : undefined
          }
        />
        {status ? <Text style={styles.hintTight}>{status.liveness.source}</Text> : null}
        <Row label="Bound" value={status?.bound ? "yes" : "no"} />
        <Row label="Bind latency" value={ms(status?.timings.lastBindMs)} />
        {status?.timings.lastReconnectMs !== undefined &&
        status?.timings.lastReconnectMs !== null ? (
          <Row label="Reconnect after death" value={ms(status.timings.lastReconnectMs)} />
        ) : null}
        {status?.timings.lastConnectCause ? (
          <Row label="Last connection" value={status.timings.lastConnectCause} />
        ) : null}
        {status?.lastDeathReason ? (
          <Row label="Last death" value={status.lastDeathReason} />
        ) : null}
        <Text style={styles.hint}>
          Bind latency times a bind this screen asked for, and nothing else. An
          automatic reconnection after a crash is reported separately, measured
          from the disconnection it recovered from — they are different numbers
          and were once reported as one.
        </Text>
      </View>

      {/* ---- memory, both sides ---- */}
      <Text style={styles.sectionTitle}>Memory</Text>
      <View style={styles.card}>
        <Row label="Main PSS" value={kb(status?.mainMemory?.pssKb)} />
        <Row label="Main RSS" value={kb(status?.mainMemory?.rssKb)} />
        <Row label="Router PSS" value={kb(router?.memory?.pssKb)} />
        <Row label="Router RSS" value={kb(router?.memory?.rssKb)} />
        <Row label="Router native heap" value={kb(router?.memory?.nativeHeapKb)} />
        <Text style={styles.hint}>
          Read before and after Load model to see what the weights cost. A blank
          value means the reading could not be taken — not that it was zero.
        </Text>
      </View>

      {/* ---- needle state ---- */}
      <Text style={styles.sectionTitle}>Needle</Text>
      <View style={styles.card}>
        <Row label="Native library" value={router ? (router.nativeAvailable ? "loaded" : "failed") : "—"}
          tone={router ? (router.nativeAvailable ? "good" : "bad") : undefined} />
        {router?.nativeLoadFailure ? (
          <Row label="Load failure" value={router.nativeLoadFailure} tone="bad" />
        ) : null}
        <ArtifactRow label="Needle artifact" access={classifyNeedle(status?.developmentArtifacts)} />
        <ArtifactRow label="FunctionGemma artifact"
          access={classifyFunctionGemma(status?.developmentArtifacts)} />
        <Row label="Model size" value={bytes(status?.modelSizeBytes)} />
        <Row label="Model loaded" value={router?.modelLoaded ? "yes" : "no"}
          tone={router?.modelLoaded ? "good" : undefined} />
        <Row label="Initialized" value={router?.initialized ? "yes" : "no"}
          tone={router?.initialized ? "good" : undefined} />
        <Row label="Prefix tokens" value={fmt(router?.prefixTokens)} />
        <Row label="Requests" value={fmt(router?.requestCount)} />
        <Row label="Last native call" value={ms(router?.lastLatencyMs)} />
        <Row label="Last queued" value={ms(router?.lastQueuedMs)} />
        {router?.lastError ? <Row label="Last error" value={router.lastError} tone="bad" /> : null}
        {status?.defaultModelPath ? (
          <>
            <Text style={styles.hint}>Model path</Text>
            <Text style={styles.mono} selectable>
              {status.defaultModelPath}
            </Text>
          </>
        ) : null}
      </View>

      {/* ---- lifecycle ---- */}
      <Text style={styles.sectionTitle}>Lifecycle</Text>
      <View style={styles.card}>
        <Btn label="1. Bind router service" disabled={disabled}
          onPress={() => run("bind", bindRouter)} />
        <Btn label="2. Load model" disabled={disabled}
          onPress={() => run("load model", () => loadRouterModel(engine, null))} />
        <Btn label="3. Initialize router" disabled={disabled}
          onPress={() =>
            run("init", () => initRouter(engine, SPIKE_SYSTEM_PROMPT, spikeToolsJson(), null))
          } />
        <Btn label="Reset turn state" disabled={disabled}
          onPress={() => run("reset", resetRouter)} />
        <Btn label="Unbind" disabled={disabled} kind="muted"
          onPress={() => run("unbind", unbindRouter)} />
        <Btn label="Kill router process" disabled={disabled} kind="danger"
          onPress={() => run("kill router", killRouter)} />
        <Btn label="Crash router (still bound)" disabled={disabled} kind="danger"
          onPress={() => run("simulate crash", () => crashRouter(250))} />
        <Text style={styles.hint}>
          Chat sends each local message to the selected router, but nothing outside
          this screen binds, loads or initializes it yet. Until steps 1–3 run here,
          chat turns report ERR_SERVICE_UNAVAILABLE and go to the chat model.
        </Text>
        <Text style={styles.hint}>
          Kill unbinds first, so nothing restarts it. Crash leaves the binding
          in place, so Android may bring the service back with a new PID — both
          are worth seeing.
        </Text>
      </View>

      {/* ---- prompts ---- */}
      <Text style={styles.sectionTitle}>Test prompts</Text>
      <View style={styles.card}>
        {SPIKE_PROMPTS.map((prompt) => (
          <TouchableOpacity
            key={prompt.id}
            style={styles.promptRow}
            disabled={disabled}
            onPress={() => sendPrompt(prompt)}
            activeOpacity={0.7}
          >
            <View style={styles.promptText}>
              <Text style={styles.label}>{prompt.text}</Text>
              <Text style={styles.hintTight}>
                {prompt.kind.replace("_", " ")} — {prompt.watchFor}
              </Text>
            </View>
          </TouchableOpacity>
        ))}

        <TextInput
          style={styles.input}
          value={customPrompt}
          onChangeText={setCustomPrompt}
          placeholder="Your own prompt"
          placeholderTextColor={colors.textPlaceholder}
        />
        <Btn label="Send custom prompt" disabled={disabled || !customPrompt.trim()}
          onPress={() => routePrompt(customPrompt, customPrompt)} />
      </View>

      {/* ---- stress ---- */}
      <Text style={styles.sectionTitle}>Stress</Text>
      <View style={styles.card}>
        <Btn label="25 sequential calls" disabled={disabled} onPress={runRepeated} />
        <Btn label="Two overlapping calls" disabled={disabled} onPress={runOverlapping} />
        <Text style={styles.hint}>
          Overlapping calls should both succeed with the second reporting a
          non-zero queue wait. ERR_CONCURRENT would mean serialization is broken.
        </Text>
      </View>

      {/* ---- results ---- */}
      <View style={styles.logHeader}>
        <Text style={styles.sectionTitle}>Results ({log.length})</Text>
        {log.length > 0 && (
          <TouchableOpacity onPress={() => setLog([])}>
            <Text style={styles.clear}>Clear</Text>
          </TouchableOpacity>
        )}
      </View>
      <View style={styles.card}>
        {log.length === 0 && <Text style={styles.hint}>Nothing run yet.</Text>}
        {log.map((entry) => (
          <View key={entry.id} style={styles.logEntry}>
            <Text style={styles.logLabel} numberOfLines={2}>
              {entry.label}
            </Text>
            <Text style={[styles.logCode, entry.code === "OK" ? styles.good : styles.bad]}>
              {entry.code}
              {entry.outcome ? `  ·  ${entry.outcome}` : ""}
              {entry.serialized ? "  · queued" : ""}
            </Text>
            {entry.backend ? (
              <Text style={styles.hintTight}>via {entry.backend}</Text>
            ) : null}
            <Text style={styles.hintTight}>
              {[
                entry.roundTripMs !== undefined ? `round trip ${entry.roundTripMs}ms` : null,
                entry.nativeMs !== undefined ? `native ${entry.nativeMs}ms` : null,
                entry.queuedMs ? `queued ${entry.queuedMs}ms` : null,
              ]
                .filter(Boolean)
                .join("  ·  ")}
            </Text>
            {entry.detail ? <Text style={styles.detail}>{entry.detail}</Text> : null}
            {entry.verdicts?.map((verdict, index) => (
              <Text
                key={`${verdict.call.tool}-${index}`}
                style={[styles.detail, verdict.admitted ? styles.good : styles.bad]}
              >
                {verdict.admitted
                  ? `admitted: ${verdict.call.tool} (${describeEvidence(verdict)})`
                  : `SUPPRESSED by LODNARB: ${verdict.reason}`}
              </Text>
            ))}
            {entry.raw ? (
              <Text style={styles.mono} selectable>
                {entry.raw}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

/**
 * Turns one LIFECYCLE envelope into a log entry.
 *
 * Bind, load, init, reset, kill, crash and the raw stress tests. It reports the
 * transport and nothing about routing, because none of those operations produces a
 * routing result — the previous version parsed engine output here as well, which
 * meant the one function had to know what an engine emits.
 */
function entryFor(label: string, envelope: RouterEnvelope): Omit<LogEntry, "id"> {
  return {
    label,
    code: envelope.code,
    detail: envelope.error ?? explain(envelope.code),
    queuedMs: typeof envelope.queuedMs === "number" ? envelope.queuedMs : undefined,
    nativeMs: typeof envelope.nativeMs === "number" ? envelope.nativeMs : undefined,
    roundTripMs: typeof envelope.roundTripMs === "number" ? envelope.roundTripMs : undefined,
    serialized: envelope.serialized === true,
  };
}

/**
 * Turns one canonical ROUTING decision into a log entry.
 *
 * Everything here comes out of `RouterDecision`, so this function contains no
 * knowledge of any engine's output format — which is the property worth having:
 * a second backend's results render through exactly this code, and if they did
 * not, the normalization would not be doing its job.
 *
 * Raw output is kept when the decision carries it. `routeRequest` only carries it
 * because this screen asked, so there is no path by which it reaches a chat
 * surface.
 */
function entryForDecision(label: string, decision: RouterDecision): Omit<LogEntry, "id"> {
  const { diagnostics } = decision;
  const { transport } = diagnostics;

  const proposed = diagnostics.verdicts.map((verdict) => verdict.call.tool);
  const summary = [
    decision.outcome === "chat"
      ? "no call (chat)"
      : proposed.length > 0
        ? proposed.join(", ")
        : null,
    decision.reason,
    // The ENGINE's own gate, named as such. An observation about the engine, not a
    // guardrail LODNARB relies on: it withheld an invented duration and an invented
    // room, and emitted an invented alarm time.
    diagnostics.withheldCalls.length > 0
      ? `engine withheld: ${diagnostics.withheldCalls.map((c) => c.tool).join(", ")}`
      : null,
    diagnostics.engine && diagnostics.engine !== ""
      ? `engine ${diagnostics.engine}`
      : null,
  ]
    .filter(Boolean)
    .join("  ·  ");

  return {
    label,
    // The transport's code when it reported one, and the outcome otherwise. A
    // routing decision that never reached the host has no transport code, and
    // printing "OK" for it would claim a round trip that did not happen.
    code: transport.code ?? (decision.outcome === "unavailable" ? "UNAVAILABLE" : "NO_TRANSPORT"),
    detail: summary || undefined,
    backend: decision.backend,
    outcome: decision.outcome,
    queuedMs: transport.queuedMs,
    nativeMs: transport.nativeMs,
    roundTripMs: transport.roundTripMs,
    serialized: transport.serialized === true,
    verdicts: diagnostics.verdicts,
    raw: diagnostics.raw,
  };
}

/** What convinced the screen to admit a call, for the line next to it. */
function describeEvidence(verdict: RouterCallVerdict): string {
  const grounded = verdict.requiredArguments.filter((argument) => argument.evidence !== null);
  if (grounded.length === 0) return "no required arguments";
  return grounded.map((argument) => `${argument.name} ← "${argument.evidence}"`).join(", ");
}

// ---- tiny presentational helpers ------------------------------------------

/**
 * One development artifact location. "missing" and "inaccessible" are different
 * answers with different fixes (docs/BUGS.md #99), so the detail is always shown
 * unless the file is present.
 */
function ArtifactRow({ label, access }: { label: string; access: ArtifactAccess }) {
  return (
    <>
      <Row label={label} value={access.state}
        tone={access.state === "present" ? "good" : access.state === "unknown" ? undefined : "bad"} />
      {access.state !== "present" ? (
        <Text style={styles.mono} selectable>{access.detail}</Text>
      ) : null}
    </>
  );
}

function Row({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" }) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Text
        style={[styles.value, tone === "good" && styles.good, tone === "bad" && styles.bad]}
        numberOfLines={2}
      >
        {value}
      </Text>
    </View>
  );
}

function Btn({
  label,
  onPress,
  disabled,
  kind = "primary",
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  kind?: "primary" | "muted" | "danger";
}) {
  return (
    <TouchableOpacity
      style={[
        styles.btn,
        kind === "primary" && styles.btnPrimary,
        kind === "muted" && styles.btnMuted,
        kind === "danger" && styles.btnDanger,
        disabled && styles.btnDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.8}
    >
      <Text style={kind === "muted" ? styles.btnMutedText : styles.btnPrimaryText}>{label}</Text>
    </TouchableOpacity>
  );
}

// An em dash, not "0" or "unknown": a reading that was not taken is absent, and
// a memory screen that renders absence as zero is stating a measurement it
// never made.
const ABSENT = "—";

function fmt(value: number | null | undefined): string {
  return value === null || value === undefined ? ABSENT : String(value);
}

function ms(value: number | null | undefined): string {
  return value === null || value === undefined ? ABSENT : `${value} ms`;
}

function kb(value: number | null | undefined): string {
  if (value === null || value === undefined) return ABSENT;
  return value >= 1024 ? `${(value / 1024).toFixed(1)} MB` : `${value} kB`;
}

function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return ABSENT;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, paddingBottom: spacing.xxl },
  sectionTitle: {
    ...typography.sectionTitle,
    color: colors.textSecondary,
    marginTop: spacing.lg,
    marginBottom: spacing.sm,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  warnCard: { backgroundColor: colors.warningBg, borderColor: colors.warning },
  warnText: { ...typography.body, color: colors.textPrimary },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    paddingVertical: spacing.xs,
    gap: spacing.md,
  },
  label: { ...typography.body, color: colors.textPrimary, flexShrink: 1 },
  value: { ...typography.body, color: colors.textSecondary, flexShrink: 1, textAlign: "right" },
  good: { color: colors.success },
  bad: { color: colors.error },
  hint: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  hintTight: { ...typography.caption, color: colors.textMuted },
  mono: {
    ...typography.caption,
    color: colors.textSecondary,
    fontFamily: "monospace",
    marginTop: spacing.xs,
  },
  input: {
    ...typography.body,
    color: colors.textPrimary,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginTop: spacing.md,
  },
  btn: { borderRadius: radii.md, paddingVertical: spacing.md, alignItems: "center", marginTop: spacing.sm },
  btnPrimary: { backgroundColor: colors.accent },
  btnMuted: { backgroundColor: colors.surfaceMuted },
  btnDanger: { backgroundColor: colors.error },
  btnDisabled: { opacity: 0.45 },
  btnPrimaryText: { ...typography.button, color: colors.userText },
  btnMutedText: { ...typography.button, color: colors.textPrimary },
  promptRow: {
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.borderLight,
  },
  promptText: { gap: 2 },
  logHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end" },
  clear: { ...typography.body, color: colors.error, fontWeight: "600" },
  logEntry: {
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.borderLight,
    gap: 2,
  },
  logLabel: { ...typography.body, color: colors.textPrimary },
  logCode: { ...typography.caption, fontWeight: "700" },
  detail: { ...typography.caption, color: colors.textSecondary },
});
