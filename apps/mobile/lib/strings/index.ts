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

  // Bug reports (offline). Nothing here sends anything.
  "bug.title": "Bug reports",
  "bug.settings.hint": "Collect faults on this phone, without internet. You decide what is in a report and when you pass it on.",
  "bug.open": "Open bug reports",
  "bug.intro": "Reports stay on this phone until you copy or save them. LODNARB never sends them.",
  "bug.new": "New report",
  "bug.none": "No reports yet.",
  "bug.untitled": "Untitled report",
  "bug.report": "Report a problem",
  "bug.reportChat": "Report a problem with this chat",
  "bug.working": "Collecting details…",
  "bug.failed": "The report could not be made: {reason}",
  "bug.unreadable": "The reports could not be opened: {reason}",
  "bug.full": "There are {max} automatic reports you have not looked at. No new ones are recorded until you delete or edit some.",
  "bug.select": "Select",
  "bug.selectAll": "All",
  "bug.selectDone": "Done",
  "bug.previewSelected": "Preview ({count})",
  "bug.deleteSelected": "Delete ({count})",
  "bug.status.captured": "Recorded by LODNARB",
  "bug.status.draft": "Draft",
  "bug.status.ready": "Ready to share",
  "bug.repeats": "came again {count} times",
  "bug.copiedAt": "copied {time}",
  "bug.exportedAt": "saved as a file {time}",
  "bug.delete.title": "Delete {count} report(s)?",
  "bug.delete.body": "They are removed from this phone. This cannot be undone.",
  "bug.delete.confirm": "Delete",
  "bug.cancel": "Cancel",

  "bug.crash.title": "LODNARB ended unexpectedly",
  "bug.crash.body": "A report about it was saved on this phone. Do you want to look at it?",
  "bug.crash.open": "Open report",
  "bug.crash.later": "Later",

  "bug.options.title": "Settings",
  "bug.options.capture": "Record failed answers and crashes",
  "bug.options.captureHint": "Saves a report on this phone when an answer fails or LODNARB crashes. It also needs “Record diagnostic events” in Diagnostics.",
  "bug.options.offer": "Ask after a crash",
  "bug.options.offerHint": "Offers the report at the next start.",
  "bug.options.format": "Format for copying and saving",
  "bug.options.reset": "Reset to defaults",
  "bug.format.markdown": "Markdown",
  "bug.format.text": "Plain text",
  "bug.format.json": "JSON",

  "bug.field.title": "Title",
  "bug.field.description": "Description",
  "bug.field.steps": "Steps to reproduce",
  "bug.field.expected": "Expected",
  "bug.field.actual": "What happened instead",
  "bug.include.title": "Private information",
  "bug.include.hint": "All of this is left out unless you switch it on for this report. Passwords, keys and tokens are always removed where LODNARB recognises them.",
  "bug.include.noChat": "This report does not belong to a chat.",
  "bug.include.failed": "This could not be read: {reason}",
  "bug.chat.last": "Last {count} messages",
  "bug.chat.all": "Whole chat",
  "bug.chat.copied": "{count} messages are in this report.",
  "bug.memories.copied": "{count} memories are in this report.",
  "bug.category.chat": "Chat text",
  "bug.category.memories": "Memories",
  "bug.category.files": "File names and paths",
  "bug.category.device": "Phone maker and model",
  "bug.category.logs": "More of the event log",
  "bug.markReady": "Mark as ready",
  "bug.markDraft": "Back to draft",
  "bug.preview": "Preview, copy or save",
  "bug.gone": "This report no longer exists.",

  "bug.preview.title": "Preview",
  "bug.preview.exact": "Exactly this text is copied or saved. Please read it: LODNARB cannot recognise every private detail.",
  "bug.copy": "Copy contents",
  "bug.copied": "Copied. Nothing was sent.",
  "bug.save": "Save as a file",
  "bug.saved": "Saved. Nothing was sent.",
  "bug.tooLarge": "This text is too large to copy at once ({size} KB). Save it as a file, or copy it in {parts} parts, one after the other.",
  "bug.copyPart": "Copy part {n} of {total}",
  "bug.partCopied": "Part {n} of {total} is copied.",
  "bug.partHeader": "[LODNARB bug report {id}, part {n} of {total}]",

  "bug.kind.manual": "Written by the user",
  "bug.kind.chat": "Problem with a chat",
  "bug.kind.answer": "Problem with an answer",
  "bug.kind.failedAnswer": "Failed answer",
  "bug.kind.error": "Error message",
  "bug.kind.jsCrash": "Crash of the app",
  "bug.kind.appExit": "The app was ended",
  "bug.missing.unavailable": "not available",
  "bug.missing.notCollected": "not collected",
  "bug.missing.excludedByUser": "excluded by the user",
  "bug.section.app": "App",
  "bug.section.engine": "Engine",
  "bug.section.answer": "This answer",
  "bug.section.settings": "Setting",
  "bug.section.phone": "Phone",
  "bug.cutAt": "[Only the first {limit} of {total} characters were kept.]",
  "bug.wordsNotKept": "[{length} characters, not kept in an automatic report]",
  "bug.logUnavailable": "The event log could not be read.",

  "bug.out.id": "Report",
  "bug.out.format": "Format",
  "bug.out.source": "Source",
  "bug.out.time": "Time of the fault (UTC)",
  "bug.out.written": "Report made (UTC)",
  "bug.out.changed": "Last changed (UTC)",
  "bug.out.kind": "Kind",
  "bug.out.code": "Error code",
  "bug.out.repeats": "Came again shortly after",
  "bug.out.empty": "(not filled in)",
  "bug.out.none": "none",
  "bug.out.message": "Error message",
  "bug.out.stack": "Stack trace",
  "bug.out.atFault": "Measured at the time of the fault",
  "bug.out.whenWritten": "Measured later, when the report was made",
  "bug.out.log": "Event log before the fault",
  "bug.out.privacy": "Privacy",
  "bug.out.included": "Included by the user",
  "bug.out.excluded": "Left out",
  "bug.out.limits": "Recognised credentials were removed. This cannot find everything.",
  "bug.out.begin": "Report {n} of {total} begins: {id}",
  "bug.out.end": "Report {n} of {total} ends: {id}",

  "bug.fact.none": "none",
  "bug.fact.version": "version and build",
  "bug.fact.commit": "source commit",
  "bug.fact.uncommitted": "built with uncommitted changes",
  "bug.fact.buildParts": "optional parts",
  "bug.fact.signing": "signing",
  "bug.fact.loadedModel": "loaded model",
  "bug.fact.loadedEngine": "loaded with",
  "bug.fact.loadedCompute": "loaded on",
  "bug.fact.contextSize": "context size",
  "bug.fact.lastModel": "last finished answer, model",
  "bug.fact.lastAt": "last finished answer, time (UTC)",
  "bug.fact.lastEngine": "last finished answer, engine",
  "bug.fact.lastCompute": "last finished answer, ran on",
  "bug.fact.lastArtifact": "last finished answer, model format",
  "bug.fact.runtimeVersion": "engine version",
  "bug.fact.loadMs": "load time (ms)",
  "bug.fact.firstTokenMs": "time to the first token (ms)",
  "bug.fact.promptTokens": "prompt tokens",
  "bug.fact.answerTokens": "answer tokens",
  "bug.fact.tokensPerSecond": "tokens per second",
  "bug.fact.stopReason": "reason for stopping",
  "bug.fact.language": "language",
  "bug.fact.threads": "threads",
  "bug.fact.keepInMemory": "keep model in memory",
  "bug.fact.smallCache": "smaller cache",
  "bug.fact.confirmActions": "confirm actions",
  "bug.fact.android": "Android",
  "bug.fact.chip": "chip",
  "bug.fact.abi": "processor type",
  "bug.fact.maker": "maker",
  "bug.fact.model": "model",
  "bug.fact.memoryTotalMb": "memory in total (MB)",
  "bug.fact.memoryFreeMb": "free memory (MB)",
  "bug.fact.storageTotalMb": "storage in total (MB)",
  "bug.fact.storageFreeMb": "free storage (MB)",
  "bug.fact.heat": "heat state",
  "bug.fact.battery": "battery (%)",
  "bug.fact.charging": "charging",
  "bug.fact.powerSave": "power saving",
  "bug.fact.exitReason": "Android's reason for the end",
  "bug.fact.exitStatus": "exit status or signal",
  "bug.fact.exitImportance": "importance (100 = on screen)",
  "bug.fact.exitMemoryMb": "memory used at the end (MB)",
  "bug.fact.exitDescription": "Android's description",
} as const;

export type StringId = keyof typeof EN;

export function t(id: StringId, vars?: Readonly<Record<string, string | number>>): string {
  const text: string = EN[id];
  if (!vars) return text;
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (slot, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : slot,
  );
}
