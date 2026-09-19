// Memory Manager — extracts and manages personal facts from conversations.
// Uses the LLM to understand natural language mentions of preferences, facts, routines, etc.
// Runs asynchronously after each assistant response (fire-and-forget).

import { v4 as uuid } from "uuid";
import { generate, isLoaded, stopGeneration } from "../llm/llm-engine";
import type { CompletionMessage } from "../llm/llm-engine";
import {
  saveMemory,
  getAllMemories,
  getTopMemories,
  findMemoryByContent,
  bumpMemoryAccess,
  decayMemories as dbDecayMemories,
  enqueuePendingExtraction,
  getPendingExtractions,
  clearPendingExtractions,
  bumpPendingExtractionAttempts,
} from "../storage/database";
import type { Memory } from "../storage/database";
import { stripThinkTags } from "./response-parser";
import type { Language } from "./types";

type MemoryCategory = Memory["category"];

// Re-export the pure extraction gate (defined in a dependency-free module so it
// can be unit-tested without the LLM engine).
export { shouldExtractMemory } from "./memory-gate";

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
const EXTRACTION_TIMEOUT_MS = 30_000;
const EXTRACTION_MAX_TOKENS = 256;
const CONTEXT_SAFETY_MARGIN = 128;

/**
 * Cancel an in-flight extraction so the user's next message isn't queued
 * behind a background LLM pass. Safe to call when nothing is running.
 */
export function cancelExtraction(): void {
  if (!extractionRunning) return;
  extractionAbort = true;
  stopGeneration().catch(() => {});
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
Rispondi con SOLO un array JSON valido di oggetti {"turn": <numero>, "category": "...", "content": "..."} — niente testo, niente spiegazioni.
"turn" deve essere il numero del messaggio da cui proviene il fatto.
Categorie valide: preference, fact, routine, contact_note, topic_interest
Ignora le righe [Contesto temporale: ...]: sono annotazioni di sistema, non fatti dell'utente.
Non estrarre cio che e gia noto su questo utente.
Se non ci sono fatti nuovi, rispondi []
Non inventare nulla. Estrai SOLO informazioni esplicitamente dette dall'utente.`
      : `Here are the user's MOST RECENT messages, each with its number:

${numbered}

Extract the NEW personal facts the user explicitly stated in these messages.
Reply with ONLY a valid JSON array of {"turn": <number>, "category": "...", "content": "..."} objects — no prose, no explanation.
"turn" must be the number of the message the fact came from.
Valid categories: preference, fact, routine, contact_note, topic_interest
Ignore [Time context: ...] lines — they are system annotations, not user facts.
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

  extractionRunning = true;
  extractionAbort = false;
  let generationDone = false;
  const timeoutId = setTimeout(() => {
    if (generationDone) return;
    console.warn("[MemoryManager] Extraction timed out, stopping generation");
    extractionAbort = true;
    stopGeneration().catch(() => {});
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
        if (extractionAbort) stopGeneration().catch(() => {});
      },
    );
    generationDone = true;
    clearTimeout(timeoutId);

    const extracted = parseExtractionResult(stripThinkTags(result.text));

    // Attribute each fact back to the turn that stated it. A missing or
    // out-of-range turn number falls back to the newest pending turn rather
    // than dropping the fact: it was still stated, and a slightly wrong source
    // id is a smaller loss than losing the memory.
    const fallbackId = pending[pending.length - 1].messageId;
    for (const mem of extracted) {
      const idx = typeof mem.turn === "number" ? mem.turn - 1 : -1;
      const sourceId =
        idx >= 0 && idx < pending.length ? pending[idx].messageId : fallbackId;
      await saveExtractedMemories([mem], sourceId);
    }

    // Durably stored — only now may the queue forget them.
    await clearPendingExtractions(ids);
    return extracted.length;
  } catch (err) {
    if (!extractionAbort) {
      console.warn("[MemoryManager] Extraction failed:", err);
    }
    // Count the failure so one unparseable turn cannot block the queue forever.
    await bumpPendingExtractionAttempts(ids).catch(() => {});
    return 0;
  } finally {
    clearTimeout(timeoutId);
    extractionRunning = false;
    extractionAbort = false;
  }
}

/**
 * Parse the LLM extraction output into structured memories.
 */
function parseExtractionResult(raw: string): ExtractedMemory[] {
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

  return [];
}

function validateExtracted(arr: unknown[]): ExtractedMemory[] {
  return arr
    .filter(
      (item): item is { category: string; content: string } =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).category === "string" &&
        typeof (item as Record<string, unknown>).content === "string" &&
        VALID_CATEGORIES.has((item as Record<string, unknown>).category as string),
    )
    .map((item) => ({
      category: item.category as MemoryCategory,
      content: item.content.trim(),
      // Carried through only when the model gave a usable number; anything
      // else stays undefined so the caller's fallback is what decides.
      ...(typeof (item as Record<string, unknown>).turn === "number"
        ? { turn: (item as Record<string, unknown>).turn as number }
        : {}),
    }))
    .filter((m) => m.content.length > 0 && m.content.length < 500);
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

/**
 * Get formatted memories for injection into the system prompt.
 */
export async function getMemoriesForPrompt(
  limit = 15,
): Promise<string | null> {
  const memories = await getTopMemories(limit);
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
