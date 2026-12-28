// Memory Manager — extracts and manages personal facts from conversations.
// Uses the LLM to understand natural language mentions of preferences, facts, routines, etc.
// Runs asynchronously after each assistant response (fire-and-forget).

import { v4 as uuid } from "uuid";
import {
  generate,
  isLoaded,
  resetConversationSession,
  stopGeneration,
} from "../llm/llm-engine";
import {
  acquireEngine,
  releaseEngine,
  type EngineClaim,
} from "../llm/engine-owner";
import type { CompletionMessage } from "../llm/llm-engine";
import {
  saveMemory,
  getAllMemories,
  getTopMemories,
  findMemoryByContent,
  bumpMemoryAccess,
  decayMemories as dbDecayMemories,
  deleteMemory as dbDeleteMemory,
  listMemoriesWithSource,
  updateMemoryContent,
  enqueuePendingExtraction,
  getPendingExtractions,
  clearPendingExtractions,
  bumpPendingExtractionAttempts,
} from "../storage/database";
import type { Memory, MemoryWithSource } from "../storage/database";
import { stripThinkTags } from "./response-parser";
import { limit, loadLimits } from "../limits";
import { memoriesOfChat } from "./memory-selection";
import type { Language } from "./types";

type MemoryCategory = Memory["category"];

// Re-export the pure extraction gate (defined in a dependency-free module so it
// can be unit-tested without the LLM engine).
export { shouldExtractMemory } from "./memory-gate";

/**
 * What one extraction pass produced, and whether anything was discarded.
 *
 * The distinction is the whole point of this type. A reply of `[]` and a reply
 * whose every item was thrown away both yield zero memories, but they mean
 * opposite things: the first is the model saying "nothing here", the second is
 * the model saying something we could not safely store. Collapsing them let a
 * real fact vanish while the queue was cleared as though the pass had
 * succeeded — observed on device, where Gemma answered with the category
 * "favorite_animal" and the capybara it had correctly noticed was dropped.
 */
export interface ExtractionOutcome {
  /** Items that passed every check and may be saved. */
  items: ExtractedMemory[];
  /**
   * Items that parsed as objects but failed validation — an invented category,
   * an empty or overlong content. Counted, never coerced: guessing which real
   * category an invented one meant would write a wrong label into long-term
   * memory, and memories are injected into the system prompt of every later
   * turn.
   */
  rejected: number;
  /** False when no JSON array could be found in the reply at all. */
  parsed: boolean;
}

interface ExtractedMemory {
  category: MemoryCategory;
  content: string;
  /**
   * Which numbered turn the fact came from, when the model supplied one.
   *
   * Optional because the model may omit it and the fact is still worth keeping
   * — the drain falls back to the newest pending turn rather than discarding a
   * memory over a missing index.
   */
  turn?: number;
}

const VALID_CATEGORIES = new Set<string>([
  "preference",
  "fact",
  "routine",
  "contact_note",
  "topic_interest",
]);

// Prevent concurrent extraction runs.
let extractionRunning = false;
// Abort flag: set when a user turn needs the engine, or on timeout. The
// extraction's token callback checks this and stops the native completion so
// the engine lock is released promptly instead of blocking the user's message.
let extractionAbort = false;
/**
 * This pass's engine claim, while one is running.
 *
 * Held here rather than passed around because `cancelExtraction` and the
 * timeout both have to be able to stop THIS pass and nothing else. Both used
 * to call the process-global `stopGeneration()`, which cancelled whatever the
 * engine was running: a drain queued behind a foreground turn (the
 * conversation-switch path starts one without waiting) reached its 30 s
 * timeout while the user's own answer was still decoding, and cancelled that
 * instead. See `lib/llm/engine-owner.ts`.
 */
let extractionOwner: EngineClaim | null = null;
/** The user came first. Unlike the time limit, this says nothing about the queued messages. */
let interrupted = false;
const EXTRACTION_TIMEOUT_MS = 30_000;
const EXTRACTION_MAX_TOKENS = 256;
const CONTEXT_SAFETY_MARGIN = 128;

