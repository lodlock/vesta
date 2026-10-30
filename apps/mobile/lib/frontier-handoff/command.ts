/**
 * The deterministic EXPLICIT-PROVIDER command parser. Pure.
 *
 * Recognizes only a deliberately narrow grammar, anchored at the start of the utterance:
 *
 *   Ask <provider> <request>          Chiedi a <provider> <request>
 *   Ask <provider>: <request>         Chiedi a <provider>: <request>
 *   Ask <provider>. <request>         (also ","; dictation punctuates "Ask ChatGPT. This is…")
 *   Open <provider> Voice             Apri <provider> Voice
 *   Launch <provider> Voice           Avvia <provider> Voice
 *
 * Provider names come from the EFFECTIVE catalog (ids and effective aliases, normalized the
 * same way the catalog normalizes them). There is no second provider-name table here.
 *
 * What this module never does:
 *   - fuzzy-match ("Ask ChatGTP …" is not a provider command; it stays an ordinary message);
 *   - rewrite the request: the payload is the user's own text with only the command syntax
 *     removed (outer whitespace trimmed, nothing else touched);
 *   - invent a payload for a bare "Ask Claude";
 *   - pick one of several providers, or one of several places the request could start.
 *
 * An unknown name is NOT a provider command — "Ask Bob about dinner" must reach the ordinary
 * pipeline unchanged — so it returns null rather than a refusal.
 */

import { normalizeAlias } from "../frontier/records";
import type { EffectiveCatalog } from "../frontier/resolver";
import type { HandoffCapabilityId } from "../frontier/types";

export type CommandSyntax = "ask" | "ask_colon" | "ask_punctuation" | "open_voice";

export type ParsedProviderCommand =
  | {
      readonly kind: "request";
      readonly providerId: string;
      readonly capability: HandoffCapabilityId;
      /** The user's request, exactly; null for a capability that carries none (voice). */
      readonly payload: string | null;
      readonly syntax: CommandSyntax;
    }
  | {
      readonly kind: "refused";
      readonly reason: "empty_payload" | "ambiguous_provider" | "ambiguous_split" | "invalid_provider";
      readonly capability: HandoffCapabilityId;
      /** The provider, when one was identified (empty payload, ambiguous split, invalid record). */
      readonly providerId: string | null;
      /** Provider ids a name matched, for an ambiguous name. Sorted. */
      readonly candidates: readonly string[];
      readonly error: string | null;
    };

const ASK = /^\s*(?:ask|chiedi\s+a)\s+([\s\S]*)$/i;
const OPEN_VOICE = /^\s*(?:open|launch|apri|avvia)\s+([\s\S]+?)\s+voice\s*[.!]?\s*$/i;
const VERB = /^\s*(?:ask|chiedi\s+a|open|launch|apri|avvia)\s+\S/i;

/** Cheap gate, no catalog read: could this utterance be a provider command at all? */
export function mayBeProviderCommand(text: string): boolean {
  return VERB.test(text);
}

type NameTarget = { readonly kind: "provider"; readonly id: string } | { readonly kind: "invalid"; readonly id: string; readonly error: string };

