// Checks that the committed PTE vendor packages match pte-packages.json (commit, SHA-256, contentSha256).

import crypto from "crypto";
import fs from "fs";
import path from "path";
import zlib from "zlib";

const VENDOR_DIR = path.resolve(__dirname, "../../../vendor/pte");
const MANIFEST_PATH = path.join(VENDOR_DIR, "pte-packages.json");

const EXPECTED_PACKAGES = [
  "@postcog/schemas",
  "@postcog/core",
  "@postcog/persistence",
  "@postcog/components-react-native",
  "@postcog/renderer-react-native",
];

function sha256(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function contentSha256(tgz: Buffer): string {
  const tar = zlib.gunzipSync(tgz);
  const entries: Array<{ name: string; digest: string }> = [];
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const text = (from: number, length: number) => tar.toString("utf8", at + from, at + from + length).split("\0")[0];
    const size = parseInt(text(124, 12).trim() || "0", 8);
    expect(text(156, 1) || "0").toBe("0");
    const prefix = text(345, 155);
    const name = `${prefix ? `${prefix}/` : ""}${text(0, 100)}`;
    const data = tar.subarray(at + 512, at + 512 + size);
    entries.push({ name, digest: sha256(data) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  return sha256(entries.map((e) => `${e.name} ${e.digest}`).join("\n"));
}

interface PteManifest {
  format: string;
  formatVersion: number;
  commit: string;
  packages: Array<{
    name: string;
    version: string;
    file: string;
    sha256: string;
    contentSha256: string;
  }>;
}

describe("vendored PTE packages", () => {
  it("names a fixed commit and verifies every tarball's SHA-256 and content hash", () => {
    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")) as PteManifest;

    expect(manifest.format).toBe("pte.host-packages");
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.commit).toBe("d4c894016d9ae0884596a1d09fb82c1b642601abf63073f21689fdb3b42e72e8");
    expect(manifest.packages.map((p) => p.name)).toEqual(EXPECTED_PACKAGES);

    for (const pkg of manifest.packages) {
      expect(path.basename(pkg.file)).toBe(pkg.file);
      const target = path.join(VENDOR_DIR, pkg.file);
      expect(fs.existsSync(target)).toBe(true);
      const bytes = fs.readFileSync(target);
      expect(sha256(bytes)).toBe(pkg.sha256);
      expect(contentSha256(bytes)).toBe(pkg.contentSha256);
    }
  });

  it("wires package.json dependencies and overrides to the local vendor/pte files", () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")) as PteManifest;
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8"),
    ) as { dependencies: Record<string, string>; overrides: Record<string, string> };

    for (const name of ["@postcog/schemas", "@postcog/core", "@postcog/components-react-native", "@postcog/renderer-react-native"]) {
      const entry = manifest.packages.find((p) => p.name === name)!;
      expect(pkgJson.dependencies[name]).toBe(`file:vendor/pte/${entry.file}`);
    }
    expect(pkgJson.overrides["@postcog/schemas"]).toBe("$@postcog/schemas");
    expect(pkgJson.overrides["@postcog/core"]).toBe("$@postcog/core");
    expect(pkgJson.overrides["@postcog/components-react-native"]).toBe("$@postcog/components-react-native");
  });
});