/**
 * Cancel an in-flight extraction so the user's next message isn't queued
 * behind a background LLM pass. Safe to call when nothing is running.
 *
 * Aimed at the extraction's OWN claim, so a drain that has already been
 * pre-empted — its claim revoked by the foreground turn that is now
 * generating — cancels nothing rather than cancelling the turn that replaced
 * it.
 */
export function cancelExtraction(): void {
  if (!extractionRunning) return;
  extractionAbort = true;
  interrupted = true;
  if (extractionOwner) stopGeneration({ claim: extractionOwner }).catch(() => {});
}

/**
 * Queue a turn for memory extraction, and return.
 *
 * Deliberately does NOT run the model. Extraction used to be a second
 * generation fired the moment the assistant finished, which was nearly free on
 * llama.cpp (it shared the cached prefix) and actively harmful on QAIRT: that
 * backend keeps a real KV cache with an append-only write offset, so the
 * extraction prompt and its `[]` reply were written INTO the conversation the
 * model kept attending to, and the offset they added is what eventually refused
 * an ordinary short message as "input prompt too long".
 *
 * Per-turn provenance is preserved in the queue rather than in the KV: one row
 * per user message, carrying the id of the message that produced it, so the
 * later batched pass can still attribute each fact to its own turn.
 *
 * Awaited by the caller rather than fired and forgotten. The queue's whole
 * purpose is to survive process death, and a row written after the turn returns
 * is a row that may never be written at all — Android gives no reliable
 * callback on kill, so the durability point has to be here, while the turn is
 * still running.
 */
export async function queueMemoryExtraction(entry: {
  conversationId: string;
  messageId: string;
  userText: string;
  lang: Language;
}): Promise<void> {
  await enqueuePendingExtraction({
    id: uuid(),
    conversationId: entry.conversationId,
    messageId: entry.messageId,
    userText: entry.userText,
    lang: entry.lang,
  });
}

/** How many failed passes before a turn is left alone. */
const MAX_EXTRACTION_ATTEMPTS = 3;

/** Upper bound on turns per batched pass, so one drain cannot run away. */
const MAX_EXTRACTION_BATCH = 12;

/**
 * The batched extraction request.
 *
 * One pass over several pending turns instead of one pass each. Each turn is
 * numbered so the model can attribute a fact back to the turn that stated it —
 * that number is what replaces the per-turn call, and it is why the queue
 * stores message ids rather than just text.
 *
 * Standalone by construction: unlike the old inline pass, this one does not
 * append to the live conversation, because the session it runs in is about to
 * be discarded anyway. That is what makes it safe to send as its own prompt —
 * the prefix-sharing that made the inline version cheap is exactly what made it
 * contaminate the chat, and neither matters once the session is being reset.
 */
export function buildExtractionPrompt(
  pending: { messageId: string; userText: string }[],
  lang: Language,
): CompletionMessage[] {
  const numbered = pending
    .map((p, i) => `[${i + 1}] ${p.userText}`)
    .join("\n\n");

  const instruction =
    lang === "it"
      ? `Ecco i messaggi PIU RECENTI dell'utente, ciascuno con il suo numero:

${numbered}

Estrai i fatti personali NUOVI che l'utente ha dichiarato esplicitamente in questi messaggi.
Rispondi con SOLO un array JSON valido — niente testo, niente spiegazioni. Ogni oggetto:
{"turn": <numero>, "category": <una delle cinque parole qui sotto>, "content": "..."}

"category" DEVE essere esattamente una di queste cinque parole, copiata carattere per carattere:
preference
fact
routine
contact_note
topic_interest

Non inventare mai una categoria. Non descrivere il fatto nella categoria. Un oggetto
la cui categoria non e una delle cinque parole sopra viene scartato e il fatto va perso.
Una cosa preferita e "preference". Un argomento che interessa all'utente e "topic_interest".

"turn" deve essere il numero del messaggio da cui proviene il fatto.
Non estrarre cio che e gia noto su questo utente.
Se non ci sono fatti nuovi, rispondi []
Non inventare nulla. Estrai SOLO informazioni esplicitamente dette dall'utente.`
      : `Here are the user's MOST RECENT messages, each with its number:

${numbered}

Extract the NEW personal facts the user explicitly stated in these messages.
Reply with ONLY a valid JSON array — no prose, no explanation. Each object:
{"turn": <number>, "category": <one of the five words below>, "content": "..."}

"category" MUST be exactly one of these five words, copied character for character:
preference
fact
routine
contact_note
topic_interest

Never invent a category. Never describe the fact in the category. An object whose
category is not one of the five words above is discarded, and the fact is lost.
A favourite thing is "preference". A subject the user is into is "topic_interest".

"turn" must be the number of the message the fact came from.
Do not extract anything already known about this user.
If there are no new facts, reply []
Do not invent anything. Extract ONLY information the user explicitly stated.`;

  return [{ role: "user", content: instruction }];
}

