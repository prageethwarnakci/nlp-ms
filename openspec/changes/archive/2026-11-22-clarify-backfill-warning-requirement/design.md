## Context

See proposal.md - Why/What Changes. Current state, all verified against the
tree at `f82caea1`:

- The requirement is `openspec/specs/ai-only-resolution-defaults-backfill/spec.md:103-112`.
  Its scenario (`:108-112`) already says "no additional warning reason related
  to the backfill itself"; only the requirement sentence (`:104-106`) and, read
  on its own, its title are broad.
- The backfill, `backfillTargetsConstraintsFromDefaults`
  (`src/tools/intent-resolution.ts:1451-1472`), writes only `targets` and the
  `serviceClass`/`priority`/`redundancyRequired` constraint fields
  (`CONSTRAINTS_COMPARED_FIELDS`, `:878`). It never calls `pushWarning`, and
  never touches `constraints.locationId` or the operation class.
- The "only AI succeeded" branch pushes `DETERMINISTIC_PATH_FAILED`
  (`:1744-1749`) and then runs the location-semantics correction and the
  backfill (`:1750-1751`).
- The exported `mergeAIandRegexResults` (`:1943-1956`) then runs
  `applyLocationGroundingWarning` (`:1918-1941`). It adds
  `LOCATION_NOT_GROUNDED` to a resolved result unless the
  `constraints.locationId` is empty (`:1920`), the operation class is read or
  destructive (`:1931-1932`), or `entityConfidence.locationStatus` is
  `'grounded'` (`:1933-1934`). The deterministic path is the only code that
  originates `'grounded'` (`:3274`; see the comment at `:1921-1932`), but
  nothing stops the model from returning it: the AI response is parsed without
  any object-shape validation (`parseAIResponse`, `:368-390`, extracts the JSON
  payload from the model's text, then `JSON.parse`s it) and neither
  `sanitizeResolutionErrors` (`:451-470`) nor `validateAIResolvedResult`
  (`:472-580`) touches `entityConfidence`. That is a pre-existing,
  owner-accepted exception, recorded
  in the carve-out paragraph of the `ai-fuzzy-match-confidence-gate`
  requirement (`openspec/specs/ai-fuzzy-match-confidence-gate/spec.md:105-110`)
  and in the header of
  `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts:25-33`. So
  an ordinary AI-only write (a write with a non-empty location and no
  model-supplied status) receives `LOCATION_NOT_GROUNDED`, while a result with
  an empty location, a model-supplied `'grounded'` status or a read/destructive
  class does not. The new scenario in the delta spec is scoped to the ordinary
  case for that reason, and the carve-out itself is outside this change (the
  open change `harden-ai-only-dispatch-gate`, PR #161, deals with those
  results).
  `LOCATION_NOT_GROUNDED` is in `DISPATCH_GATING_WARNING_REASONS`
  (`:892-904`), which makes the result not dispatch-ready.
- Warnings the AI itself returns (for example `INPUT_TYPO_CORRECTED`, asked for
  by `prompts/intent-resolution.md:245`) are sanitised and kept
  (`src/tools/intent-resolution.ts:501-514`), so they ride along on the AI-only
  result.
- The other main spec already states the broad-reading's counterexample:
  `openspec/specs/ai-fuzzy-match-confidence-gate/spec.md:95-103` (a write
  resolved by the AI path alone, with a non-empty location that the AI path
  cannot have verified, "SHALL carry the existing `LOCATION_NOT_GROUNDED`
  warning"; its carve-out for an empty location or a model-supplied grounding
  status is `:105-110`) and its scenario at `:112-117` ("carries
  `DETERMINISTIC_PATH_FAILED` and `LOCATION_NOT_GROUNDED`"), plus `:74-80` for
  `INPUT_TYPO_CORRECTED`.
- It is also real, captured behaviour:
  `docs/nlp-natural-language-guide.md:92-114` shows a live dev-cluster AI-only
  response carrying `INPUT_TYPO_CORRECTED`, `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED` together (that response also has defaulted
  `serviceClass`/`priority`/`redundancyRequired`, so a backfill occurred).
- Tests: an ordinary AI-only write carrying both warnings is pinned by
  `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts:231-244`,
  and a read/destructive AI-only result carrying only
  `DETERMINISTIC_PATH_FAILED` by `:303-312`. The existing test
  `tests/unit/tools/intent-resolution-merge.test.ts:859-872` asserts exactly one
  warning after a backfill; it passes because that file's `resolved()` helper
  defaults `entityConfidence.locationStatus` to `'grounded'` (`:15-27`), so the
  grounding warning does not fire in that fixture. It isolates the backfill, so
  it supports the narrow reading and does not pin the broad one. That is the
  test as it stands on `main`; the open change `harden-ai-only-dispatch-gate`
  (PR #161) rewrites it to an ordinary AI-only fixture (no `'grounded'` stub)
  that asserts the two warnings `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED`, and either form supports the narrow reading, so this
  change does not depend on which one merges first.

## Goals / Non-Goals

**Goals:**
- The requirement says what it was always meant to say: the backfill itself
  contributes no warning.
- The two main specs no longer disagree about what an AI-only result carries.

**Non-Goals:**
- No code, test, API or response-shape change; no change to when any warning
  fires or to dispatch gating.
- No specification of warning order in `warnings[]` (the code happens to push
  `DETERMINISTIC_PATH_FAILED` before `LOCATION_NOT_GROUNDED`, but that is not a
  contract stated anywhere in the main specs and this change does not add one).
- No new requirement about which warnings an AI-only result carries; that stays
  with `ai-fuzzy-match-confidence-gate`. This requirement only states that the
  backfill is not their source.
- No change to, or guarantee about, the owner-accepted carve-outs (an empty
  location or a model-supplied grounding status skips `LOCATION_NOT_GROUNDED`);
  they stay with `ai-fuzzy-match-confidence-gate` and the open change
  `harden-ai-only-dispatch-gate`.

## Decisions

**Narrow the sentence with a plain MODIFIED; keep the header.** The delta
rewrites the requirement text and keeps the header character for character, so
no RENAMED operation is needed. It keeps the existing scenario verbatim and
adds one scenario (an ordinary AI-only write, meaning a write with a non-empty
location and no model-supplied grounding status, carries
`DETERMINISTIC_PATH_FAILED` and `LOCATION_NOT_GROUNDED` after a backfill,
neither contributed by the backfill, and an AI-returned `INPUT_TYPO_CORRECTED`
is likewise not the backfill's doing).
- Alternative considered: rename the requirement to something like "Backfill
  itself adds no warning". Rejected for now: it adds a RENAMED operation and
  breaks the name that the archived rename change
  (`openspec/changes/archive/2026-11-21-rename-regex-path-failed-warning/`)
  just settled, for a title whose remaining ambiguity the rewritten body and
  new scenario already resolve. Recorded as an open question below instead.
- Alternative considered: leave the requirement as is, since the scenario is
  already scoped correctly. Rejected: the requirement sentence is the
  normative part, and a reader (or a test author) who takes it at face value
  would conclude the AI-only branch must not carry `LOCATION_NOT_GROUNDED`, and
  could "fix" the code by removing the grounding warning from AI-only results.
  For an ordinary AI-only write (see Context for the carved-out exceptions),
  that warning is what keeps a typo'd result from being dispatch-ready.

**Do not enumerate the independent warnings; give one example.** The text says
"any dispatch-gating warning decided independently of the backfill (for example
`LOCATION_NOT_GROUNDED`)". Other independent gating warnings may exist or be
added later: `DISPATCH_GATING_WARNING_REASONS` is an open set, and the open
change `harden-ai-only-dispatch-gate` (PR #161) proposes a further
dispatch-gating warning for the AI-only branch. A main spec must describe
shipped behaviour, so that reason is not named here; the wording deliberately
does not list them, so it stays true whether or not that change merges and for
any later addition. It also names no function or file, per the OpenSpec rule
that a spec is a behaviour contract.

**Scenario scoped to the ordinary case.** The new scenario says "write
operation (neither read nor destructive)", "non-empty location" and "no
model-supplied grounding status (`entityConfidence.locationStatus` absent or
not `'grounded'`)" because `applyLocationGroundingWarning` skips read/destructive
operations, empty locations and a `'grounded'` status; without that scoping the
scenario would be false for them
(`tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts:303-312` for
read/destructive; the other two are the carve-outs described in Context). It
does not state an order for the two warnings (see Non-Goals).

**Changelog fragment type is `misc`.** A spec requirement was clarified, there
is no user-visible behaviour change, so neither `bugfix` nor `doc` fits better.

## Risks / Trade-offs

- [The header and the existing scenario title still read as "no warning beyond
  / only DETERMINISTIC_PATH_FAILED", which on a skim still suggests the broad
  reading] -> The rewritten sentence and the new scenario state the narrow
  meaning explicitly right under the header; see Open Questions.
- [The "for example `LOCATION_NOT_GROUNDED`" wording goes stale if that
  warning is ever renamed] -> It is an example in a non-exhaustive clause, and
  any rename of a gating reason is itself a spec change that would touch
  `ai-fuzzy-match-confidence-gate` and this requirement together.
- [Overlap with the open `harden-ai-only-dispatch-gate` change] -> None found:
  its artifacts do not mention this capability or the backfill, so the two
  deltas touch different main specs and can archive in either order.
- No functional risk: nothing under `src/` or `tests/` changes.

## Migration Plan

None. Archiving the change syncs the delta into
`openspec/specs/ai-only-resolution-defaults-backfill/spec.md`. Rollback is
reverting that edit.

How to verify: `openspec validate clarify-backfill-warning-requirement
--strict` is clean; after archive, the main spec's requirement block matches
the delta and `git grep -n "beyond the existing" openspec/specs` no longer
finds the old sentence; the unit tests cited above are untouched.

## Open Questions

- Should the requirement header ("Backfill adds no warning beyond
  DETERMINISTIC_PATH_FAILED") and the scenario title ("Only
  DETERMINISTIC_PATH_FAILED is present after backfill") be renamed to say "the
  backfill itself"? Left unchanged here to keep this a plain MODIFIED; it can
  be done later by a RENAMED delta without changing any behaviour.
