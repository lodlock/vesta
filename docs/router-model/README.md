# Router model — where the pieces live

The router model has its own repository:

**https://github.com/lodlock/vesta-router** — checked out locally alongside this
one.

This directory is **not** a copy of it. It holds the two things LODNARB itself is
authoritative for and tests against: the contract, and the worked examples of
the two documents that cross the boundary between the repositories.

| Here | |
|---|---|
| [`../router-model-contract.md`](../router-model-contract.md) | the contract |
| [`../router-evaluation.md`](../router-evaluation.md) | how the two backends are compared, on device |
| `examples/vesta-router-1.0.0.manifest.json` | a worked **manifest v1** — legacy, Needle, readable but not issuable |
| `examples/vesta-router-2.0.0-exp.1.manifest.json` | a worked **manifest v2** — the current envelope, FunctionGemma, with the admission-policy floor and the inference contract. Every digest in it is a placeholder, so it deliberately does **not** activate if copied verbatim |
| `examples/update-index.json` | a worked update index |
| `examples/eval-corpus.manifest.json` | a worked **corpus freeze record** — the file that makes a corpus shared |
| `examples/eval-run.example.json` | a worked **evaluation run**, as `lib/router-eval` emits it |
| `tool-surface/` | the **canonical router tool surface**, generated from this app's tool registry. Not an example — these are the bytes both repositories consume |

`apps/mobile/lib/router-model/` validates the first two and
`apps/mobile/lib/router-eval/` the last two;
`lib/router-model/__tests__/example-manifest.test.ts` and
`lib/router-eval/__tests__/examples.test.ts` read the files above off disk so the
documentation and the validators cannot drift apart.

---

## What moved, and why it is not here

Training data, evaluation data, the tool schemas, the training configuration and
the release pipeline are in `vesta-router`. They were briefly seeded here while
that repository did not exist; they are not here now, and a test asserts it —
`docs/` holds no `.jsonl` at all.

Four reasons, in order of how much they would hurt to get wrong:

1. **Weights do not belong in an app repo's history.** Every experimental
   `.cact` is tens of megabytes and permanent. LODNARB already keeps `.gguf` files
   and the Needle vendor drop out of git for exactly this reason.
2. **The two move at different rates and for different reasons.** A retrained
   router is not a new LODNARB, and a LODNARB release does not re-qualify a model.
3. **Training needs a different toolchain.** Python, CUDA, a fine-tuning stack
   and a quantizer have no business in an Expo app's dependency tree.
4. **Releases are the promotion mechanism.** This repository's releases already
   mean something else.

The seam between the two repositories is exactly **two documents** — a manifest
and an update index — and LODNARB validates both rather than trusting either.
`vesta-router/CONTRACT.md` records the boundary from the other side.

---

## Tool schema versions

| Version | |
|---|---|
| **v1** | the Needle spike's four toy tools. **Frozen**, historical, never trained on. `vesta-router/tools/tool-schema-v1.json` |
| **v2** | derived from `apps/mobile/lib/tools/tool-registry.ts`. The training target. `tool-surface/tool-surface-v2.{en,it}.json`, **generated here** |

The difference is not cosmetic, and one example makes the case for deriving the
schema from this app rather than inventing one. The spike's headline failure was
`"Set a timer for 20 minutes."` answered with `duration_seconds: 20` — a 60x
error. Production `set_timer` takes **`minutes`**, so against v2 that answer is
*correct*, and a whole benchmark result changed meaning when the argument name
did.

### v2 is generated, and that is the one thing in this directory that is not an example

`vesta-router` used to keep its own `tools/tool-schema-v2.json`, hand-written and
hand-synchronized against the registry. That cannot hold, because **tool descriptions
are model input** — `tool_definitions()` puts them straight into the definitions an
engine tokenizes into its static prefix — so two spellings of one surface are two
different routers and their baselines are not comparable. They had already drifted:
different wording on every tool, `general_chat` present here and absent there,
`format` carried here and dropped there, and `get_time.kind` reduced to
`Defaults to "time".`, losing the four values `lib/router/grounding.ts` enforces.

So the surface is **generated** by `toolSchemaV2Json(lang)` — the same function the
device hands to `initRouter` — and committed as bytes under `tool-surface/`, with a
manifest carrying the digest a run reports as `toolSurfaceSha256`.
`lib/router-lifecycle/__tests__/tool-surface-freeze.test.ts` regenerates and compares,
so a registry edit fails there with the new digest printed rather than quietly
changing what a router is shown. A consumer reads the file **byte for byte**; one that
re-serializes it has changed the model's input and must not report the same digest.

Re-freeze after an intended registry change:

```
UPDATE_TOOL_SURFACE=1 npx jest tool-surface-freeze
```

`compatibility.toolSchemaVersion` in a manifest names the surface a model was
trained on, and `RouterHost.toolSchemaVersions` in
`lib/router-model/compat.ts` names what this build can dispatch. A model
targeting a surface this app does not know is refused before anything is
downloaded.

---

## The eval corpus is shared, and the freeze is what makes it shared

Both routing backends are measured against the SAME corpus by the same scorer —
`apps/mobile/lib/router-eval/`, running on device through the production routing
path, because FunctionGemma's runtime exists nowhere else. See
[`../router-evaluation.md`](../router-evaluation.md).

The corpus files stay in `vesta-router` for the four reasons above. What has to
be added there is one small file: `data/eval/corpus.manifest.json`, carrying a
SHA-256 and a case count per corpus file. That is the freeze — the app verifies
every digest before running anything and refuses to call two runs comparable
unless they used the same bytes. A revision string does not establish that; a
dirty checkout has a revision too.

`examples/eval-corpus.manifest.json` is the worked example, and it does not exist
in `vesta-router` yet.

---

## The spike's device findings

They are regression cases in `vesta-router/data/eval/`, and the v1 corpus they
were first recorded against is kept in `vesta-router/data/historical/` so a
spike result can still be read in the terms it was produced in.

None of them was patched, here or there. A fix-up wrapped around the model would
turn a measurable defect into a hidden one.

The one that is structural rather than a test case: **a fabricated `07:00`
arrived at confidence 1.00**. Nothing in `lib/router-model/` accepts a
confidence value — there is nowhere to pass one — and
`lib/router-model/__tests__/not-wired.test.ts` asserts the word does not appear
in the module's code.
