// What is taken out of a report before anyone sees its text.
//
// LIMITS, and the app says so too: these are patterns. They know the usual shapes of keys,
// tokens, passwords and paths. A secret in an unusual form, a name, or something private in a
// sentence is not recognised. That is why the preview shows the exact text that goes out.

import { redactSecrets } from "../diagnostics/secret-redaction";

const GONE = "[removed]";

const CREDENTIALS: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, GONE],
  // name:password@host
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${GONE}@`],
  [/\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key)(\s*[:=]\s*)[^\r\n]+/gi, `$1$2${GONE}`],
  // Keys that carry their maker's prefix.
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, GONE],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|hf_|npm_|xox[a-z]-|ya29\.)[A-Za-z0-9._-]{10,}/g, GONE],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, GONE],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, GONE],
  // A list of recovery codes, up to the end of its lines.
  [/\b((?:recovery|backup|wiederherstellungs)[ -]?codes?)(\s*[:=]?\s*)(?:[A-Za-z0-9]{4,}(?:-[A-Za-z0-9]{3,})*[\s,;]*\d?[\s,;]*)*\d[A-Za-z0-9-]*/gi, `$1$2${GONE}`],
  // password: x, "api_key": "x", token = x, password is x
  [
    /((?:pass(?:word|wort|phrase|wd|code)|\bpwd|\bpin|secret|(?:api|access|private|session|client|auth|encryption)[ _-]?key|(?:access|refresh|id|auth|session|bearer|csrf|api)?[ _-]?token|credentials?|one[- ]time code|otp)["']?(?:\s*[:=]\s*|\s+(?:is|ist)\s+))(?:\[removed\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;}\]]+)/gi,
    `$1${GONE}`,
  ],
];

/** Always applied, to every text, whatever was chosen. */
export function removeCredentials(text: string): string {
  let out = redactSecrets(text);
  for (const [pattern, replacement] of CREDENTIALS) out = out.replace(pattern, replacement);
  return out;
}

const EXTENSIONS =
  "gguf|safetensors|onnx|litertlm|tflite|bin|zip|7z|rar|gz|pdf|txt|md|rtf|docx?|xlsx?|pptx?|odt|csv|epub|html?|json|db|jpe?g|png|webp|gif|heic|mp[34]|m4a|wav|ogg|flac|mkv|mov|apk";
const ROOTS = "data|storage|sdcard|mnt|home|Users|root|private|var|tmp|document|external";

const PATHS: [RegExp, string][] = [
  [/\b(?:file|content):\/\/[^\r\n"'<>|]*?\.(?:EXT)\b/gi, "[path]"],
  [/\b(?:file|content):\/\/[^\s"'<>)\]]+/gi, "[path]"],
  // With an ending, a path may hold spaces; without one it stops at the first.
  [/(^|[\s"'(=:[,])\/(?:ROOTS)\/[^\r\n"'<>|]*?\.(?:EXT)\b/g, "$1[path]"],
  [/(^|[\s"'(=:[,])\/(?:ROOTS)\/[^\s"'<>)\],;]*/g, "$1[path]"],
  [/\b[A-Za-z]:\\[^\r\n"'<>|]*?\.(?:EXT)\b/gi, "[path]"],
  [/\b[A-Za-z]:\\[^\s"'<>|)\]]*/g, "[path]"],
  [/[^\s"'<>|/\\()[\]{}:=,;]+\.(EXT)\b/gi, "[file].$1"],
].map(([p, r]) => {
  const pattern = p as RegExp;
  return [new RegExp(pattern.source.replace("EXT", EXTENSIONS).replace("ROOTS", ROOTS), pattern.flags), r as string];
});

/** File names and paths. Left in only with the category "files". */
export function removePaths(text: string): string {
  return PATHS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** Addresses and numbers of people. Always out of what the app itself recorded. */
export function removeContacts(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\+\d[\d ()/-]{7,}\d/g, "[phone]");
}
