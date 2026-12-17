## Context

See `proposal.md` — Why for the problem and measurements. Facts the approach
rests on (all verified in this worktree):

- **Only the AI prompt applies a hard 0.95 gate.** The prompt says
  `If < 0.95 → resolved: false with CONFIDENCE_TOO_LOW`
  (`prompts/intent-resolution.md:276`). The deterministic path only hard-blocks
  below 0.95 when the location is *absent* and explicitly allows lower
  confidence when a location phrase was extracted
  (`src/tools/intent-resolution.ts:3459-3464`).
- **The prompt contradicts itself.** Typo handling tells the AI to infer the
  intended term (`:219-243`); unknown locations score 0.85 and "flow through"
  (`:250`, `:253`); the `On Unknown Location (flows through)` example is
  `resolved: true` at confidence 0.85 (`:315`); the confidence table scores any
  fuzzy match 0.85 (`:270`) and `:276` then rejects it.
- **The confidence table's 0.85 means three different things.** Location:
  phrase extracted but not in aliases. Service type: partial/substring match.
  Spec: *only one of specId / IRI found* (`:272-274`). The last is incomplete
  data, not a typo.
- **No confidence check at dispatch, but AI-only writes are already gated.**
  `isDispatchable` (`src/tools/intent-resolution.ts:3798-3803`) tests
  `resolved`, the operation fields and the absence of a
  `DISPATCH_GATING_WARNING_REASONS` warning (`:892-905`); it never reads
  confidence. The gate that matters is location grounding:
  `applyLocationGroundingWarning` (`:1918-1942`) is called from the exported
  `mergeAIandRegexResults` after the inner merge (`:1945-1956`), skips
  read/destructive operations, and adds `LOCATION_NOT_GROUNDED` unless
  `entityConfidence.locationStatus === 'grounded'`.
- **Only regex can mark a location grounded.** `locationStatus: 'grounded'` is
  set solely by the regex alias lookup (`:3274`). It reaches a merged result
  only through `reconcileLocationFromRegex` (`:643-662`, called at `:1776`),
  which runs only in the both-succeeded branch; its own comment states that
  "grounding status can only ever come from regex's deterministic exact-alias
  check". The AI-only branch (`:1731-1753`) never sets it. So a write
  resolved by the AI path alone, with a non-empty location, carries
  `LOCATION_NOT_GROUNDED` and is not dispatch-ready (the empty-location and
  model-supplied-status exceptions are in the next bullet), and `tests/unit/tools/intent-resolution-merge.test.ts:904`
  ("AI-only succeeded (regex failed), no locationStatus at all — warns")
  already pins it.
- **That protection is not airtight against malformed AI JSON.** Two inputs skip
  it, both found by design review round 3 (CR-004) and checked against the code:
  an empty `constraints.locationId` makes `applyLocationGroundingWarning`
  return early (`:1920`), and `validateAIResolvedResult` treats an empty
  location as a legitimate flow-through value (it is produced when the AI echoes
  a literal placeholder, `:519-523`); and the output schema lets the AI supply
  `entityConfidence.locationStatus` (`:249`), which the wrapper trusts
  (`:1933-1934`). The prompt never mentions `locationStatus`, and in 40 AI-only
  runs the AI never emitted it and no resolved run had an empty location. Both
  exist today regardless of this change and are unrelated to typo handling.
- **`override:true` bypasses the readiness check at dispatch.** A result with
  `dispatch.ready: false` is refused unless `override` is true
  (`src/tools/dispatch-intent.ts:237-238`), which is why the gating warnings say
  "Use override:true to dispatch anyway".
- **Error entries are strictly validated.** `isWellFormedResolutionError`
  requires string `code`/`reason`/`message` and numeric `httpStatus`
  (`:433-441`); `sanitizeResolutionErrors` drops the rest and logs
  `AI produced malformed errors entries — dropping them` (`:451-470`). AI
  warnings go through the same sanitizer (`:511`). `reason` is a free string, not
  an enum (`RESOLUTION_ERROR_SCHEMA`, `:194-199`), so a new warning reason needs
  no schema change and is non-gating unless added to the gating set.
