// A model from a direct address instead of a Hugging Face repository (brief 021).
//
// The first request asks for the first part of the file only. Its answer tells whether the server can
// continue a stopped download, how big the file is and, from the GGUF header, what it is, before
// gigabytes are on their way.
//
// An address may contain a key. It is kept in the app's own database while the download is not
// finished and nowhere else: messages, logs and reports get the host at most (`hideAddress`).

import { deleteConfig, getConfig, setConfig } from "../storage/database";
import { inspectGgufHeader, readGgufMetadata, GGUF_HEADER_BYTES, type ByteSource } from "./gguf-header";
import { ggufFileTypeLabel } from "./geniex-gguf-lane";
import { t } from "../strings";

const WINDOW = 1024 * 1024;
/** What is read of a file whose server only sends it from the start. Enough for any vocabulary. */
const FROM_START_LIMIT = 24 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 20_000;

/** No compression: sizes and positions must be those of the file itself. */
export const PLAIN = { "Accept-Encoding": "identity" };

export interface FetchedBody {
  status: number;
  headers: { get(name: string): string | null };
  body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<unknown> } } | null;
}
export type FetchFn = (
  url: string, init: { headers: Record<string, string>; redirect: "manual"; signal: AbortSignal },
) => Promise<FetchedBody>;

// React Native's own fetch follows redirects unasked and hands over no part of a body.
const deviceFetch: FetchFn = (url, init) =>
  (require("expo/fetch") as typeof import("expo/fetch")).fetch(url, init) as unknown as Promise<FetchedBody>;

const isThisPhone = (host: string) => host === "localhost" || host === "127.0.0.1";

/** Throws with a text for the user when the address may not be used. */
export function checkAddress(text: string): URL {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new Error(t("models.address.invalid"));
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(t("models.address.invalid"));
  if (url.protocol === "http:" && !isThisPhone(url.hostname)) throw new Error(t("models.address.needsHttps"));
  // `adb reverse` listens on the IPv4 address, and the app's network rules name only that one.
  if (url.protocol === "http:") url.hostname = "127.0.0.1";
  return url;
}

/** Where a redirect leads. Never from HTTPS to HTTP, and never from outside to this phone. */
export function checkRedirect(from: URL, location: string): URL {
  let to: URL;
  try {
    to = checkAddress(new URL(location, from).href);
  } catch {
    throw new Error(t("models.address.redirect", { host: from.host }));
  }
  if ((from.protocol === "https:" && to.protocol !== "https:") ||
      (!isThisPhone(from.hostname) && isThisPhone(to.hostname))) {
    throw new Error(t("models.address.redirect", { host: from.host }));
  }
  return to;
}

/** Leaves only the host of every address in a text. */
export function hideAddress(text: string): string {
  return text.replace(/\bhttps?:\/\/(?:[^\s/?#@]*@)?([^\s/?#"']+)[^\s"']*/gi, "$1");
}

interface Answer {
  url: string;
  /** Null: the server does not say. */
  size: number | null;
  /** The server sends any part of the file on request. */
  ranges: boolean;
  /** Changes when the file on the server does. Null: the server gives none. */
  version: string | null;
  first: Uint8Array;
}

async function readUpTo(res: FetchedBody, limit: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let length = 0;
  while (length < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) { parts.push(value); length += value.length; }
  }
  const all = new Uint8Array(length);
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

/** One request with a time limit that ends the transfer as soon as enough has arrived. */
async function request<T>(
  fetchFn: FetchFn, url: string, range: string, handle: (res: FetchedBody) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    return await handle(await fetchFn(url, { headers: { ...PLAIN, Range: range }, redirect: "manual", signal: abort.signal }));
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

class Refused extends Error {}

/** `bytes` 0 reads as little as possible: only the answer itself matters then. */
async function ask(start: URL, fetchFn: FetchFn, bytes: number): Promise<Answer> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const result = await request(fetchFn, url.href, `bytes=0-${Math.max(bytes, 1) - 1}`, async (res): Promise<Answer | URL> => {
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        try { return checkRedirect(url, location); } catch (e) { throw new Refused((e as Error).message); }
      }
      if (res.status !== 200 && res.status !== 206) {
        throw new Refused(t("models.address.status", { host: url.host, status: res.status }));
      }
      const part = /^bytes 0-\d+\/(\d+)$/i.exec(res.headers.get("content-range") ?? "");
      const ranges = res.status === 206 && !!part;
      if (res.status === 206 && !ranges) throw new Refused(t("models.address.status", { host: url.host, status: 206 }));
      const length = Number(ranges ? part![1] : res.headers.get("content-length"));
      return {
        url: url.href,
        size: Number.isSafeInteger(length) && length > 0 ? length : null,
        ranges,
        version: res.headers.get("etag") ?? res.headers.get("last-modified"),
        first: bytes === 0 ? new Uint8Array(0) : await readUpTo(res, ranges ? bytes : FROM_START_LIMIT),
      };
    });
    if (!(result instanceof URL)) return result;
    url = result;
  }
  throw new Refused(t("models.address.redirect", { host: start.host }));
}

const said = (host: string, err: unknown): Error =>
  err instanceof Refused ? err : new Error(t("models.address.unreachable", { host }));

export interface AddressFile {
  /** As typed. It may hold a key: never shown, logged or reported. */
  address: string;
  /** Where the file really is, after redirects. The same care. */
  url: string;
  host: string;
  fileName: string;
  size: number | null;
  ranges: boolean;
  version: string | null;
  name: string | null;
  architecture: string | null;
  /** Null: the header does not say. */
  quant: string | null;
}

/** The last part of the address as a file name, or null when it is none. */
export function fileNameOf(url: URL): string | null {
  let last = url.pathname.split("/").pop() ?? "";
  try { last = decodeURIComponent(last); } catch { /* as it is */ }
  return /\.gguf$/i.test(last) ? safeFileName(last) : null;
}

export function safeFileName(name: string): string {
  const base = name.replace(/\.gguf$/i, "").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[.-]+/, "").slice(0, 100);
  return `${base || "model"}.gguf`;
}

