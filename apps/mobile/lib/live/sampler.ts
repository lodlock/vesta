// Looks at the phone and the engine every second (or as chosen) while someone wants the figures.
// Only reads: it loads no model, takes no lock and decides nothing.

import type { TokenFigures } from "../bigmoe/engine";
import { bigMoeActivity } from "../bigmoe/activity";
import { isUnchecked } from "../compute/unchecked";
import { processorName, RUNTIME_LABELS } from "../diagnostics/current-model";
import { bigMoeBackend } from "../llm/backends/bigmoe-instance";
import { currentGenerationProgress } from "../llm/generation-progress";
import { getContextSize, loadedSession } from "../llm/llm-engine";
import { useLoadProgress } from "../llm/load-progress";
import { getLastRun } from "../llm/run-record";
import { liveState } from "../native/bug-reports";
import { useChatStore } from "../store/chat-store";
import { useModelStore } from "../store/model-store";
import { t } from "../strings";
import { KEPT_MS, sampleOf, type EngineTokens, type Raw } from "./figures";
import { flushFigures, recordFigures } from "./record";
import { useLiveStore } from "./store";

/** After a stream of the engine ended, so that a refused one is not asked for every second. */
const WATCH_AGAIN_MS = 10_000;

function sessionNow(): Raw["session"] {
  const live = loadedSession();
  if (!live) return null;
  const row = useModelStore.getState().installed.find((m) => m.id === live.modelId);
  return {
    model: row?.displayName ?? null, modelId: live.modelId, engine: RUNTIME_LABELS[live.backend],
    processor: processorName(live) + (isUnchecked(live.backend, live.modelId ?? undefined) ? `, ${t("compute.notChecked")}` : ""),
    backend: live.backend, bigMoe: live.backend === "bigmoe", contextSize: getContextSize() || null, loadedAt: live.loadedAt,
  };
}

/** Starts looking. The returned function stops it and closes the engine's stream. */
export function startLooking(seconds: number, record: boolean): () => void {
  let before: Raw[] = [];
  let tokens: EngineTokens | null = null;
  let processor: Raw["processor"] = null;
  let battery: { value: number; since: number } | null = null;
  let prompt: { sequence: number; total: number } | null = null;
  let watch: AbortController | null = null;
  let watchAgainAt = 0;
  let loadedAt: number | null = null;
  let times: number[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const count = (f: TokenFigures) => {
    if (f.cpuTempC !== null) processor = { celsius: f.cpuTempC, at: Date.now() };
    tokens = {
      wallMs: (tokens?.wallMs ?? 0) + f.wallMs, cpuMs: (tokens?.cpuMs ?? 0) + f.cpuMs, readMib: (tokens?.readMib ?? 0) + f.readMib,
      memoryMib: f.memoryMib, cacheMib: f.cacheMib, cacheHitPct: f.cacheHitPct,
    };
  };
  const watchEngine = (at: number) => {
    if (watch || at < watchAgainAt) return;
    const mine = new AbortController();
    watch = mine;
    bigMoeBackend.watch(count, mine.signal).catch(() => undefined).finally(() => {
      if (watch !== mine) return;
      watch = null;
      tokens = null;
      watchAgainAt = Date.now() + WATCH_AGAIN_MS;
    });
  };

  const look = async () => {
    const began = performance.now();
    const phone = await liveState().catch(() => null);
    if (stopped) return;
    const at = Date.now();
    if (phone?.batteryC == null) battery = null;
    else if (battery?.value !== phone.batteryC) battery = { value: phone.batteryC, since: at };
    const session = sessionNow();
    if (session && session.loadedAt !== loadedAt) {
      // A fallback or another model: its engine is a new one, so it is asked at once.
      loadedAt = session.loadedAt;
      watchAgainAt = 0;
    }
    if (session?.bigMoe) watchEngine(at);
    // A fallback inside an answer loads without the chat's own sign for it.
    const loading = useChatStore.getState().modelLoading || useLoadProgress.getState().startedAt !== null;
    const current = currentGenerationProgress();
    const activity = session?.bigMoe || loading ? bigMoeActivity() : null;
    if (current && activity?.promptTokens) prompt = { sequence: current.sequence, total: activity.promptTokens.total };
    const raw: Raw = {
      at, phone, session, activity, tokens, processor, batterySince: battery?.since ?? null, run: getLastRun(),
      loading,
      // A copy: the engine goes on counting in the original.
      progress: current && { ...current },
      promptTokens: current && prompt?.sequence === current.sequence ? prompt.total : null,
    };
    if (tokens) tokens = { ...(tokens as EngineTokens), wallMs: 0, cpuMs: 0, readMib: 0 };
    const sample = sampleOf(raw, before);
    before = [...before.filter((r) => at - r.at <= KEPT_MS), raw];
    if (record) recordFigures(sample);
    times = [...times, performance.now() - began].slice(-20);
    useLiveStore.setState({ sample, lookMs: times.reduce((a, b) => a + b, 0) / times.length });
  };
  const run = () => {
    // A failed look, such as a full storage, must not end the panel or reach the user's answer.
    look().catch(() => undefined).finally(() => {
      // The next look waits for this one, so that slow ones never pile up.
      if (!stopped) timer = setTimeout(run, seconds * 1000);
    });
  };
  run();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    watch?.abort();
    watch = null;
    try { flushFigures(); } catch { /* the record is not worth an error on screen */ }
    useLiveStore.setState({ sample: null });
  };
}