- **The prompt never shows a `CONFIDENCE_TOO_LOW` error and never mentions
  `warnings`.** Its only error example is `LOCATION_NOT_PROVIDED`
  (`:307-313`). Every failed baseline run produced a malformed entry (a
  `code` of `CONFIDENCE_TOO_LOW` with no usable `reason` or `httpStatus`): the
  AI is improvising.
- **When both paths fail, the AI's error is kept only if it is well-formed.**
  If the AI left no usable `errors`, regex's errors are copied over
  (`:1715-1717`), which is how `SPEC_NOT_FOUND` surfaced.

## Goals / Non-Goals

**Goals:**
- Make resolution of an unambiguous typo'd intent consistent on the AI path,
  by removing the prompt's self-contradiction rather than by tuning sampling.
- Keep refusal for not-found, ambiguous and incomplete-specification cases.
- Show, by test, that a write resolved by the AI path alone with a non-empty
  location stays dispatch-gated (the existing gate's ordinary path).
- Make the AI's own failure reason reach the caller.
- Leave evidence (a repeatable measurement) that the change works, since the
  behaviour is probabilistic.

**Non-Goals:**
- No attempt to make the model deterministic. The goal is that *both* possible
  model scorings of a typo'd entity lead to the same outcome, not that the
  scoring never varies.
- No change under `src/`, and no new dispatch gate (see D6).
- No fuzzy location grounding: `LOCATION_NOT_GROUNDED` behaviour is unchanged.
- No lenient code-side parsing of malformed AI errors.
- No change to REST/MCP schemas, the provider, the model or sampling settings.

## Decisions

### D1. Fix the contradiction in the prompt

The hard gate lives only in the prompt, so the contradiction is fixed there.
Alternatives considered:
- **Code-side override** (ignore the AI's `CONFIDENCE_TOO_LOW` and re-resolve
  through regex): rejected. Regex returned `SPEC_NOT_FOUND` on every typo'd run
  in the investigation, so it cannot rescue these inputs.
- **Pin `temperature`/`seed`**: rejected for this change. `src/` sets neither,
  and it is unverified that `gpt-6-luna` on Copilot's `/responses` endpoint
  accepts sampling controls. It would also not remove the contradiction, only
  make one arbitrary reading of it stick.
- **Switch provider/model**: out of scope; the contradiction is in text every
  provider receives.
- **A code gate for fuzzy service types:** see D6.

### D2. New rule: fuzzy matches resolve; absent, ambiguous or incomplete ones fail

Replace `:276` so that `CONFIDENCE_TOO_LOW` applies when any entity is 0.0
(not found), the match is ambiguous, or the specification identity is
incomplete (spec confidence below 1.0). A location or service-type score of
0.85 resolves. The formula `confidence = min(location, serviceType, spec)` and
the strict rule that all-exact matches score exactly 1.0 (`:278`) stay.

Why the spec dimension keeps its strict gate: a spec at 0.85 means only one of
`specId` / IRI was found, and the resolved POST body carries both
(`intentSpecification.id`, `expression.iri`). Resolving it would send a
request with half the specification identity missing. This also matches the
observed failures, where spec was 1.0 and only location/service type were 0.85.

The spec for the no-service case pins only the safety property (`resolved:
false`, not dispatch-ready, canonical error shape), not a specific reason. The
baseline showed the AI answers a no-service intent with `SPEC_NOT_FOUND` or
`refinementNeeded` rather than `CONFIDENCE_TOO_LOW`; both refuse, and the
author approved relaxing the spec instead of adding a prompt rule.

Alternative considered: lower the threshold (for example to 0.80) instead of
changing the rule. Rejected: it keeps a numeric gate that sampling can still
straddle, and it does not distinguish a typo from an incomplete spec.

### D3. Typo-correction warning is AI-emitted and non-gating

Add a short prompt section instructing the AI to add
`{ code: "VALIDATION_WARNING", reason: "INPUT_TYPO_CORRECTED", message, httpStatus: 200 }`
when it resolved by correcting a misspelling. It is **not** added to
`DISPATCH_GATING_WARNING_REASONS`: an LLM-emitted warning is optional and so
cannot be a gate. Its job is to tell the caller *why* the result carries a
sub-1.0 confidence. Dispatch protection comes from the existing location
grounding (D6).

### D4. Error shape: show the AI the canonical entries

In `prompts/intent-resolution.md`:
- Add a canonical `CONFIDENCE_TOO_LOW` failure example beside the existing
  `LOCATION_NOT_PROVIDED` one, with `httpStatus: 422`.
- Add one shape rule covering `errors[]` and `warnings[]`: four required fields,
  `code` is `VALIDATION_FAILED` for errors and `VALIDATION_WARNING` for
  warnings, the specific condition goes in `reason`.

Alternative considered: lenient code-side parsing (map
`{ code: "CONFIDENCE_TOO_LOW" }` to the canonical entry, default a missing
`httpStatus`). Rejected for this change by scope. It remains the
defense-in-depth option if post-change measurement still shows dropped entries.
The spec records that malformed entries stay rejected, so the boundary is
testable.

### D5. Test strategy (TDD; prompt behaviour is probabilistic)

A prompt edit cannot be unit-tested against a live model, so evidence is layered:

1. **Deterministic unit tests (written first, RED then GREEN):**
   - *Prompt contract:* render the prompt and assert on structure and key tokens
     (not exact prose): the unconditional `< 0.95 → resolved: false` rule is
     gone; a fuzzy 0.85 match is stated to resolve; `CONFIDENCE_TOO_LOW` is kept
     for 0.0/not found and for an incomplete specification; the
     `INPUT_TYPO_CORRECTED` instruction and example exist; a
     `CONFIDENCE_TOO_LOW` example exists with all four fields; one shape rule
     covers `errors[]`/`warnings[]`.
   - *Sanitizer round-trip (positive):* parse the prompt's own examples and pass
     them through `validateAIResolvedResult`; assert they are retained, so the
     prompt can never again advertise a shape the code drops.
   - *Sanitizer (negative):* the malformed shapes observed in the baseline are
     still dropped.
   - *Both-failed merge:* a canonical AI `CONFIDENCE_TOO_LOW` entry plus a
     regex `SPEC_NOT_FOUND` entry go through `mergeAIandRegexResults`; the
     returned `errors` keep the AI entry. This pins the caller-visible outcome
     the requirement is about, which the sanitizer round-trip alone does not.
   - *Dispatch tripwires (D6):* these pass today and exist to fail loudly if the
     protection is ever removed: an AI-only typo'd result after a real regex
     `SPEC_NOT_FOUND` carries `LOCATION_NOT_GROUNDED` and is
     `dispatch.ready: false` with no token; an `INPUT_TYPO_CORRECTED` warning
     alone does not change readiness; a both-resolved result stays dispatch-ready;
     read/destructive operations are unaffected; and `override:true` is still
     accepted by the dispatch layer. These cover the ordinary path only; the
     two bypasses are an accepted risk (D6) and are deliberately not covered.
2. **Integration test** (`tests/integration/tools/`, following
   `tests/integration/CLAUDE.md`): the existing `handles typo-heavy intent`
   (`intent-edge-cases-1.test.ts:161-171`) asserts only when `resolved` is true,
   so it passes while the bug is present. Add an unconditional case for
   `lonch laodbanse in Sydni DC` (`resolved: true`, no `CONFIDENCE_TOO_LOW`,
   `LOCATION_NOT_GROUNDED` present, `dispatch.ready: false`) and negative cases
   (`book me a table in Sydney` stays `resolved: false`; `surgicle slise with
   load balncer in Sydney`, a typo'd request naming two domains that the
   integration KB contains, requests refinement). The integration KB ingests only
   the surgical-slice, load-balancer and ran-energy domains, so `conectivity in
   Sydni` is deliberately not used there: it is ambiguous only in the full
   five-domain KB and is measured by the AI-only runs instead. Run only the
   feature's tests.
3. **Measurement evidence in the PR:** the baseline (24 of 30 typo runs
   resolved) is already recorded; after the change, re-run at least 20 runs of
   the typo'd intent, and also call the deployed `resolveIntent` to confirm every
   resolved result is not dispatch-ready. Record provider/model, prompt revision
   and raw outcomes. This is deployment evidence, not a CI gate, because a
   passing run cannot prove a probabilistic fix.

### D6. No new dispatch gate; pin the existing protection instead

The design review first required a deterministic gate (finding CR-001), on the
premise that relaxing the prompt rule would let a fuzzy-matched service type
reach `dispatch.ready: true`, because `isDispatchable` ignores confidence. A
`SERVICE_TYPE_NOT_GROUNDED` warning keyed on a regex `SPEC_NOT_FOUND` was
designed and its tests were started. Writing those tests showed the premise was
wrong for the ordinary case: a write resolved by the AI path alone with a
non-empty location already carries `LOCATION_NOT_GROUNDED` and is not
dispatch-ready (see Context), and where regex
also resolved, the service is corroborated by the both-succeeded merge. The gate
would have changed `dispatch.ready` only for an AI result with an empty or
`grounded` location, neither of which occurs today.

Decision (author, after the correction): do not add the gate. Pin the existing
protection with the tripwire tests in D5 instead.

Alternative considered: keep `SERVICE_TYPE_NOT_GROUNDED` as defense-in-depth.
Rejected: no current behaviour change, an extra caller-visible warning and
override message, and extra code to maintain, for a case that does not occur.

The coupling this leaves behind is recorded as a risk below: the protection is
a side effect of *location* grounding, not a service-type check.

**Accepted risk (design review rounds 3 and 4, CR-001 and CR-004).** The
reviewer showed that the location gate does not cover an AI result with an empty
`locationId` or a model-supplied `grounded` status, and asked either for a
code-side safeguard or for the claim to be narrowed with an explicit, owned risk
acceptance. The author chose the latter. The spec was narrowed from "every
AI-only write is gated" to "a write resolved by the AI path alone with a
non-empty location stays gated", and the two bypasses are not handled here.

**The exact exposure.** The bypass conditions pre-date this change, but this
change can newly widen dispatch readiness under them. The old `< 0.95` rule was
not a reliable guard: it refused a typo'd intent only when the AI happened to
score it 0.85, about 20% of typo'd runs (6 of 30). After this change those runs
resolve, so a result that carries an empty `locationId` or a model-supplied
`grounded` status, and that the old rule sometimes refused, is now always
resolved and can be dispatch-ready with a confirmation token. The incremental
exposure needs the AI to misbehave in a way not yet observed.
- **Owner of the risk:** the change author (the human owner of this change), who
  explicitly accepted this exact exposure on 2026-11-21 after round 4.
- **Why acceptable now:** neither bypass has been observed (0 of 40 AI-only
  runs; 0 of 24 resolved runs had an empty location), the prompt never mentions
  the status field, the old rule was only a random partial filter, and dispatch
  still needs the caller to submit the confirmation token.
- **Follow-up (bounded):** a separate hardening change, due before any change
  that lets an AI-only location be marked grounded or that changes how empty
  locations flow through. Candidate fixes, all in `src/tools/intent-resolution.ts`:
  ignore AI-supplied `locationStatus` and gate AI-only writes with an empty
  location; or add a warning keyed on regex `SPEC_NOT_FOUND` (independent of any
  AI-supplied field), added to `DISPATCH_GATING_WARNING_REASONS` and applied
  from `mergeAIandRegexResults` after `applyLocationGroundingWarning`.

## Risks / Trade-offs

- **[Pre-existing bypasses] An AI-only write with an empty `locationId`, or with
  a model-supplied `locationStatus: 'grounded'`, skips the location gate and can
  be dispatch-ready.** The bypasses are not introduced by this change, but it
  can widen the exposure: typo'd results that the old `< 0.95` rule sometimes
  refused (about 20% of runs) now always resolve, so under a bypass they can be
  dispatch-ready. → Mitigation: neither bypass has been observed (the baseline
  AI returned a non-empty location in every resolved run and never emitted the
  status; 0 of 40 runs); recorded as an exposure explicitly accepted by the
  owner, with a bounded follow-up (D6). Residual exposure: the existing
  confirmation-token step still requires the caller to submit the dispatch.
- **[Incidental protection] AI-only results are dispatch-gated only because the
  AI path never marks a location grounded.** A future change that lets an
  AI-only location be marked grounded (for example the planned fuzzy location
  grounding) would silently let a typo'd service type become dispatch-ready. →
  Mitigation: the dispatch tripwire tests (D5.1) fail in that case; the
  follow-up must add a service-type gate in the same change. A sketch of such a
  gate: a warning keyed on regex `SPEC_NOT_FOUND`, added to
  `DISPATCH_GATING_WARNING_REASONS` and applied from `mergeAIandRegexResults`
  right after `applyLocationGroundingWarning`; it is also described in the
  design review file (round 1 CR-001 response).
- **[LLM adherence] The model may still omit the typo warning or mis-shape an
  error.** → Mitigation: the typo warning is informational and nothing depends
  on it; dropped entries are logged
  (`AI produced malformed errors entries`); the post-change measurement records
  the residual rate; lenient parsing stays available as a follow-up.
- **[Wrong-domain resolution] Relaxing the gate could let a genuinely wrong
  fuzzy match resolve.** → Mitigation: keep the `CRITICAL RULE` that one
  misspelled word must not switch domain (`:240`); the spec requires a unique
  mapping and fails ambiguous matches with `refinementNeeded` (measured with the
  current prompt on the dev pod: `conectivity in Sydni`, ambiguous in the
  five-domain KB, refused 10 of 10 with and without `submit: true`; `surgicle
  slise with load balncer in Sydney` refused 10 of 10; the exact two-domain
  input 5 of 5); an AI-only result with a non-empty location stays
  not dispatch-ready (the two bypasses above apply); keep the existing
  `surgicle slise in sidny` integration case and add the ambiguous negative.
- **[Reported confidence changes] Typo'd results that resolve will report 0.85,
  not 1.0 when the AI scores them as fuzzy.** → Mitigation: `confidence` is
  already defined as the minimum entity confidence; the only `0.95` uses in this
  file are the regex hard-block and the both-paths-agree boost (`:1825`,
  `:1871`), neither of which consumes an AI-only 0.85.

## Migration Plan

Prompt-only change; no data or schema migration and no API shape change. Deploy
by shipping the updated prompt with the service (dev: `npm run dev:deploy`).
Rollback: revert the prompt file and redeploy. Because behaviour is
probabilistic, check after deploy by re-running the repeat measurement against
the deployed pod and calling `resolveIntent`, rather than relying on one
request.

## Open Questions

- If the post-change measurement still shows dropped (malformed) AI error
  entries, add lenient code-side parsing as a separate change. Deferrable:
  nothing in this change's specs or tasks depends on the answer.
- The fuzzy location grounding follow-up must carry a service-type dispatch gate
  (see the incidental-protection risk). Deferrable: it does not affect this
  change, and the tripwire tests force the question when it arises.
- The hardening follow-up for the two pre-existing bypasses (D6, accepted risk).
  Owner: the change author. Due: before any change that lets an AI-only location
  be marked grounded or alters empty-location flow-through. Deferrable for this
  change because the spec no longer claims to cover them.