/**
 * Run the queued extractions, then return the number of facts saved.
 *
 * Called at a point where the model's conversation state is being discarded
 * anyway — a new conversation, a switch, an unload, or startup with a queue
 * left over from a previous run. That timing is the whole design: the pass
 * dirties a session that is about to be reset, so it costs the foreground
 * conversation nothing and leaves nothing behind in its cache.
 *
 * Rows are deleted only once their memories are durably stored. A crash between
 * the two replays the pass, which is safe because saving deduplicates by
 * content — a repeated fact bumps the existing memory rather than adding a
 * second one.
 */
export async function drainPendingExtractions(): Promise<number> {
  if (!isLoaded() || extractionRunning) return 0;

  const pending = await getPendingExtractions(
    MAX_EXTRACTION_ATTEMPTS,
    MAX_EXTRACTION_BATCH,
  );
  if (pending.length === 0) return 0;

  // Background work has an owner of its own, and REFUSES rather than queueing.
  //
  // `conversationId: null` was all this pass ever declared about itself, which
  // said what it did not own and nothing about what it was. The assist surface
  // declares the same thing, so "neither of these is chat" was the only fact a
  // reader — or a cancel request — could establish about either.
  //
  // Refusing is right because the queue is durable: the rows stay, and the
  // next boundary (a conversation switch, an unload, the next launch) runs
  // them. Waiting would be worse than useless — the pass is only safe in a
  // session that is about to be discarded, and by the time a foreground turn
  // had finished, that is exactly what the session would no longer be.
  const acquisition = acquireEngine({ surface: "background" });
  if (!acquisition.acquired) return 0;
  const owner = acquisition.claim;

  extractionRunning = true;
  interrupted = false;
  extractionAbort = false;
  extractionOwner = owner;
  let generationDone = false;
  const timeoutId = setTimeout(() => {
    if (generationDone) return;
    console.warn("[MemoryManager] Extraction timed out, stopping generation");
    extractionAbort = true;
    stopGeneration({ claim: owner }).catch(() => {});
  }, EXTRACTION_TIMEOUT_MS);

  const ids = pending.map((p) => p.id);
  try {
    // The queue can span conversations; language is a property of the user, so
    // the newest row's language wins rather than splitting the batch.
    const lang = (pending[pending.length - 1].lang as Language) ?? "en";
    const messages = buildExtractionPrompt(pending, lang);

    const result = await generate(
      messages,
      {
        purpose: "extraction",
        // No conversation owns this pass. Declaring null is what tells a
        // stateful backend it is not a continuation of anything and must not be
        // appended to whatever the session currently holds.
        conversationId: null,
        maxTokens: EXTRACTION_MAX_TOKENS,
        temperature: 0.1,
        enableThinking: false,
      },
      () => {
        if (extractionAbort) stopGeneration({ claim: owner }).catch(() => {});
      },
    );
    generationDone = true;
    clearTimeout(timeoutId);

    const outcome = parseExtractionResult(stripThinkTags(result.text));

    // Attribute each fact back to the turn that stated it. A missing or
    // out-of-range turn number falls back to the newest pending turn rather
    // than dropping the fact: it was still stated, and a slightly wrong source
    // id is a smaller loss than losing the memory.
    const fallbackId = pending[pending.length - 1].messageId;
    for (const mem of outcome.items) {
      const idx = typeof mem.turn === "number" ? mem.turn - 1 : -1;
      const sourceId =
        idx >= 0 && idx < pending.length ? pending[idx].messageId : fallbackId;
      await saveExtractedMemories([mem], sourceId);
    }

    // The queue may only forget a turn once the pass has been ACCOUNTED FOR,
    // which is not the same as having produced memories. A reply of `[]` is a
    // real answer and finishes the turn; a reply whose items were discarded is
    // not, because the fact the model noticed is still unrecorded. Keeping the
    // row costs one more pass at the next boundary and is bounded by
    // MAX_EXTRACTION_ATTEMPTS, so a turn the model never gets right is retried
    // a few times and then left alone rather than forever.
    //
    // Any item that WAS valid has already been saved above; re-extracting it on
    // the retry is harmless because saving deduplicates by content.
    if (interrupted) return outcome.items.length; // Not a failed try: it is made again in full.
    if (outcome.parsed && outcome.rejected === 0) {
      await clearPendingExtractions(ids);
    } else {
      console.warn(
        `[MemoryManager] Keeping ${ids.length} queued turn(s): ` +
          `${outcome.rejected} item(s) discarded, parsed=${outcome.parsed}`,
      );
      await bumpPendingExtractionAttempts(ids);
    }
    return outcome.items.length;
  } catch (err) {
    if (!extractionAbort) {
      console.warn("[MemoryManager] Extraction failed:", err);
    }
    // Count the failure so one unparseable turn cannot block the queue forever.
    if (!interrupted) await bumpPendingExtractionAttempts(ids).catch(() => {});
    return 0;
  } finally {
    clearTimeout(timeoutId);
    extractionRunning = false;
    extractionAbort = false;
    extractionOwner = null;
    // A no-op when this pass was pre-empted: the claim is no longer live, so
    // the foreground turn that took the engine keeps it.
    releaseEngine(owner);
  }
}

