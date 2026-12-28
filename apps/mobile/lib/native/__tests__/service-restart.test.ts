import { readFileSync } from "fs";
import { join } from "path";

const kt = readFileSync(join(__dirname, "../../../native/android/src/main/java/com/postcog/lodnarb/LodnarbService.kt"), "utf8");

test("a restart that Android refuses ends the service, not the app (#153)", () => {
  const start = kt.slice(kt.indexOf("override fun onStartCommand"), kt.indexOf("private fun startForegroundCompat"));
  expect(start).toMatch(/try \{[^}]*startForegroundCompat\([^}]*\} catch \(e: IllegalStateException\) \{[^}]*stopSelf\(\)\s+return START_NOT_STICKY/);
  expect(kt.match(/startForegroundCompat\(/g)).toHaveLength(2);
});
