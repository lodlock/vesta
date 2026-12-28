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
  // Shared
  "common.close": "Close",

  // Chat header title (#138)
  "chat.title.openHint": "Shows the full title",
  "chat.title.dialogLabel": "Conversation title",

  // Chat composer
  "chat.input.placeholder": "Message...",

  // Assistant speech (#141)
  "settings.assist.openChatStopsSpeech.title": "Stop speaking on Open chat",
  "settings.assist.openChatStopsSpeech.hint":
    "Off keeps a spoken answer playing when you tap Open chat, so it carries on in the chat.",
  "settings.assist.powerButtonSilences.title": "Sleep/wake button silences speech",
  "settings.assist.powerButtonSilences.hint":
    "Pressing the sleep/wake button while an answer is spoken stops it, without opening the app. The screen stays on while the answer is read, so it never stops on its own.",

  // A spoken answer that reached its length limit
  "assist.longAnswer.spoken": "This is a long answer. It continues in the chat.",
  "assist.longAnswer.countdown": "This answer continues in the chat in {seconds} s",
  "assist.longAnswer.cancel": "Stay here",
  "settings.assist.moveToChat.title": "Continue long answers in the chat",
  "settings.assist.moveToChat.hint":
    "When an answer reaches the length limit, the assistant counts down, opens the chat and writes the rest there. You can cancel while it counts. On the lock screen, unlock the phone and tap Open chat first.",
  "settings.assist.moveToChat.off": "Never",
  "chat.continue": "Continue",

  // Play and pause for spoken answers
  "speech.play": "Play",
  "speech.pause": "Pause",
  "speech.continue": "Continue",
  "speech.stop": "Stop",
  "speech.playing": "Reading aloud",
  "speech.paused": "Paused",

  // Writing mode of one conversation
  "writing.title": "Writing mode",
  "writing.explain":
    "For stories, roleplay, lyrics and music planning in this conversation. While it is on, LODNARB only writes here: alarms, reminders and other actions do not run, and your memories and personal context are not used.",
  "writing.creativity": "Creativity",
  "writing.creativityHint":
    "Choose a value to turn the mode on. Lower stays closer to what you asked, higher is freer and can lose the thread.",
  "writing.instruction": "What the model is told",
  "writing.turnOff": "Turn off",
  "writing.close": "Close",
  "writing.bar": "Writing mode is on. Actions do not run here.",
  "writing.change": "Change",
  "writing.open": "Writing mode for this conversation",
  "writing.notSaved": "The writing mode could not be saved. Please try again.",
  "writing.notRead": "The writing mode of this conversation could not be read. Nothing was sent to the model. Please try again.",

  "chat.model.loading.hint": " You can already write.",
  "model.loading": "The model is loading…",
  "model.loading.seconds": "The model is loading… {seconds} s",
  "model.loading.percent": "The model is loading… {percent}%",
  "model.loadFailed": "The model could not be loaded.",

  // NPU size warning (brief 007). An estimate, and it says so.
  "npuFit.title": "This model may be too large for the NPU",
  "npuFit.tooLarge":
    "{model} needs about {needed} GB at once. The NPU can hold about {window} GB. It may take very long or never answer. The CPU or the GPU is the safer choice.",
  "npuFit.unknownTitle": "Not known if this model fits the NPU",
  "npuFit.moe":
    "{model} is an expert (MoE) model: only some of its {size} GB is used for each word. How much of it the NPU has to hold at once is not known. It may be slow or never answer. The CPU or the GPU is the safer choice.",
  "npuFit.unknown":
    "LODNARB could not read how much memory {model} needs, so it does not know if it fits. If no answer comes, choose the CPU or the GPU.",
  "npuFit.useAnyway": "Use anyway",
  "npuFit.dontShowAgain": "Use, don't show again",
  "npuFit.cancel": "Cancel",
  "npuFit.notChosen": "Nothing was changed.",

  // Reminders
  "reminders.notExact":
    'It may arrive a few minutes late, because exact alarms are off for LODNARB. To fix this, allow "Alarms & reminders" for LODNARB in Android settings.',
} as const;

export type StringId = keyof typeof EN;

export function t(id: StringId, vars?: Readonly<Record<string, string | number>>): string {
  const text: string = EN[id];
  if (!vars) return text;
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (slot, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : slot,
  );
}