/** Every name the effective catalog answers to, normalized, with what it names. */
function catalogNames(cat: EffectiveCatalog): Map<string, NameTarget[]> {
  const names = new Map<string, NameTarget[]>();
  const add = (name: string, t: NameTarget) => {
    const n = normalizeAlias(name);
    if (!n) return;
    const list = names.get(n) ?? [];
    if (!list.some((x) => x.id === t.id && x.kind === t.kind)) list.push(t);
    names.set(n, list);
  };
  for (const p of cat.providers) {
    add(p.id, { kind: "provider", id: p.id });
    for (const a of p.aliases.value) add(a, { kind: "provider", id: p.id });
  }
  // A user record that cannot be applied still answers to its id — refused with its error,
  // never silently treated as unknown. A resolvable provider with that name takes precedence,
  // exactly as the resolver's own lookup does.
  for (const r of cat.invalidRecords) {
    if (r.kind === "custom_provider" && !names.has(normalizeAlias(r.providerId))) {
      add(r.providerId, { kind: "invalid", id: r.providerId, error: r.error });
    }
  }
  return names;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What may sit between the provider name and the request: a colon, or a full stop / comma that
 * is followed by a space or the end. Speech-to-text punctuates "Ask ChatGPT. This is…"; the
 * space requirement keeps "chatgpt.com" from reading as "chatgpt" + ".".
 */
const SEPARATOR = /^\s*(?::|[.,](?=\s|$))/;
const distinctIds = (ts: readonly NameTarget[]) => [...new Set(ts.map((t) => t.id))].sort();

function refused(
  reason: Extract<ParsedProviderCommand, { kind: "refused" }>["reason"],
  capability: HandoffCapabilityId,
  extra: { providerId?: string | null; candidates?: readonly string[]; error?: string | null } = {},
): ParsedProviderCommand {
  return {
    kind: "refused",
    reason,
    capability,
    providerId: extra.providerId ?? null,
    candidates: extra.candidates ?? [],
    error: extra.error ?? null,
  };
}

/** The one thing a name resolved to, or the refusal an ambiguous name produces. */
function single(
  targets: readonly NameTarget[],
  capability: HandoffCapabilityId,
): { readonly ok: true; readonly target: NameTarget } | { readonly ok: false; readonly refusal: ParsedProviderCommand } {
  const ids = distinctIds(targets);
  if (ids.length > 1) return { ok: false, refusal: refused("ambiguous_provider", capability, { candidates: ids }) };
  return { ok: true, target: targets[0] };
}

function fromTarget(target: NameTarget, capability: HandoffCapabilityId): ParsedProviderCommand | string {
  return target.kind === "invalid"
    ? refused("invalid_provider", capability, { providerId: target.id, error: target.error })
    : target.id;
}

function parseVoice(nameText: string, names: Map<string, NameTarget[]>): ParsedProviderCommand | null {
  const capability: HandoffCapabilityId = "voice_handoff";
  const targets = names.get(normalizeAlias(nameText));
  if (!targets) return null;
  const one = single(targets, capability);
  if (!one.ok) return one.refusal;
  const id = fromTarget(one.target, capability);
  if (typeof id !== "string") return id;
  return { kind: "request", providerId: id, capability, payload: null, syntax: "open_voice" };
}

function parseAsk(rest: string, names: Map<string, NameTarget[]>): ParsedProviderCommand | null {
  const capability: HandoffCapabilityId = "text_handoff";
  // Every catalog name the remainder starts with, at a word boundary (space, separator or end).
  const hits: { len: number; targets: NameTarget[] }[] = [];
  for (const [name, targets] of names) {
    const re = new RegExp(`^${name.split(" ").map(escape).join("\\s+")}(?=$|\\s|:|[.,](?:\\s|$))`, "i");
    const m = re.exec(rest);
    if (m) hits.push({ len: m[0].length, targets });
  }
  if (!hits.length) return null;

  const ids = distinctIds(hits.flatMap((h) => h.targets));
  if (ids.length > 1) return refused("ambiguous_provider", capability, { candidates: ids });

  // One provider, possibly under names of different lengths ("claude" / "claude ai"). Where the
  // request starts is then a real question; an explicit separator after exactly one of them
  // answers it, and anything else is refused rather than guessed — guessing would edit the payload.
  let chosen = hits[0];
  const lengths = [...new Set(hits.map((h) => h.len))];
  if (lengths.length > 1) {
    const colon = hits.filter((h) => SEPARATOR.test(rest.slice(h.len)));
    const colonLengths = [...new Set(colon.map((h) => h.len))];
    if (colonLengths.length !== 1) {
      return refused("ambiguous_split", capability, { providerId: ids[0] });
    }
    chosen = colon[0];
  }

  const one = single(chosen.targets, capability);
  if (!one.ok) return one.refusal;
  const id = fromTarget(one.target, capability);
  if (typeof id !== "string") return id;

  const after = rest.slice(chosen.len);
  const sep = SEPARATOR.exec(after);
  const payload = (sep ? after.slice(sep[0].length) : after).trim();
  if (!payload) return refused("empty_payload", capability, { providerId: id });
  return { kind: "request", providerId: id, capability, payload, syntax: !sep ? "ask" : sep[0].trim() === ":" ? "ask_colon" : "ask_punctuation" };
}

/**
 * Parses an explicit provider command against the effective catalog.
 *
 * Null means "not a provider command" — including an unknown name — and the utterance belongs
 * to the ordinary pipeline. A refusal means it IS one, addressed to a provider, and must not
 * reach a model or an executor.
 */
export function parseProviderCommand(text: string, cat: EffectiveCatalog): ParsedProviderCommand | null {
  if (!mayBeProviderCommand(text)) return null;
  const names = catalogNames(cat);
  const voice = OPEN_VOICE.exec(text);
  if (voice) return parseVoice(voice[1], names);
  const ask = ASK.exec(text);
  if (ask) return parseAsk(ask[1], names);
  return null;
}