/** Reads the start of the file and says what it is. Throws with a text for the user. */
export async function inspectAddress(address: string, fetchFn: FetchFn = deviceFetch): Promise<AddressFile> {
  const start = checkAddress(address);
  const named = fileNameOf(start);
  if (named && /-\d{5}-of-\d{5}\.gguf$/i.test(named)) throw new Error(t("models.address.parts"));
  let answer: Answer;
  try {
    answer = await ask(start, fetchFn, WINDOW);
  } catch (err) {
    throw said(start.host, err);
  }
  const size = answer.size ?? Number.POSITIVE_INFINITY;
  const header = inspectGgufHeader(answer.first.subarray(0, GGUF_HEADER_BYTES), size);
  if (!header.ok) throw new Error(t("models.address.notGguf", { reason: header.error ?? "" }));

  const source: ByteSource = {
    size,
    async read(position, length) {
      if (position + length <= answer.first.length || !answer.ranges) {
        return answer.first.subarray(position, position + length);
      }
      return request(fetchFn, answer.url, `bytes=${position}-${position + length - 1}`, async (res) => {
        if (res.status !== 206) throw new Error("no part");
        return (await readUpTo(res, length)).subarray(0, length);
      });
    },
  };
  // Not readable to its end is no reason to refuse: the fields can be filled in by hand.
  const meta = await readGgufMetadata(source, WINDOW);
  return {
    address: start.href,
    url: answer.url,
    host: start.host,
    fileName: named ?? safeFileName(meta.name ?? "model"),
    size: answer.size,
    ranges: answer.ranges,
    version: answer.version,
    name: meta.name ?? null,
    architecture: meta.architecture ?? null,
    quant: meta.ok ? ggufFileTypeLabel(meta.fileType) : null,
  };
}

/** What a stopped download needs to go on, also after a restart of the app. */
export type SavedAddress = Pick<AddressFile, "address" | "size" | "ranges" | "version"> & { sha256: string | null };

const KEY = "model_address:";

export async function saveAddress(modelId: string, file: SavedAddress): Promise<void> {
  const { address, size, ranges, version, sha256 } = file;
  await setConfig(KEY + modelId, JSON.stringify({ address, size, ranges, version, sha256 }));
}

export async function savedAddress(modelId: string): Promise<SavedAddress | null> {
  const stored = await getConfig(KEY + modelId);
  return stored ? (JSON.parse(stored) as SavedAddress) : null;
}

export async function forgetAddress(modelId: string): Promise<void> {
  try {
    await deleteConfig(KEY + modelId);
  } catch {
    // Tidying up must not stop the deletion of a model.
  }
}

/** The server can continue this file, and it is still the one that was begun. */
export const sameFile = (a: Pick<SavedAddress, "size" | "ranges" | "version">, b: typeof a): boolean =>
  a.ranges && b.ranges && a.size !== null && a.size === b.size && a.version === b.version;

/** Asks the server again, without reading the file. */
export async function locate(address: string, fetchFn: FetchFn = deviceFetch): Promise<Omit<Answer, "first">> {
  const start = checkAddress(address);
  try {
    return await ask(start, fetchFn, 0);
  } catch (err) {
    throw said(start.host, err);
  }
}

/** For the downloader, before it adds to a partial file (download-manager.ts `mayContinue`). */
export async function mayContinue(
  url: string, begun: Pick<SavedAddress, "size" | "ranges" | "version">, fetchFn: FetchFn = deviceFetch,
): Promise<"yes" | "no" | "unreachable"> {
  try {
    const now = await ask(new URL(url), fetchFn, 0);
    return now.url === url && sameFile(begun, now) ? "yes" : "no";
  } catch {
    return "unreachable";
  }
}
