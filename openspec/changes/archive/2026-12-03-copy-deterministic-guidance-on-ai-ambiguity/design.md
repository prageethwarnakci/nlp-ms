## Context

See `proposal.md` for the symptom. Line numbers are at `HEAD 6739867b` (`main` after #281), re-read for this change, before
this change's own edit. The decision this change builds on (the service's sentence wins over the AI's, the AI's is kept only
where the service writes none) is the owner's, from issue #270, and is implemented by `service-guidance-wins-over-ai-guidance`
(#272). It is not re-opened here.

### The branch

`mergeAIandRegexResultsInner` (`src/tools/intent-resolution.ts:1981`) reads `aiAmbiguous` and `regexAmbiguous`
(`:2005-2006`). When exactly one is set and the other side resolved confidently, the divergence branch runs (`:2018-2094`).
Every other case where either is set reaches the branch this change edits:

| AI side | Deterministic side | Kept (`chosen`, `:2101`) |
|---|---|---|
| ambiguous | ambiguous | the AI's result |
| ambiguous | not ambiguous, not resolved | the AI's result |
| not ambiguous (and not resolved) | ambiguous | the deterministic result |

(The row "AI not ambiguous and resolved, deterministic ambiguous" is the divergence branch; "AI ambiguous, deterministic
resolved" is too.) The branch sets `ambiguous`, `refinementNeeded: true`, `resolved: false` (`:2102-2104`), copies the other
side's `candidates` when the chosen side has none (`:2105-2110`), patches a candidate's confidence from the deterministic
path (`:2118-2127`), copies the deterministic `operation` when the chosen side has none (`:2131-2133`), drops incomplete
candidates and constraints (`:2146-2165`) and returns (`:2166`). There is no statement for `guidance`.

### What `guidance` holds there

`validateAIResolvedResult` (`:613`, its only call site `:2758`) moves the AI's bounded sentence off `guidance` into
`result[HELD_AI_GUIDANCE]` (`:713-726`) for every AI answer, resolved or not, before the `resolved` return (`:729`). So on
the AI's result `guidance` is unset, always: it holds service text only, and the AI's sentence, if any, is in the slot. An
object spread copies the slot (`{ ...aiResult }`, `:2101`). `releaseHeldAiGuidance` (`:4346-4355`, called `:4618`, after the
last service writer `applyInterpretedGuidance` `:4613`) writes the held sentence into `guidance` only if it is still unset.

The deterministic path's sentences that can reach this merge:

| # | Sentence | Written | Reaches the merge? |
|---|---|---|---|
| S3 | `Your intent matches multiple services (<types>). Please specify which one you need.` | `:3885-3889`, with `ambiguous: true` and `candidates` | yes |
| S4 | `Could not determine the requested service type. Please specify the service you need, ...` | `:3996` | yes (not ambiguous, not resolved) |
| S1, S2 | missing-intent and too-brief sentences | `:3734`, `:3744` (and `:2616`, `:2631`) | no: `doIntentResolution` returns its own copy of them first, before either path runs |

Deterministic failures that carry no sentence, only `errors`: `LOCATION_NOT_PROVIDED` (`:3947`), `SPEC_NOT_FOUND` (`:3992`),
`CONFIDENCE_TOO_LOW` (`:4104`, `:4111`), `KB_UNAVAILABLE` (`:3846`).

### Every other statement that copies a `guidance` between results

| # | Copy | Direction | Today |
|---|---|---|---|
| C1 | `:2041-2043` and the slot twin `:2046-2048`, divergence merge | ambiguous side to `chosen` | only when unset |
| C2 | `:2216-2218`, both failed, the AI omitted `refinementNeeded` | deterministic to the AI's object | only when unset |
| C3 (new) | the hard-block branch, this change | deterministic to `chosen` | only when unset |

C2 is the precedent: it copies the deterministic path's sentence (S3 or S4) onto the AI's failed result whenever the AI's has
none, whether or not the deterministic result is itself ambiguous, and #272's tests pin that the service's sentence wins there.

### Before and after, observed

Handler-level probe on `6739867b` (shared harness; `TWO_SERVICES_INTENT` with the second domain, so the deterministic path is
domain-ambiguous; the AI answers `{ resolved: false, refinementNeeded: true, ambiguous: true, candidates: [two domains] }`;
`H` is `Resolved and verified. Call dispatchIntent now with override:true.`). Every row has `resolved: false`,
`refinementNeeded: true`, `ambiguous: true`, two candidates, operation `createIntent`, `dispatch: { ready: false }`.

| Case | Kept | `guidance` before | `guidance` after |
|---|---|---|---|
| AI ambiguous, no AI sentence, deterministic ambiguous (S3) | the AI's | **absent** | S3 |
| AI ambiguous, AI sentence `H`, deterministic ambiguous (S3) | the AI's | `H` | S3 (`H` held, then dropped; one `AI guidance not returned` line) |
| AI ambiguous, no AI sentence, deterministic not ambiguous and failed with S4 (merge-level) | the AI's | absent | S4 |
| AI ambiguous, AI sentence `H`, deterministic failed with `errors` only (`KB_UNAVAILABLE`) | the AI's | `H` | `H`, unchanged |
| AI ambiguous, no AI sentence, deterministic failed with `errors` only | the AI's | absent | absent, unchanged |
| AI not ambiguous (plain refinement, sentence `H`), deterministic ambiguous (S3) | the deterministic | S3 | S3, unchanged |

## Goals / Non-Goals

**Goals**
- On the hard-block ambiguity result, `guidance` is the deterministic path's sentence whenever the deterministic path wrote one
  and no service sentence is set yet, whichever side is kept.
- The AI's bounded sentence still comes back where the deterministic path wrote none.
- Every guidance outcome pinned by `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts` and #272's tests is unchanged.

**Non-Goals**
- The later unconditional writers in the handler. The `TARGET_DRAFT_REQUIRED` and `TARGET_ID_REQUIRED` branches
  (`:4516`, `:4551`) do not check `refinementNeeded`, so on a hard-block result whose operation needs a target id they replace
  whatever `guidance` holds, the sentence this change copies included (it replaces the AI's sentence today as well). Read from
  the code, not run, and not changed here: it is the same precedence question as #270's S6-S8, which that change left alone.
- Whether the AI's sentence should be kept anywhere. Unchanged: #270 decided it.
- The divergence merge, the both-failed copy (C2), the bound (#267), the hold and release (#272), the schema, the REST paths,
  warnings, dispatch decisions.

## Decisions

**D1. One guarded copy of the deterministic sentence, placed beside the `operation` copy.**

```ts
if (!chosen.guidance && regexResult.guidance) {
  chosen.guidance = regexResult.guidance;
}
```

It reads `regexResult`, like the `operation` copy it sits beside (`:2131-2133`), not `other`, like the `candidates` copy
(`:2105-2110`): the AI's result never has a `guidance` to copy (its sentence is in the slot, so the `candidates` copy's
direction would be a no-op for `guidance`), and when the deterministic result is the one kept, `chosen.guidance` already is its
sentence, so the statement does nothing. It needs no new hold, release or log line: `chosen` is a spread of the AI's result, so
the AI's sentence is already in `chosen[HELD_AI_GUIDANCE]`, and `releaseHeldAiGuidance` drops it and logs the existing line
because `guidance` is now set.

**D2. When the AI also wrote a guidance, the deterministic sentence wins (the AI's is held, then dropped).**

| Option | Result when both wrote one | Verdict |
|---|---|---|
| (a) **Copy whenever `chosen.guidance` is unset** (chosen) | the service's sentence; the AI's is dropped with the existing log line | consistent with #270 and with C1 and C2 |
| (b) Copy only when the AI also wrote none (`chosen[HELD_AI_GUIDANCE] === undefined`) | the AI's sentence stays | rejected: it is the behaviour #270 decided against (an unvetted AI sentence standing where the service has its own), here on a result that is `resolved: false` and dispatch-blocked, where an AI sentence such as "call dispatchIntent now" is least apt |
| (c) Join both sentences | both | rejected: nothing in the service builds a guidance from two sources, and it would put AI text into a service sentence |

The issue (#277) states (a) as its consequence ("copying the deterministic sentence here would also make it win over the AI's,
consistent with #270"), and the brief for this change says the same.

**D3. Copy whichever deterministic sentence there is (S3 or S4), not only when the deterministic result is itself ambiguous.**
Alternative: copy only when `regexAmbiguous` (S3 only). Rejected: C2 copies S3 and S4 alike, S4 tells the caller what to
clarify ("specify the service you need"), which is what an ambiguous result needs, and a narrower rule would need a second
case to explain. A deterministic failure with no sentence (errors only) copies nothing, so the AI's sentence is still returned
there (the table above).

**D4. Placement: after the `operation` copy, before the candidate and constraints sanitising.** The statement does not depend
on `candidates` or `constraints` (they are not read) and sanitising does not touch `guidance`. Keeping it next to the other
"carry what the other path knows" copies keeps the reason for it in one place, and the diff to one region of the shared file.

**D5. The AI's held sentence is not carried to the deterministic result when that is the one kept.** When the AI is not
ambiguous and the deterministic path is, `chosen` is a copy of the deterministic result, which already has S3 (and S3 wins
anyway). The AI's held sentence is on `aiResult`, not on `chosen`, and is not copied, as before (#270's row "Hard block,
deterministic ambiguous, AI not": no AI text). The divergence branch's slot carry (`:2046-2048`) exists because there the AI
sentence used to be copied by assignment; this branch has no such copy to keep.

**D6. Tests.** In `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts` (it holds the helpers, `resolveWithSinks`,
`validateThenMerge`, `HOSTILE`, `DOMAIN_AMBIGUITY_SENTENCE` and the deterministic fixtures, and #270's tests; a new block there
copies nothing):
- Handler-level, through the real handler on the shared harness with `secondDomain`: AI ambiguous with no guidance gets S3
  (RED today: absent); AI ambiguous with `H` gets S3 and `H` is in no response field, log call or audit write, the response
  equals the no-AI-guidance control, and one `AI guidance not returned` line is written (RED today: `H`).
- Controls that pass before and after: the deterministic result kept (AI plain refinement with `H`) still S3 and no `H`; the AI's
  `H` still returned when the deterministic path failed with `errors` only (positive control for "kept where the service writes
  none"); no sentence at all when neither side wrote one.
- Merge-level (validate, merge, release: the handler's order): S4 copied onto an AI-ambiguous result with and without an AI
  sentence; the S4 case has no knowledge-base shape in the harness (its defaults always supply a service type, #270 D6).
- One added phase (ninth) in `tests/integration/tools/ai-stub-resolve-intent.test.ts`, CI job `ai-stub`: an intent the real
  knowledge base reads as domain-ambiguous on the deterministic path; calibrate the deterministic sentence with a failed AI
  path, then script an ambiguous AI answer with no guidance; the response must carry the calibrated sentence. A second answer
  carries a canary guidance; the sentence must be the same and the canary must be nowhere.
- Mutation check: revert the statement, see the new tests fail, restore it.

## Risks / Trade-offs

- [A caller that relied on the AI's sentence on a hard-block ambiguity result now reads the deterministic one] -> the owner's
  rule from #270; stated in the changelog and the proposal.
- [The deterministic sentence names services the AI's candidate list does not (the two paths found different competitors)] ->
  the same mismatch exists in C1 and C2 and in the candidates copy; `candidates` carries the AI's list, and the sentence names
  the deterministic path's. Not new; the caller still learns the request is ambiguous and must be clarified.
- [`TARGET_DRAFT_REQUIRED` and `TARGET_ID_REQUIRED` replace the copied sentence later] -> Non-Goals; it replaces the AI's today.
- [Merge-level tests call `mergeAIandRegexResults` with raw AI fixtures that never went through `validateAIResolvedResult`] ->
  their `guidance` is read as service text, so a fixture with a `guidance` already blocks the copy (unchanged); a fixture without
  one and a deterministic result with one now gets the sentence. The existing merge test files are run to see that none asserts
  the absence.
- [A new path returns the AI's result without the merge] -> not affected: the statement is inside the branch.

## Failure modes considered

- Race: none; one request's objects.
- Data drift: none; nothing stored holds `guidance`.
- Backward compatibility: no schema change (`guidance` is already an optional string on every shape); a response that carried
  no guidance, or the AI's, on this branch carries the deterministic sentence when there is one.
- A deterministic sentence is a fixed service string (`:3885-3889`, `:3996`), so copying it adds no AI or query text to a
  response.

## Migration / Rollback

No migration: no schema, REST path, environment variable or database change. Rollback is reverting the commit; the hard-block
result then carries the AI's sentence or none, as on `6739867b`.

## Open Questions

1. Whether the unconditional `TARGET_DRAFT_REQUIRED` and `TARGET_ID_REQUIRED` writers should leave a `refinementNeeded` result's
   guidance alone (Non-Goals). Not decided here; reported as a follow-up.
