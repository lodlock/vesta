# LODNARB Module Catalog (`catalog.json`, schemaVersion 1)

LODNARB is offline first. A built-in empty catalog ships inside the app, and nothing is fetched at startup or in the background. Users explicitly tap **Check for modules** to fetch index files from sources they have switched on, **Load details** to fetch a module's `lodnarb.explore.json`, and **Download** (with a confirmation showing size and host) to download a `.lodmod` package.

## Roles of each file

- **`catalog.json`** (short index): Points to modules and their releases. Keep it small; do not copy the full explore file into it.
- **`lodnarb.explore.json`**: The full listing page for one module (description, tags, publisher, license, compatibility, permissions, dependencies, models, known issues, source, signing). Lives with the module and is fetched only on demand.
- **`lodnarb.json`** and **`postcog.ui.json`**: The contract and UI layout. They travel inside the `.lodmod` archive and are never fetched separately.
- **`manifest.json`**: Inside the `.lodmod` archive. Always the authority for what gets installed.

## Format (`schemaVersion: 1`)

Top-level fields:

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion` | `1` | Unknown versions are refused with an update message. |
| `id` | string | Unique identifier for this catalog source. |
| `name` | string | Display name shown next to community modules. |
| `revision` | integer >= 0 | Monotonically increasing number. A lower or equal revision never replaces a newer cached copy from the same source. |
| `updated` | string | ISO-8601 UTC timestamp. |
| `homepage` | string | HTTPS URL for information about this catalog. |
| `modules` | array | List of module entries. |

Unknown fields anywhere in the index or explore files are ignored so newer catalogs remain readable by older builds.

### Module entry

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Stable module ID matching `manifest.json` (`^[a-z0-9][a-z0-9._-]{2,63}$`). |
| `name` | string | Human-readable title. |
| `shortDescription` | string | One-line summary. |
| `category` | string | e.g. `image`, `audio`, `text`, `custom`. |
| `tags` | string[] | Optional tags. |
| `publisherName` | string | Informational only. Never grants an Official badge. |
| `license` | string | SPDX identifier (e.g. `MIT`, `Apache-2.0`). |
| `exploreUrl` | string | HTTPS URL to `lodnarb.explore.json` (max 1 MB). |
| `exploreSha256` | string | Lowercase 64-char hex SHA-256 of the explore file. |
| `releases` | array | Available releases. |

### Release entry

| Field | Type | Notes |
| --- | --- | --- |
| `version` | string | Semantic version matching `manifest.json`. |
| `channel` | string | `stable`, `beta`, or `experimental`. |
| `runtime` | string | `native-engine` is supported today. Anything else is shown as unsupported. |
| `packageUrl` | string | HTTPS URL to the `.lodmod` package. |
| `sizeBytes` | integer | Exact byte size of the `.lodmod` package. |
| `sha256` | string | Lowercase 64-char hex SHA-256 of the `.lodmod` package. |
| `minHostVersion` | string | Minimum LODNARB app version. |
| `abiMajor` | integer | Must match LODNARB's module ABI major version (`2`). |
| `chip` | string? | Optional target SoC name. Unknown chips warn rather than block. |
| `minHexagonArch` | integer? | Optional Hexagon DSP architecture number. |
| `minRamBytes` | integer? | Optional recommended RAM. Low memory warns rather than blocks. |
| `dependencies` | array | Canonical dependency objects (see below). |
| `models` | array | Required model specs (`id`, `fileName`, `sizeBytes`, `sha256`, `sourceUrl`, `licenseSpdx`, `label?`). |
| `permissions` | string[] | Informational permissions summary. |
| `notes` | string | Short release notes. |
| `signature` | object? | Optional detached Ed25519 signature (`url`, `keyId`, `algorithm: "Ed25519"`, optional `signatureHex`). Without a pinned key in the app, releases show as **Not signed**. |

### Canonical dependency form

Write new entries using this single object form:

```json
{
  "moduleId": "example.dep",
  "versionRange": "^1.0.0",
  "required": true,
  "capabilities": ["audio.decode"],
  "reason": "Decodes input audio files."
}
```

Older `lodnarb.explore.json` files that use `{ id, capabilities }` or `{ moduleId, requiredCapabilities, optionalCapabilities }` are still accepted when reading.

## Example `catalog.json`

```json
{
  "schemaVersion": 1,
  "id": "community-example",
  "name": "Example Community Modules",
  "revision": 3,
  "updated": "2027-01-01T00:00:00Z",
  "homepage": "https://example.org/lodnarb-modules",
  "modules": [
    {
      "id": "example.image.sample",
      "name": "Sample Image Engine",
      "shortDescription": "Generates sample images locally.",
      "category": "image",
      "tags": ["image"],
      "publisherName": "Example Maintainers",
      "license": "MIT",
      "exploreUrl": "https://example.org/lodnarb-modules/sample/lodnarb.explore.json",
      "exploreSha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "releases": [
        {
          "version": "1.0.0",
          "channel": "stable",
          "runtime": "native-engine",
          "packageUrl": "https://example.org/lodnarb-modules/sample/sample-1.0.0.lodmod",
          "sizeBytes": 1048576,
          "sha256": "1111111111111111111111111111111111111111111111111111111111111111",
          "minHostVersion": "0.4.0",
          "abiMajor": 2,
          "dependencies": [],
          "models": [],
          "permissions": [],
          "notes": "Initial release."
        }
      ]
    }
  ]
}
```

## Hosting your own source

1. Host a static HTTPS server (for example, GitHub Pages or raw repository files). Plain HTTP and redirects to HTTP are refused.
2. Publish `catalog.json` (max 2 MB) along with each module's `lodnarb.explore.json` (max 1 MB) and `.lodmod` archive.
3. Compute lowercase SHA-256 checksums for every explore file, package, and model.
4. Increment `revision` every time you publish an update to `catalog.json`.
5. Users add your HTTPS `catalog.json` URL under **Modules → Sources**. Your entries are labeled with your source name and **Community**; **Official** is reserved strictly for LODNARB's own source.

## Trust, privacy, and network rules

- Every HTTP request uses HTTPS only (including after every redirect), sends the fixed `User-Agent: LODNARB` header, and sends no cookies or device identifiers.
- Maximum sizes: 2 MB for `catalog.json`, 1 MB for `lodnarb.explore.json`, and the exact declared `sizeBytes` for `.lodmod` packages and models.
- No icons, avatars, or remote images are fetched.
- Updates are only offered from the same source that originally installed the module. A package with the same ID from another source or a local file is flagged for explicit confirmation.
- After downloading a `.lodmod` package, LODNARB verifies exact size, SHA-256, `manifest.json` ID, and version before running the normal native-code installation warning and health check.
- Models and dependencies are listed with their state and individual buttons; nothing extra is fetched silently.
