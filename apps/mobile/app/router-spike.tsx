// Developer surface for the Needle router-service feasibility spike.
//
// Additive and self-contained: it adds a route and one card in Settings, and
// changes no existing screen. Nothing here touches Vesta's chat, model or
// orchestrator state — the whole point is to prove the router process is
// separate from all of that, and a debug screen that reached into the model
// store would be quietly disproving its own claim.
//
// Reachable only in a build made with VESTA_ENABLE_ROUTER=1; otherwise it says
// so and every button stays disabled.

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
import {
  parseNeedleResponse,
  type RouterEnvelope,
} from "../lib/router-spike/envelope";
import { ROUTER_ERRORS, explain } from "../lib/router-spike/errors";
import { screenCalls, type CallVerdict } from "../lib/router-spike/grounding";
import { livenessLabel } from "../lib/router-spike/liveness";
import { SPIKE_PROMPTS, repeatSequence, type SpikePrompt } from "../lib/router-spike/prompts";
import { SPIKE_SYSTEM_PROMPT, spikeToolsJson } from "../lib/router-spike/tools";
import { colors, radii, spacing, typography } from "../lib/theme";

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
   * Vesta's own verdict on each call Needle emitted.
   *
   * Authoritative, and separate from whatever the engine decided: a call listed
   * here as not admitted is one a dispatcher would refuse, whatever confidence
   * came with it.
   */
  verdicts?: CallVerdict[];
}

let logId = 0;

export default function RouterSpikeScreen() {
  const available = isRouterAvailable();
  const [status, setStatus] = useState<RouterStatus | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [customPrompt, setCustomPrompt] = useState("");

  const refresh = useCallback(async () => {
    setStatus(await routerStatus());
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const record = useCallback((entry: Omit<LogEntry, "id">) => {
    logId += 1;
    // Newest first, and capped: a 50-call run should not become a scroll
    // exercise, and the interesting entry is always the most recent one.
    setLog((previous) => [{ ...entry, id: logId }, ...previous].slice(0, 200));
  }, []);

  /** Runs one operation, records its envelope, refreshes status. */
  const run = useCallback(
    async (label: string, fn: () => Promise<RouterEnvelope>, input?: string) => {
      setBusy(label);
      try {
        const envelope = await fn();
        record(entryFor(label, envelope, input));
      } finally {
        setBusy(null);
        await refresh();
      }
    },
    [record, refresh],
  );

  const sendPrompt = useCallback(
    (prompt: SpikePrompt) =>
      run(prompt.text, () => completeRouter(prompt.text), prompt.text),
    [run],
  );

  /** 25 sequential completions — the repeated-call test. */
  const runRepeated = useCallback(async () => {
    setBusy("25 sequential calls");
    const sequence = repeatSequence(25);
    try {
      for (let i = 0; i < sequence.length; i += 1) {
        const prompt = sequence[i];
        const envelope = await completeRouter(prompt.text);
        record(entryFor(`[${i + 1}/25] ${prompt.text}`, envelope, prompt.text));
        if (envelope.code === ROUTER_ERRORS.SERVICE_DIED) break;
      }
    } finally {
      setBusy(null);
      await refresh();
    }
  }, [record, refresh]);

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
    const a = completeRouter("Set a timer for 20 minutes.");
    const b = completeRouter("Turn off the kitchen light.");
    try {
      const [first, second] = await Promise.all([a, b]);
      record(entryFor("overlap A", first));
      record(entryFor("overlap B", second));
    } finally {
      setBusy(null);
      await refresh();
    }
  }, [record, refresh]);

  const router = status?.router ?? null;
  const disabled = !available || busy !== null;

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {!available && (
        <View style={[styles.card, styles.warnCard]}>
          <Text style={styles.warnText}>
            This build has no router module. Rebuild with VESTA_ENABLE_ROUTER=1.
          </Text>
        </View>
      )}

      {/* ---- process separation: the spike's central claim ---- */}
      <Text style={styles.sectionTitle}>Processes</Text>
      <View style={styles.card}>
        <Row label="Vesta main PID" value={fmt(status?.mainPid)} />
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
        <Row label="Model present" value={status?.modelPresent ? "yes" : "no"}
          tone={status?.modelPresent ? "good" : "bad"} />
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
          onPress={() => run("load model", () => loadRouterModel(null))} />
        <Btn label="3. Initialize router" disabled={disabled}
          onPress={() =>
            run("init", () => initRouter(SPIKE_SYSTEM_PROMPT, spikeToolsJson(), null))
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
          onPress={() => run(customPrompt, () => completeRouter(customPrompt), customPrompt)} />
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
              {entry.serialized ? "  · queued" : ""}
            </Text>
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
                key={`${verdict.call.name}-${index}`}
                style={[styles.detail, verdict.admitted ? styles.good : styles.bad]}
              >
                {verdict.admitted
                  ? `admitted: ${verdict.call.name} (${describeEvidence(verdict)})`
                  : `SUPPRESSED by Vesta: ${verdict.reason}`}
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
 * Turns one envelope into a log entry.
 *
 * Needle's output is kept RAW. Whether it parsed is recorded as a separate
 * note, because unparseable output from a grammar-constrained engine is a
 * finding worth reading, not an error worth hiding.
 */
function entryFor(label: string, envelope: RouterEnvelope, input?: string): Omit<LogEntry, "id"> {
  const base: Omit<LogEntry, "id"> = {
    label,
    code: envelope.code,
    detail: envelope.error ?? explain(envelope.code),
    queuedMs: typeof envelope.queuedMs === "number" ? envelope.queuedMs : undefined,
    nativeMs: typeof envelope.nativeMs === "number" ? envelope.nativeMs : undefined,
    roundTripMs: typeof envelope.roundTripMs === "number" ? envelope.roundTripMs : undefined,
    serialized: envelope.serialized === true,
  };

  if (typeof envelope.raw !== "string" || envelope.code !== "OK") return base;

  const response = parseNeedleResponse(envelope.raw);

  // The deterministic screen, run on every call the engine emitted. It is
  // given the call and the user's text and nothing else — in particular it is
  // not given `response.confidence`, because an invented 07:00 arrived at 1.00
  // and a number the model chose cannot be permission to act on it.
  const verdicts = input ? screenCalls(response.functionCalls, input) : undefined;

  const summary = response.parseError
    ? `output did not parse: ${response.parseError}`
    : [
        response.functionCalls.length === 0
          ? "no call (refusal)"
          : response.functionCalls.map((c) => c.name).join(", "),
        // Needle's OWN gate, named as such. It is an observation about the
        // engine, not a guardrail Vesta relies on: it withheld an invented
        // duration and an invented room, and emitted an invented alarm time.
        response.suppressedCalls.length > 0
          ? `engine withheld: ${response.suppressedCalls.map((c) => c.name).join(", ")}`
          : null,
        response.confidence !== null ? `confidence ${response.confidence.toFixed(2)}` : null,
      ]
        .filter(Boolean)
        .join("  ·  ");

  return { ...base, detail: summary, raw: envelope.raw, verdicts };
}

/** What convinced the screen to admit a call, for the line next to it. */
function describeEvidence(verdict: CallVerdict): string {
  const grounded = verdict.requiredArguments.filter((argument) => argument.evidence !== null);
  if (grounded.length === 0) return "no required arguments";
  return grounded.map((argument) => `${argument.name} ← "${argument.evidence}"`).join(", ");
}

// ---- tiny presentational helpers ------------------------------------------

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
