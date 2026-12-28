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

  // BigMoE engine (brief 011): expert models larger than memory
  "bigmoe.compute.npuReads": "NPU reads, CPU writes",
  "bigmoe.compute.cpuOnly": "CPU only",
  "bigmoe.compute.npuOnly": "NPU only",
  "bigmoe.compute.npuLayers": "{layers} layers on the NPU, the rest on the CPU",
  "bigmoe.compute.unchecked": "The engine does not compare the NPU's results with the CPU here. Odd text would be the only sign.",
  "bigmoe.compute.npuOnlyLarge": "This model is larger than the NPU can hold at once, so it may be very slow.",
  "bigmoe.dense.title": "Ordinary models on BigMoE",
  "bigmoe.dense.hint": "Not proven on a phone yet. Expert models do not need this.",
  "bigmoe.dense.body": "{model} is an ordinary model. BigMoE can run it on the NPU.",
  "bigmoe.wait.title": "BigMoE: wait for the NPU (seconds)",
  "bigmoe.wait.hint":
    "If the NPU gives no answer for this long, the engine ends itself. 0 turns the limit off. Applies from the next engine start. LODNARB still asks every 3 minutes without any text whether to keep waiting.",
  "bigmoe.wait.invalid": "Enter whole seconds from 0 to 86400.",
  "bigmoe.exit.npuSilent":
    "The NPU gave no answer for {seconds} seconds, so the BigMoE engine ended itself. The next message starts it again.",
  "bigmoe.error.notPlaced": "no part of the model was put on the NPU",
  "bigmoe.compute.title": "How this model runs",
  "bigmoe.compute.cpuHint": "Works without an NPU. Long messages take much longer to read.",
  "bigmoe.compute.nextLoad": "Applies the next time the model is loaded.",
  "bigmoe.compute.reload": "Load again now",
  "bigmoe.offer.noEngine": "This build does not contain the BigMoE engine.",
  "bigmoe.offer.cpuTooOld": "This phone's processor is too old for the BigMoE engine.",
  "bigmoe.offer.noNpuFile": "This build does not contain the engine's NPU part.",
  "bigmoe.offer.otherChip": "The engine's NPU part is made for another chip (SM8850), not for {chip}.",
  "bigmoe.offer.unknownChip": "an unknown one",
  "bigmoe.register.button": "Run with BigMoE",
  "bigmoe.register.reading": "Reading the model file...",
  "bigmoe.register.title": "Run with BigMoE",
  "bigmoe.register.body":
    "{model} is an expert model: only some of it is used for each word. BigMoE keeps that part in memory and reads the rest from storage, so the model can be larger than memory.",
  "bigmoe.register.shared": "This adds a second entry for the same file. Nothing is copied.",
  "bigmoe.register.parts": "The model has {count} files, {size} GB together.",
  "bigmoe.register.refused": "Cannot run with BigMoE",
  "bigmoe.register.already": "BigMoE: already added as \"{model}\".",
  "bigmoe.register.confirm": "Add",
  "bigmoe.register.name": "{model} (BigMoE)",
  "bigmoe.refuse.gone": "That model is no longer installed.",
  "bigmoe.refuse.notReady": "{model} is not ready.",
  "bigmoe.refuse.kind": "{model} is not a downloaded or imported chat model in GGUF format.",
  "bigmoe.refuse.place": "{model} is not stored in LODNARB's own model folder.",
  "bigmoe.refuse.unreadable": "The model file could not be read: {reason}",
  "bigmoe.refuse.notExpert": "{model} is not an expert (MoE) model, so BigMoE has no advantage for it.",
  "bigmoe.refuse.firstPart": "This is part {index} of {count}. Choose the entry of part 1.",
  "bigmoe.refuse.partMissing": "Part {index} of {count} is not on this phone yet. Download or import it, then try again.",
  "bigmoe.refuse.partCount": "The file name says {named} parts, but the file itself says {declared}.",
  "bigmoe.facts.experts": "Expert model: {used} of {count} experts used per word",
  "bigmoe.facts.expertsShort": "Expert model: {count} experts",
  "bigmoe.phase.starting": "Starting the engine...",
  "bigmoe.phase.loading": "Loading the model, {seconds} s so far...",
  "bigmoe.phase.reading": "Reading your message...",
  "bigmoe.phase.readingPart": "Reading your message: {percent}%",
  "bigmoe.phase.writing": "Writing...",
  "bigmoe.phase.stopping": "Stopping the engine...",
  "bigmoe.phase.ready": "Loaded",
  "bigmoe.exit.unknown": "The BigMoE engine is no longer running.",
  "bigmoe.exit.killed":
    "Android ended the BigMoE engine, most likely because memory ran out. Close other apps and try again.",
  "bigmoe.exit.cpu": "The BigMoE engine cannot run on this phone's processor.",
  "bigmoe.exit.signal": "The BigMoE engine crashed (signal {signal}). Diagnostics has its last lines.",
  "bigmoe.exit.code": "The BigMoE engine ended by itself (code {code}). Diagnostics has its last lines.",
  "bigmoe.error.start": "The BigMoE engine did not start: {reason}",
  "bigmoe.error.notRunning": "The BigMoE engine is not running. Load the model again.",
  "bigmoe.error.stillRunning": "Another model is still loaded in the BigMoE engine.",
  "bigmoe.error.loadUnknown": "The BigMoE engine could not load the model and gave no reason.",
  "bigmoe.error.npu":
    "The NPU could not be used, so the model was not loaded. To run it without the NPU, choose \"CPU only\" for it. The engine said: {reason}",
  "bigmoe.error.contextFull": "The message is too long for this model's context size.",
  "bigmoe.error.request": "The BigMoE engine reported: {reason}",
  "bigmoe.ask.title": "The NPU was not used",
  "bigmoe.ask.loadFailed":
    "{model} was not loaded, because the NPU part did not start. \"CPU only\" works without the NPU, but takes much longer to read long messages.",
  "bigmoe.ask.promptMissed":
    "The CPU read your last message to {model}, not the NPU. That is slower. Keep the NPU and see if the next message works, or change to \"CPU only\"?",
  "bigmoe.ask.leave": "Keep the NPU",
  "bigmoe.ask.cpuOnly": "Use CPU only",

  // Assistant speech (#141)
  "settings.assist.openChatStopsSpeech.title": "Stop speaking on Open chat",
  "settings.assist.openChatStopsSpeech.hint":
    "Off keeps a spoken answer playing when you tap Open chat, so it carries on in the chat.",
  "settings.assist.powerButtonSilences.title": "Sleep/wake button silences speech",
  "settings.assist.powerButtonSilences.hint":
    "Pressing the sleep/wake button while an answer is spoken stops it, without opening the app. The screen stays on while the answer is read, so it never stops on its own.",

  // Reminders
  "reminders.set.notExact":
    'Reminder set: "{text}". It may arrive a few minutes late, because exact alarms are off for LODNARB. To fix this, allow "Alarms & reminders" for LODNARB in Android settings.',
} as const;

export type StringId = keyof typeof EN;

export function t(id: StringId, vars?: Readonly<Record<string, string | number>>): string {
  const text: string = EN[id];
  if (!vars) return text;
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (slot, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : slot,
  );
}
