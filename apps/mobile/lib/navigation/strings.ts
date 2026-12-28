// Shell wording, EN and IT (CLAUDE.md §18).

import type { Language } from "../orchestrator/types";
import type { CoreDestinationId, ShellLayout } from "./destinations";

interface ShellStrings {
  title: Record<CoreDestinationId, string>;
  /** Names that differ in the workspace-first layout. */
  workspaceTitle: Partial<Record<CoreDestinationId, string>>;
  detail: Partial<Record<CoreDestinationId, string>>;
  back: string;
  homeStatus: string;
  homeContinue: string;
  homeGoTo: string;
  untitledChat: string;
  modelLoaded: string;
  modelNotLoaded: string;
  modelLoading: string;
  reply: { device: string; chatgpt_plan: string; unknown: string };
  mcp: { device: string; network: string };
  createEmptyTitle: string;
  createEmptyBody: string;
  discoverEmptyTitle: string;
  discoverEmptyBody: string;
  discoverModels: string;
  layoutTitle: string;
  layoutHint: string;
  layoutName: Record<ShellLayout, string>;
  layoutSaveFailed: string;
}

const EN: ShellStrings = {
  title: {
    "core.home": "Home",
    "core.assistant": "Assistant",
    "core.create": "Create",
    "core.library": "Library",
    "core.manage": "Settings",
    "core.conversations": "Conversations",
    "core.documents": "Documents",
    "core.memory": "Memory",
    "core.models": "Models",
    "core.discover": "Discover",
  },
  workspaceTitle: { "core.create": "Workspace", "core.manage": "Manage" },
  detail: {
    "core.library": "Conversations, documents and memory",
    "core.conversations": "Read or continue earlier chats",
    "core.documents": "Files you can ask questions about",
    "core.memory": "What LODNARB remembers about you",
    "core.models": "Download, choose or remove models",
    "core.discover": "Optional modules for this app",
  },
  back: "Back",
  homeStatus: "Status",
  homeContinue: "Continue",
  homeGoTo: "Go to",
  untitledChat: "New conversation",
  modelLoaded: "A local model is loaded",
  modelNotLoaded: "No local model is loaded",
  modelLoading: "The local model is loading",
  reply: {
    device: "This conversation is set to a model on this device",
    chatgpt_plan: "This conversation uses ChatGPT over the internet",
    unknown: "This conversation's model setting could not be read",
  },
  mcp: {
    device: "The MCP server is enabled in settings, for this device only",
    network: "The MCP server is enabled in settings and open to your local network",
  },
  createEmptyTitle: "No workspaces yet",
  createEmptyBody: "Workspaces come from optional modules. This version of LODNARB does not include any.",
  discoverEmptyTitle: "No optional modules available",
  discoverEmptyBody:
    "This version of LODNARB does not include any optional modules. When one is available, it will be listed here before it appears anywhere else.",
  discoverModels: "Chat models are separate. You can get those in Models.",
  layoutTitle: "Start screen",
  layoutHint:
    "Choose what opens first and how the bottom bar is arranged. Both layouts have the same screens and settings. Links from the widget and the assistant always open the chat.",
  layoutName: { assistant: "Assistant first", workspace: "Workspace first" },
  layoutSaveFailed: "The start screen could not be saved, so it has not changed.",
};

const IT: ShellStrings = {
  title: {
    "core.home": "Home",
    "core.assistant": "Assistente",
    "core.create": "Crea",
    "core.library": "Libreria",
    "core.manage": "Impostazioni",
    "core.conversations": "Conversazioni",
    "core.documents": "Documenti",
    "core.memory": "Memoria",
    "core.models": "Modelli",
    "core.discover": "Scopri",
  },
  workspaceTitle: { "core.create": "Spazi", "core.manage": "Gestione" },
  detail: {
    "core.library": "Conversazioni, documenti e memoria",
    "core.conversations": "Leggi o continua le chat precedenti",
    "core.documents": "File su cui puoi fare domande",
    "core.memory": "Cosa ricorda LODNARB di te",
    "core.models": "Scarica, scegli o rimuovi i modelli",
    "core.discover": "Moduli facoltativi per questa app",
  },
  back: "Indietro",
  homeStatus: "Stato",
  homeContinue: "Continua",
  homeGoTo: "Vai a",
  untitledChat: "Nuova conversazione",
  modelLoaded: "Un modello locale è caricato",
  modelNotLoaded: "Nessun modello locale è caricato",
  modelLoading: "Il modello locale si sta caricando",
  reply: {
    device: "Questa conversazione è impostata su un modello del dispositivo",
    chatgpt_plan: "Questa conversazione usa ChatGPT tramite internet",
    unknown: "Impossibile leggere il modello impostato per questa conversazione",
  },
  mcp: {
    device: "Il server MCP è abilitato nelle impostazioni, solo per questo dispositivo",
    network: "Il server MCP è abilitato nelle impostazioni e aperto alla rete locale",
  },
  createEmptyTitle: "Ancora nessuno spazio di lavoro",
  createEmptyBody:
    "Gli spazi di lavoro arrivano dai moduli facoltativi. Questa versione di LODNARB non ne include.",
  discoverEmptyTitle: "Nessun modulo facoltativo disponibile",
  discoverEmptyBody:
    "Questa versione di LODNARB non include moduli facoltativi. Quando ce ne sarà uno, comparirà qui prima che altrove.",
  discoverModels: "I modelli di chat sono separati. Li trovi in Modelli.",
  layoutTitle: "Schermata iniziale",
  layoutHint:
    "Scegli cosa si apre per primo e com'è disposta la barra in basso. Le due disposizioni hanno le stesse schermate e impostazioni. I link dal widget e dall'assistente aprono sempre la chat.",
  layoutName: { assistant: "Prima l'assistente", workspace: "Prima gli spazi" },
  layoutSaveFailed: "Impossibile salvare la schermata iniziale: non è cambiata.",
};

export function shellStrings(language: Language): ShellStrings {
  return language === "it" ? IT : EN;
}

export function destinationTitle(id: CoreDestinationId, layout: ShellLayout, language: Language): string {
  const s = shellStrings(language);
  return (layout === "workspace" ? s.workspaceTitle[id] : undefined) ?? s.title[id];
}
