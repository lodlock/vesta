// The answer being written, kept in the database every few seconds. Android can end the app at any
// moment and gives no notice, so what was written until then must already be there. At the next start
// what is left becomes an ordinary message that says it was not finished.

import { lowMemoryEndAfter } from "../diagnostics/app-ends";
import { limit } from "../limits";
import { splitReasoning } from "../orchestrator/output-channels";
import { deleteRunningAnswer, getRunningAnswers, saveRunningAnswer, turnRunningIntoMessage } from "../storage/database";

export interface AnswerKeeper {
  /** The model is about to read: from here on an end of the app leaves a trace, even without a word. */
  begin(): void;
  add(token: string): void;
  /** What came so far was not the answer (a tool call). */
  reset(): void;
  /** `kept`: the finished message is stored, or there is none to store. Else the text stays here. */
  end(kept: boolean): Promise<void>;
}

let current: { saveAll: () => Promise<void> } | null = null;

export function keepAnswer(id: string, conversationId: string, onFailure: (err: unknown) => void): AnswerKeeper {
  let text = "";
  let saved: string | null = null;
  let savedAt = 0;
  let begun = false;
  let ended = false;
  let failed = false;
  let writing: Promise<void> | null = null;
  const startedAt = Date.now();

  const save = (): Promise<void> => {
    if (ended || !begun || saved === text) return writing ?? Promise.resolve();
    // One write at a time; the next word tries again.
    writing ??= (async () => {
      const content = text;
      savedAt = Date.now();
      try {
        await saveRunningAnswer({ id, conversationId, content, startedAt, savedAt });
        saved = content;
      } catch (err) {
        // The answer goes on. Said once: with a full storage every write fails.
        if (!failed) onFailure(err);
        failed = true;
      } finally {
        writing = null;
      }
    })();
    return writing;
  };
  // A write under way has only the text from its start: what came since needs one more.
  const saveAll = () => save().then(save);
  const mine = { saveAll };
  const begin = () => {
    if (begun) return;
    begun = true;
    current = mine;
    void save();
  };
  return {
    begin,
    add(token) {
      text += token;
      begin();
      // Measured at each word and not with a timer: those stand still while the app is in the background.
      if (Date.now() - savedAt >= limit("answerSaveSeconds") * 1000) void save();
    },
    reset() { text = ""; },
    async end(kept) {
      if (!kept) await saveAll();
      ended = true;
      if (current === mine) current = null;
      await writing;
      if (!begun || !kept) return;
      try {
        await deleteRunningAnswer(id);
      } catch {
        // The next start finds the finished message and drops this.
      }
    },
  };
}

/** The app leaves the screen: what is written so far, now. */
export async function saveRunningAnswerNow(): Promise<void> {
  await current?.saveAll();
}

let recovery: Promise<number> | null = null;

async function recover(): Promise<number> {
  let count = 0;
  for (const row of await getRunningAnswers()) {
    const { thinking, content, protocolWithheld } = splitReasoning(row.content);
    // Half a tool call is not an answer; the thinking before it is worth showing.
    const text = protocolWithheld ? content.trim() : row.content;
    const reason = (await lowMemoryEndAfter(row.savedAt)) ? "low_memory" : "unknown";
    if (await turnRunningIntoMessage(row, { content: text, reasoning: protocolWithheld ? thinking : null, unfinished: reason })) count++;
  }
  return count;
}

/**
 * Once per run of the app, before the first chat is read: later rows belong to answers of this run,
 * and the start can happen again while one is being written (a second screen of the same process).
 */
export function recoverRunningAnswers(): Promise<number> {
  recovery ??= recover().catch((err) => {
    console.warn("[RunningAnswer] could not be recovered:", err);
    return 0;
  });
  return recovery;
}
