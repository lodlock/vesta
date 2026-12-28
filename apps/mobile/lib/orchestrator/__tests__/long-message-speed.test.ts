// The layers before the model read every message whole. A long prompt must not stop the screen.
import { asksForScheduling, parseSchedulingCommand, withholdsRequest } from "../../scheduling/parse";
import { abandonmentMarker } from "../../scheduling/cancellation";
import { parseTimeQuestion } from "../../time/world-time";
import { shouldExtractMemory } from "../memory-gate";
import { actionGroupsIn } from "../prompt-actions";
import { needsTimeContext } from "../prompt-builder";

const VERSE = "Walking down the river road at seven, call me when the morning comes, set the night on fire\nRicordami domani sotto la pioggia, alle sette, 12:30 e poi ancora\n";
const long = VERSE.repeat(400); // about 62,000 characters

test.each(["en", "it"] as const)("a message of 60,000 characters is read quickly (%s)", (lang) => {
  const spent: Record<string, number> = {};
  const time = (name: string, work: () => unknown) => {
    // The quickest of three: other tests on the same computer slow down single runs.
    spent[name] = Math.min(...[1, 2, 3].map(() => {
      const begun = Date.now();
      work();
      return Date.now() - begun;
    }));
  };
  time("schedule", () => parseSchedulingCommand(long, { now: new Date(2026, 0, 1), lang }));
  time("asks", () => asksForScheduling(long, lang));
  time("withholds", () => withholdsRequest(long, lang));
  time("abandon", () => abandonmentMarker(long, lang));
  time("clock", () => parseTimeQuestion(long, lang));
  time("context", () => needsTimeContext(long, lang));
  time("memory", () => shouldExtractMemory(long, false));
  time("actions", () => actionGroupsIn(long, lang));
  time("no actions", () => actionGroupsIn("la la dim dum ".repeat(4_400), lang));
  expect(Object.entries(spent).filter(([, ms]) => ms > 500)).toEqual([]);
});
