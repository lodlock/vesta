// User-facing UI text, by id, in one place.
//
// Owner decision (brief 005, 24 December 2026): English only for now, but every
// new or changed text is an entry here with a stable id, so that localization
// later is a table to fill, not a hunt through components. Components never
// hold a fixed user-facing string of their own; they call `t(id)`.
//
// Existing texts elsewhere (including the Italian ones in lib/navigation/strings.ts
// and the components that switch on `language`) are untouched; moving them here
// is a separate, later task.
//
// Ids are dotted: `<area>.<thing>[.<detail>]`. Values may hold `{name}` slots,
// filled by `t(id, { name: value })`; a slot with no value stays as written, so a
// missing argument is visible rather than silently empty.

export const EN = {
  // Chat composer
  "chat.input.placeholder": "Message...",
} as const;

export type StringId = keyof typeof EN;

export function t(id: StringId, vars?: Readonly<Record<string, string | number>>): string {
  const text: string = EN[id];
  if (!vars) return text;
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (slot, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : slot,
  );
}
