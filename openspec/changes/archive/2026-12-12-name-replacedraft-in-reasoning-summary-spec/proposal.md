## Why

The `resolution-reasoning-summary` spec says a result carries no `reasoning` for "the authoring of a specification", and "a specification-authoring operation", without naming which operations those are (GitHub issue #491, a follow-up to #403). Since #403 (PR #494) the code gives `replaceDraft` (the ID-MS replacement of a draft specification's body) no `reasoning` either: `SPECIFICATION_AUTHORING_OPERATIONS` in `src/tools/intent-reasoning-summary.ts` is `createSpecification`, `authorSpecDraft` and `replaceDraft`. Before #403 a `replaceDraft` result had a `reasoning` block. A reader who takes the spec's wording as the two authoring operations it names elsewhere (`createSpecification`, `authorSpecDraft`) would conclude `replaceDraft` still has one. Code and spec agree on behaviour once the wording names the operation; no behaviour changes here.

## What Changes

- The passages that say a result has no `reasoning` for the authoring of a specification now name the operations: `createSpecification`, `authorSpecDraft` and `replaceDraft`. The passages that follow from having no `reasoning` (no `verification`, none of the identity holds `VERIFICATION_CONTRADICTED`, `REQUEST_BODY_INCONSISTENT`, `SPEC_NOT_IN_CATALOGUE`, which run only for a result that carries or would carry `reasoning`) now say `replaceDraft` is included.
- One new scenario: the replacement of a specification draft has no `reasoning`.
- One scenario of the catalogue-class requirement ("An honest result is unchanged for every catalogued operation") said a result has a `reasoning` block "exactly when it had one before this requirement". That is no longer true for `replaceDraft`, so it now states the rule without the comparison to an earlier state.
- No code, test, REST path, MCP schema or catalogue entry changes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `resolution-reasoning-summary`: seven requirements reworded (the partial-deterministic-path warning requirement, the paths-succeeded requirement, the catalogue-class requirement, the per-field `verification` requirement, and the three identity-hold requirements), one scenario added.

## Impact

- Spec only: `openspec/specs/resolution-reasoning-summary/spec.md`, synced in the same PR.
- The behaviour is already pinned by `tests/unit/tools/intent-resolution-reasoning-status.test.ts` (catalogue-class table: `replaceDraft` is in the no-summary list) and `tests/unit/tools/intent-resolution-replace-draft-spec-body.test.ts` (no `reasoning`, no `verification`, none of the identity holds).
- Not changed here: the passages that say a read, a delete and the authoring of a specification are "included" in the operation-divergence rule; that rule covers every operation, so `replaceDraft` is covered without being named.
