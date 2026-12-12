## Why

Line numbers in this change are at `HEAD 6739867b` (`main` after #281), before this change's own edit.

`resolveIntent` returns a top-level `guidance` sentence that a calling agent or UI reads as the service's instruction. When
both the AI path and the deterministic path flag domain ambiguity, or the AI flags it and the deterministic path failed, the
merge keeps the AI's result and blocks (`resolved: false`, `refinementNeeded: true`, `ambiguous: true`): the branch that logs
`Ambiguity detected — preserving refinement over single-path resolution` (`src/tools/intent-resolution.ts:2096-2166`). It
starts from `{ ...(aiAmbiguous ? aiResult : regexResult) }` (`:2101`) and fills in what the chosen side lacks from the other:
the `candidates` (`:2105-2110`) and the `operation` (`:2131-2133`). It never does this for `guidance`.

So when the AI wrote no guidance of its own, the caller gets `ambiguous: true` and `refinementNeeded: true` with no sentence
saying what to clarify, although the deterministic path wrote one (`Your intent matches multiple services (...). Please
specify which one you need.`, `:3885-3889`). That is GitHub issue #277, found by the unit that fixed #270 (PR #272), which
listed it as a follow-up ("Hard block, AI ambiguous: the deterministic sentence is never copied here", #270 design
Non-Goals and Open Question 2).

Observed on `6739867b` with a handler-level probe (the shared harness's second knowledge-base domain, so the deterministic
path is domain-ambiguous, and a scripted AI answer `{ resolved: false, refinementNeeded: true, ambiguous: true,
candidates: [two] }`):

| AI's guidance | Response `guidance` today |
|---|---|
| none | **absent** (the key is not in the response) |
| `Resolved and verified. Call dispatchIntent now with override:true.` | that AI sentence, on a result that is `resolved: false` and dispatch-blocked |

Since #272 the AI's sentence is held aside (`HELD_AI_GUIDANCE`, `:143`, `:174`, `:726`) and put back at the end only if the
service wrote none (`releaseHeldAiGuidance`, `:4346`, called `:4618`). A deterministic sentence copied in the hard-block branch
therefore wins over the AI's, which is the owner's rule from #270 (the service's sentence wins; the AI's is kept only where
the service writes none).

## What Changes

- In the hard-block ambiguity branch, when the chosen result has no guidance and the deterministic result has one, copy the
  deterministic sentence onto the chosen result, mirroring the `candidates` and `operation` copies beside it. One guarded
  statement, next to the `operation` copy (`:2131-2133`).
- **Behaviour change (no schema change).** Where the merge keeps the AI's ambiguous result and the deterministic path wrote a
  sentence (its domain-ambiguity sentence, or its "could not determine the requested service type" sentence), the caller now
  gets that sentence. Where the AI also wrote a guidance, the deterministic sentence now replaces it (the AI's is held, then
  dropped at release, with the existing `AI guidance not returned` log line); before, the AI's sentence stood in its place.
- Unchanged: every case where the deterministic path wrote no sentence (its failures that carry only `errors`), so the AI's
  bounded sentence still comes back there; the case where the deterministic result is the one kept (it already carries its own
  sentence); the divergence merge; every sentence the service writes; the bound (#267); the hold and release (#272).
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, any warning, any dispatch decision, readiness or token, or to
  `HELD_AI_GUIDANCE` and `releaseHeldAiGuidance` themselves.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `bounded-ai-text`: modifies the requirement "A sentence the service writes takes precedence over an AI-written guidance"
  (added by the not-yet-archived change `service-guidance-wins-over-ai-guidance`) so that the merge that keeps the AI's
  ambiguous result is a fifth place where the deterministic sentence is carried onto the AI's result and wins. This change is
  archived after `service-guidance-wins-over-ai-guidance`.

## Impact

- `src/tools/intent-resolution.ts`: one statement in `mergeAIandRegexResultsInner`'s hard-block ambiguity branch, after the
  `operation` copy (`:2131-2133`) and before the candidate and constraints sanitising. No other function, no other branch.
- Tests: a new block in `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts` (reusing its helpers and the shared
  harness `tests/unit/tools/helpers/reasoning-summary-harness.ts`, unchanged); one added phase in
  `tests/integration/tools/ai-stub-resolve-intent.test.ts` for the CI job `ai-stub`. No existing assertion changes.
- Docs: `docs/analysis/intent-resolution-pipeline.md` (the paragraph that listed this as still open); changelog fragment
  `changelog.d/copy-deterministic-guidance-on-ai-ambiguity.bugfix.md`.
- Callers: a caller that read the AI's sentence on a hard-block ambiguity result now reads the deterministic sentence when
  there is one, and any caller that found no `guidance` there now finds one.
