// The router spike's test tool schema.
//
// Four tools, deliberately tiny. NONE of them is wired to anything: the spike
// asks whether Needle can be hosted in a separate process and driven from
// LODNARB, not whether LODNARB should act on what it says. No timer is set, no
// alarm is created, no light changes and no app opens. Needle returns routing
// JSON and the debug screen displays it.
//
// These are NOT LODNARB's real tools (lib/tools/tool-registry.ts). Overlapping
// names would make it far too easy to later mistake a spike result for a
// statement about the production tool surface.
//
// Shape follows Needle's flat tool form — {name, description, parameters} with
// a JSON-Schema object for parameters — read out of cactus-needle's own
// build_schema(), not guessed.

export interface RouterToolSchema {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description?: string; enum?: string[] }>;
    required?: string[];
  };
}

export const SPIKE_TOOLS: RouterToolSchema[] = [
  {
    name: "set_timer",
    description: "Start a countdown timer for a duration the user gave.",
    parameters: {
      type: "object",
      properties: {
        duration_seconds: {
          type: "integer",
          description: "How long the timer should run, in seconds.",
        },
      },
      required: ["duration_seconds"],
    },
  },
  {
    name: "set_alarm",
    description: "Set an alarm for a clock time the user gave.",
    parameters: {
      type: "object",
      properties: {
        time: { type: "string", description: "Clock time in 24-hour HH:MM form." },
      },
      required: ["time"],
    },
  },
  {
    name: "control_light",
    description: "Turn a light on or off in a named room.",
    parameters: {
      type: "object",
      properties: {
        room: { type: "string", description: "The room the light is in." },
        action: { type: "string", description: "on or off.", enum: ["on", "off"] },
      },
      required: ["room", "action"],
    },
  },
  {
    name: "open_app",
    description: "Open an application by name.",
    parameters: {
      type: "object",
      properties: {
        app_name: { type: "string", description: "The application to open." },
      },
      required: ["app_name"],
    },
  },
];

/**
 * The system prompt for the spike.
 *
 * Short on purpose. needle_init tokenizes the system prompt plus every tool
 * schema into a static prefix and returns its length, so prompt text is
 * context the model pays for on every single turn. A long one would also make
 * the prefix-token number — one of the few measurements this spike can take —
 * say more about our prose than about Needle.
 *
 * It carries no date. cactus-needle's Python wrapper appends a date fact by
 * default (auto_date=True); that is NOT replicated here, because the spike is
 * measuring Needle's routing and a date in the prefix would be one more
 * variable. Whether LODNARB would want one is a question for the real
 * integration, and LODNARB already has firm views about dates in a static prefix
 * (see CLAUDE.md on prompt stability).
 */
export const SPIKE_SYSTEM_PROMPT =
  "You control a phone. Route the user's request to a tool when one fits, " +
  "and answer as chat when none does.";

/** The exact JSON handed to needle_init. Stable ordering, so runs are comparable. */
export function spikeToolsJson(): string {
  return JSON.stringify(SPIKE_TOOLS);
}