/**
 * Parse the LLM extraction output into structured memories.
 *
 * Reports what it discarded as well as what it kept, so the caller can tell a
 * finished pass from one whose results were unusable. Exported for the tests
 * that pin the category vocabulary.
 */
export function parseExtractionResult(raw: string): ExtractionOutcome {
  // Try direct JSON parse
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return validateExtracted(parsed);
  } catch {}

  // Try extracting JSON array from response
  const arrayMatch = raw.match(/\[[\s\S]*\]/);
  if (arrayMatch) {
    try {
      const parsed = JSON.parse(arrayMatch[0]);
      if (Array.isArray(parsed)) return validateExtracted(parsed);
    } catch {}
  }

  // No array anywhere: prose, a refusal, a truncated reply. Nothing was
  // examined, so nothing may be concluded about the turns that were queued.
  return { items: [], rejected: 0, parsed: false };
}

/**
 * Keep only items whose category is one LODNARB actually has, and count the rest.
 *
 * The category set is closed: `memories.category` carries a SQL CHECK
 * constraint over the same five values, so an invented one could never be
 * stored anyway — it would raise on insert instead of being noticed. Filtering
 * here is what turns that into a decision the queue can act on rather than an
 * exception at the bottom of a background pass.
 *
 * Nothing is coerced or mapped. "favorite_animal" is plausibly `preference`
 * and equally plausibly `topic_interest`, and a wrong label is worse than a
 * missing one, because memories are injected into the system prompt of every
 * later turn and are not re-checked once written.
 */
