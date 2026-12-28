// A mark that is written before a model is loaded and removed afterwards, whatever came of it. Found
// at the next start of the app, it says that LODNARB or the whole phone stopped in between. Then
// nothing is loaded without being asked, and that model in that mode only after the user's yes.

import type { ModelBackendId } from "../models/types";
import type { ComputeMode } from "../compute/modes";
import type { BackendModelRef } from "./backends/types";
import { adapterAttemptFailure } from "./attempt-failure";
import { t } from "../strings";

export interface LoadMark {
  modelId: string;
  modelName: string;
  backend: ModelBackendId;
  /** The engine's own name for how it runs, for example `npu_layers:16`. */
  setup: string;
  mode: ComputeMode;
}

const RUNNING = "load_running";
const STOPPED = "load_stopped";

const database = () => require("../storage/database") as typeof import("../storage/database");
const keyOf = (mark: Pick<LoadMark, "modelId" | "backend" | "setup">) => `${mark.modelId}|${mark.backend}|${mark.setup}`;

async function stopped(): Promise<Record<string, LoadMark>> {
  return JSON.parse((await database().getConfig(STOPPED)) || "{}") as Record<string, LoadMark>;
}

let found: Promise<LoadMark | null> | null = null;
let waiting = true;

/** The load that did not end before this start of the app. Read once, before the first load. */
function unfinished(): Promise<LoadMark | null> {
  found ??= (async () => {
    try {
      const raw = await database().getConfig(RUNNING);
      if (!raw) return null;
      const mark = JSON.parse(raw) as LoadMark;
      await database().setConfig(STOPPED, JSON.stringify({ ...(await stopped()), [keyOf(mark)]: mark }));
      await database().setConfig(RUNNING, "");
      return mark;
    } catch (err) {
      console.warn("[load] the mark of the last load could not be read:", err);
      return null;
    }
  })();
  return found;
}

/** For a load that nobody asked for: the unfinished one, until the user has answered. */
export async function unansweredStop(): Promise<LoadMark | null> {
  const mark = await unfinished();
  return waiting ? mark : null;
}
export function noteStopAnswered(): void {
  waiting = false;
}

/** The user wants this model in this mode all the same. */
export async function allowLoad(mark: LoadMark): Promise<void> {
  const { [keyOf(mark)]: _gone, ...rest } = await stopped();
  await database().setConfig(STOPPED, JSON.stringify(rest));
  if (mark.backend === "llama_cpp") {
    // The GPU modes have a mark of their own (lib/compute/start-llama.ts), which would refuse next.
    await (require("../compute/store") as typeof import("../compute/store")).markStarting(mark.modelId, null);
  }
}

/** Storage that does not work is no reason to refuse a load. */
export async function markedLoad(model: BackendModelRef, setup: string, mode: ComputeMode, load: () => Promise<void>): Promise<void> {
  if (!model.id || !model.backend) return load();
  const mark: LoadMark = { modelId: model.id, modelName: model.displayName, backend: model.backend, setup, mode };
  await unfinished();
  if ((await stopped().catch(() => ({} as Record<string, LoadMark>)))[keyOf(mark)]) {
    askWhenTapped(mark);
    const { modeLabel } = require("../compute/modes") as typeof import("../compute/modes");
    throw adapterAttemptFailure(new Error(t("load.stopped.refused", { model: mark.modelName, mode: modeLabel(mode) })),
      { backend: mark.backend, operation: "load" }, "compute-unavailable", "This load did not end before the app last started.");
  }
  const write = (value: string) => database().setConfig(RUNNING, value)
    .catch((err: unknown) => console.warn("[load] mark not written:", err));
  await write(JSON.stringify(mark));
  try {
    await load();
  } finally {
    await write("");
  }
}

/** A turn says it in the chat, and a load at the start is asked about by the chat's store. */
function askWhenTapped(mark: LoadMark): void {
  const { activationInFlight } = require("../store/model-store") as typeof import("../store/model-store");
  if (activationInFlight() !== mark.modelId) return;
  void askAboutStop(mark);
}

export async function askAboutStop(mark: LoadMark): Promise<void> {
  const { modeLabel } = require("../compute/modes") as typeof import("../compute/modes");
  const { offerOtherMode } = require("../compute/other-mode") as typeof import("../compute/other-mode");
  const words = { model: mark.modelName, mode: modeLabel(mark.mode) };
  await offerOtherMode({ ...mark, title: t("load.stopped.title"), body: t("load.stopped.body", words), again: () => allowLoad(mark) });
}

export function resetLoadMarkForTests(): void {
  found = null;
  waiting = true;
}
