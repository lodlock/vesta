// Serves the .gguf files of one folder to a phone on USB. See docs/models-over-usb.md.
//   node scripts/serve-models.mjs <folder> [port]
// Reachable from this computer only; `adb reverse` lets the phone in. Continues stopped downloads.
import { createReadStream, readdirSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const folder = path.resolve(process.argv[2] ?? ".");
const port = Number(process.argv[3] ?? 54321);
const names = () => readdirSync(folder).filter((n) => n.toLowerCase().endsWith(".gguf"));

http.createServer((req, res) => {
  // Only names from the listing: no path of the request ever reaches the disk.
  let wanted = "";
  try { wanted = decodeURIComponent(req.url.split("?")[0].slice(1)); } catch { /* no such file */ }
  const name = names().find((n) => n === wanted);
  if (!name) return void res.writeHead(404).end();
  const file = path.join(folder, name);
  const { size, mtimeMs } = statSync(file);
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) return void res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
  res.writeHead(range ? 206 : 200, {
    "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1,
    "Content-Type": "application/octet-stream",
    ETag: `"${size}-${Math.round(mtimeMs)}"`,
    ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
  });
  if (req.method === "HEAD") return void res.end();
  const stream = createReadStream(file, { start, end, highWaterMark: 1 << 20 });
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}).listen(port, "127.0.0.1", () => {
  console.log("Addresses for LODNARB:");
  for (const n of names()) console.log(`  http://localhost:${port}/${encodeURIComponent(n)}`);
});
