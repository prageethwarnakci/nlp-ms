## Why

The main spec `openspec/specs/ai-only-resolution-defaults-backfill/spec.md`
has a requirement titled "Backfill adds no warning beyond
DETERMINISTIC_PATH_FAILED" (`:103-106`). Its first sentence says the backfill
"SHALL NOT add a new `warnings[]` entry beyond the existing
`DETERMINISTIC_PATH_FAILED` warning already emitted for this branch". Read
broadly, the title and the word "beyond" say the "only AI succeeded" branch
carries no warning other than `DETERMINISTIC_PATH_FAILED`.

That broad reading is already false on `main`. The exported
`mergeAIandRegexResults` (`src/tools/intent-resolution.ts:1943-1956`) runs
`applyLocationGroundingWarning` (`:1918-1941`) after the "only AI succeeded"
branch, which adds the dispatch-gating warning `LOCATION_NOT_GROUNDED` to an
ordinary AI-only write (a write with a non-empty location and no model-supplied
grounding status). The main spec
`openspec/specs/ai-fuzzy-match-confidence-gate/spec.md` says so itself
(`:95-103` and the scenario at `:112-117`: the result "carries
`DETERMINISTIC_PATH_FAILED` and `LOCATION_NOT_GROUNDED`"), and warnings the AI
returns itself, such as `INPUT_TYPO_CORRECTED`, are kept alongside them. The
scenario under the requirement (`:108-112`) is already scoped correctly ("no
additional warning reason related to the backfill itself"); only the
requirement sentence is over-broad. Two main specs therefore disagree about
what an AI-only result carries.

The intent was always narrower: the backfill itself contributes no warning.
This change makes the requirement text say that.

## What Changes

- Reword the first sentence of the requirement so it says what the backfill
  contributes (nothing), and so it states that warnings an AI-only result
  carries for independent reasons are unaffected by whether a backfill
  occurred: `DETERMINISTIC_PATH_FAILED`, any dispatch-gating warning decided
  independently of the backfill (for example `LOCATION_NOT_GROUNDED`), and any
  warning the AI itself returned.
- Keep the requirement header exactly as it is, so the delta is a plain
  MODIFIED (no RENAMED).
- Keep the existing scenario verbatim and add one scenario showing that an
  independent gating warning present after a backfill is not attributed to the
  backfill.
- **No behaviour change.** No code, tests, API, schema or response shape
  changes; the change only brings the spec text in line with what the code
  already does and what the other main spec already states.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `ai-only-resolution-defaults-backfill`: the requirement "Backfill adds no
  warning beyond DETERMINISTIC_PATH_FAILED" is narrowed from "the AI-only
  branch carries no other warning" to "the backfill itself adds no warning",
  with a new scenario for an independent gating warning.

## Impact

- **Code**: none. `src/` and `tests/` are untouched.
- **Behaviour / API**: none. Responses of REST `POST /api/v1/nlp/resolutions`
  and the MCP `resolveIntent` tool are unchanged.
- **Specs**: one delta, `openspec/specs/ai-only-resolution-defaults-backfill/spec.md`
  once archived. The existing unit test
  `tests/unit/tools/intent-resolution-merge.test.ts:859-872` stays valid as
  written (see design.md for why it does not pin the broad reading).
- **Docs**: none needed; `docs/` does not quote the requirement.
- **Changelog**: `changelog.d/clarify-backfill-warning-requirement.misc.md`.
- **Related open change**: `harden-ai-only-dispatch-gate` (PR #161) may add
  another dispatch-gating warning; the new wording deliberately does not name
  or enumerate gating warnings, so it stays correct whether or not that change
  merges.
