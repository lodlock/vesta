import { readFileSync, readdirSync } from "fs";
import { join } from "path";

const ROOT = join(__dirname, "../../..");

// `push` opens a screen once per tap; `navigate` does nothing when that very screen is already in
// front (proved on the real router in shell-launch.test.tsx).
test("no screen is opened with push (#152)", () => {
  const found = ["app", "components", "lib"].flatMap((dir) =>
    (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__"))
      .filter((f) => /\brouter\.push\b|<Link\b[^>]*\bpush\b/i.test(readFileSync(join(ROOT, dir, f), "utf8"))));
  expect(found).toEqual([]);
});