function validateExtracted(arr: unknown[]): ExtractionOutcome {
  const items: ExtractedMemory[] = [];
  let rejected = 0;

  for (const raw of arr) {
    if (typeof raw !== "object" || raw === null) {
      rejected++;
      continue;
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.category !== "string" || typeof item.content !== "string") {
      rejected++;
      continue;
    }
    if (!VALID_CATEGORIES.has(item.category)) {
      // Named in the log: this is the shape of a prompt the model is not
      // following, and it is invisible otherwise.
      console.warn(
        `[MemoryManager] Discarding memory with unknown category "${item.category}"`,
      );
      rejected++;
      continue;
    }
    const content = item.content.trim();
    if (content.length === 0 || content.length >= 500) {
      rejected++;
      continue;
    }
    items.push({
      category: item.category as MemoryCategory,
      content,
      // Carried through only when the model gave a usable number; anything
      // else stays undefined so the caller's fallback is what decides.
      ...(typeof item.turn === "number" ? { turn: item.turn } : {}),
    });
  }

  return { items, rejected, parsed: true };
}

/**
 * Save extracted memories with deduplication.
 * If a similar memory already exists, bump its access count instead.
 */
async function saveExtractedMemories(
  extracted: ExtractedMemory[],
  messageId: string,
): Promise<void> {
  const existing = await getAllMemories();

  for (const mem of extracted) {
    // Check for duplicates using word overlap
    const duplicate = findDuplicate(mem.content, existing);

    if (duplicate) {
      // Bump existing memory instead of creating duplicate
      await bumpMemoryAccess([duplicate.id]);
    } else {
      await saveMemory({
        id: uuid(),
        category: mem.category,
        content: mem.content,
        sourceMessageId: messageId,
        confidence: 1.0,
      });
    }
  }
}

/**
 * Find a duplicate memory using Jaccard word similarity.
 */
function findDuplicate(
  newContent: string,
  existing: Memory[],
): Memory | null {
  const newWords = new Set(
    newContent
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );

  for (const mem of existing) {
    const existingWords = new Set(
      mem.content
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 2),
    );

    const intersection = [...newWords].filter((w) => existingWords.has(w));
    const unionSize = new Set([...newWords, ...existingWords]).size;

    if (unionSize > 0 && intersection.length / unionSize > 0.6) {
      return mem;
    }
  }

  return null;
}

/** How many are looked at for a chat. How many it gets is in ./memory-selection. */
const RANKED_MEMORIES = 200;

/**
 * Get formatted memories for injection into the system prompt: the ones chosen for this chat.
 */
export async function getMemoriesForPrompt(
  chat: { conversationId: string | null; firstMessage: string } = { conversationId: null, firstMessage: "" },
): Promise<string | null> {
  await loadLimits();
  const memories = memoriesOfChat(chat.conversationId, await getTopMemories(Math.max(RANKED_MEMORIES, limit("memories"))), chat.firstMessage);
  if (memories.length === 0) return null;

  // NOTE: do NOT bump access_count/last_accessed here. Bumping on every prompt
  // injection pinned the same top-N memories forever: their last_accessed was
  // always "now", so the time-decay factor in getTopMemories stayed at ~1.0 and
  // decayMemories() could never fire. That made the ranking self-reinforcing
  // (memories that fell out of the top-N could never climb back) and froze out
  // newly extracted facts. Leave access metrics untouched at injection time.
  //
  // CANONICAL ORDER: decay ranking decides WHICH memories make the cut, but
  // the emitted order must be time-independent. The decay score embeds
  // Date.now(), so two calls with zero DB writes can flip the relative order
  // as the clock advances — which would change the stable-prefix bytes,
  // invalidating both the in-memory KV prefix (a silent ~30s re-prefill
  // mid-session) and the on-disk cold-start session cache. Sort the selected
  // rows by insertion order instead; the model doesn't care about bullet order.
  const lines = [...memories]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((m) => `- (${m.category}) ${m.content}`);
  return lines.join("\n");
}

// ── User-editable memory ────────────────────────────────────────────────
//
// Extraction is a guess made by a small model at the end of a turn, and device
// testing found the shape of guess it gets wrong: a user said "badgers... I
// mean beavers", and "badgers" was preserved as a topic interest while the
// correction that followed it seconds later was not. A wrong memory is not a
// wrong row in a table — it is injected into the system prompt of every later
// turn, so it keeps being wrong out loud. These three functions are how the
// user takes it back.

