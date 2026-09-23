# Router model — where the pieces live

The router model has its own repository:

**https://github.com/lodlock/vesta-router** — checked out locally alongside this
one.

This directory is **not** a copy of it. It holds the two things Vesta itself is
authoritative for and tests against: the contract, and the worked examples of
the two documents that cross the boundary between the repositories.

| Here | |
|---|---|
| [`../router-model-contract.md`](../router-model-contract.md) | the contract |
| `examples/vesta-router-1.0.0.manifest.json` | a worked manifest |
| `examples/update-index.json` | a worked update index |

`apps/mobile/lib/router-model/` validates both, and
`lib/router-model/__tests__/example-manifest.test.ts` reads the files above off
disk so the documentation and the validator cannot drift apart.

---

## What moved, and why it is not here

Training data, evaluation data, the tool schemas, the training configuration and
the release pipeline are in `vesta-router`. They were briefly seeded here while
that repository did not exist; they are not here now, and a test asserts it —
`docs/` holds no `.jsonl` at all.

Four reasons, in order of how much they would hurt to get wrong:

1. **Weights do not belong in an app repo's history.** Every experimental
   `.cact` is tens of megabytes and permanent. Vesta already keeps `.gguf` files
   and the Needle vendor drop out of git for exactly this reason.
2. **The two move at different rates and for different reasons.** A retrained
   router is not a new Vesta, and a Vesta release does not re-qualify a model.
3. **Training needs a different toolchain.** Python, CUDA, a fine-tuning stack
   and a quantizer have no business in an Expo app's dependency tree.
4. **Releases are the promotion mechanism.** This repository's releases already
   mean something else.

The seam between the two repositories is exactly **two documents** — a manifest
and an update index — and Vesta validates both rather than trusting either.
`vesta-router/CONTRACT.md` records the boundary from the other side.

---

## Tool schema versions

| Version | |
|---|---|
| **v1** | the Needle spike's four toy tools. **Frozen**, historical, never trained on. `vesta-router/tools/tool-schema-v1.json` |
| **v2** | derived from `apps/mobile/lib/tools/tool-registry.ts`. The training target. `vesta-router/tools/tool-schema-v2.json` |

The difference is not cosmetic, and one example makes the case for deriving the
schema from this app rather than inventing one. The spike's headline failure was
`"Set a timer for 20 minutes."` answered with `duration_seconds: 20` — a 60x
error. Production `set_timer` takes **`minutes`**, so against v2 that answer is
*correct*, and a whole benchmark result changed meaning when the argument name
did.

`compatibility.toolSchemaVersion` in a manifest names the surface a model was
trained on, and `RouterHost.toolSchemaVersions` in
`lib/router-model/compat.ts` names what this build can dispatch. A model
targeting a surface this app does not know is refused before anything is
downloaded.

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