/**
 * The ceiling for a memory that extraction writes. The user is asked before one of theirs crosses it.
 */
export const MEMORY_CONTENT_MAX = 500;

/** A memory may not be emptied. Deleting one is a separate, deliberate act. */
export class EmptyMemoryError extends Error {
  constructor() {
    super("A memory cannot be empty.");
    this.name = "EmptyMemoryError";
  }
}

/** Longer than extraction would ever have written. */
export class MemoryTooLongError extends Error {
  constructor() {
    super(`A memory must be shorter than ${MEMORY_CONTENT_MAX} characters.`);
    this.name = "MemoryTooLongError";
  }
}

/** Every stored memory with its provenance, newest first, for the UI. */
export async function listMemories(): Promise<MemoryWithSource[]> {
  return listMemoriesWithSource();
}

/**
 * Stop injecting what the database no longer says.
 *
 * There is no TypeScript-side memory cache to clear: `getMemoriesForPrompt`
 * reads the database on every turn, so the next prompt is built from the
 * edited rows with no help from anyone. The stale copy lives one layer down,
 * and only on one backend.
 *
 * llama.cpp is self-correcting. The whole message array is re-sent each turn
 * and llama.rn reuses the longest common token prefix, so a changed memory
 * simply moves the divergence point back into the system prompt and the rest
 * re-prefills. The on-disk prefix session cache is keyed by a hash OF the
 * stable prefix text (see llm/session-cache), so an edited memory misses it by
 * construction and a later clean turn re-saves.
 *
 * QAIRT is not. That backend keeps a real KV cache owned by one conversation,
 * and its incremental chat template renders only the TAIL of the message array
 * for a continuation — the system prompt is whatever was prefilled when the
 * conversation started. Edit a memory mid-conversation and the old wording
 * stays in the KV, unreachable and still being attended to, until something
 * resets the session. Nothing would have: the boundary only runs on switching
 * or starting a chat, and the user who just came back from fixing a memory is
 * in the same conversation they left.
 *
 * So the reset is the invalidation. It takes the engine lock, so it cannot
 * land between a live generation's prefill and its decode; it waits, and the
 * turn after it re-prefills the corrected prompt. On llama.cpp it is a no-op.
 *
 * Never throws: the write has already happened and is the part that had to
 * succeed. A failed reset costs a stale prompt until the next boundary, which
 * is worth reporting and not worth failing the user's edit over.
 */
async function dropRetainedPrompt(): Promise<void> {
  try {
    await resetConversationSession();
  } catch (err) {
    console.warn("[MemoryManager] Session reset after a memory change failed:", err);
  }
}

/**
 * Replace a memory's wording, keeping its identity.
 *
 * Same row, same id, same category, same provenance — one column changes. The
 * category stays put deliberately in this first version: the five values are
 * extraction's vocabulary and remapping one is a semantic decision, while
 * fixing "badgers" to "beavers" is not.
 *
 * Returns the text as stored, which is the trimmed input, so a caller can show
 * exactly what it wrote rather than what was typed.
 */
export async function editMemory(id: string, content: string, anyway = false): Promise<string> {
  const trimmed = content.trim();
  if (trimmed.length === 0) throw new EmptyMemoryError();
  if (trimmed.length >= MEMORY_CONTENT_MAX && !anyway) throw new MemoryTooLongError();
  await updateMemoryContent(id, trimmed);
  await dropRetainedPrompt();
  return trimmed;
}

/**
 * Forget one memory.
 *
 * Touches the `memories` row and nothing else. The turn that produced it stays
 * in its conversation — the user is correcting what LODNARB concluded, not
 * editing their own history — and no other memory is read or written.
 */
export async function forgetMemory(id: string): Promise<void> {
  await dbDeleteMemory(id);
  await dropRetainedPrompt();
}

/**
 * Run periodic decay on old unused memories.
 * Call this on app startup or periodically.
 */
export async function runMemoryDecay(): Promise<void> {
  try {
    await dbDecayMemories();
  } catch (err) {
    console.warn("[MemoryManager] Decay failed:", err);
  }
}
