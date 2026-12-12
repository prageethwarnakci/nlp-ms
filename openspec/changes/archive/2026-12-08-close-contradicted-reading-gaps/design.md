## Context

See proposal.md, "Why". Line numbers are at `main` `5e14b499`. IR is `src/tools/intent-resolution.ts`, SUM is
`src/tools/intent-reasoning-summary.ts` and OD is `src/tools/operation-dispatcher.ts`. The facts below come from a read-only research
pass over the code. Each was read in code unless it says "not verified".

**The decisions (maintainer comments of 2026-12-05).** They are settled; this design implements them and does not reopen them.
- #378: "**refuse override.** A contradicted operation, when the deterministic operation is concrete, refuses `override: true` on
  AI-only results too, matching the rule for a concrete `OPERATION_DIVERGENCE` when both paths resolve. Prefer reusing the existing
  reason (no new contract value)."
- #388: "**hold, under a new gating reason, not overridable.** When the deterministic path has no value and the AI's top-level
  specification id or service type differs from its own `requestBody` copies, the result is held under a new reason (e.g.
  `REQUEST_BODY_INCONSISTENT`; `VERIFICATION_CONTRADICTED`'s text would be false here), signed into the dispatch verdict, and
  `override: true` is refused."
- #391: "**compare `specKey`, strictly.** IC-MS's acceptance criteria rely on it (ADR-021: IC-AC-002
  `INTENT_SPECIFICATION_KEY_MISMATCH`, IC-AC-005 `INTENT_SPECIFICATION_KEY_REQUIRED`, group authorisation bound to specKey ...).
  Compare `requestBody.intentSpecification.specKey` (and the top-level `specification.specKey`) with the deterministic body's
  `specKey`, folded into `verification.specification`; a missing or different copy counts as contradicted, as in #374's D2."

**Where the comparison and the holds run today.**
- `handleResolveIntentTool` calls `applyVerificationContradictions` (IR:4954) once, right after `applyReasoningFields` and before
  the M4 chain (#347 D5).
- It recomputes the comparison with `compareReadingForDispatch` (SUM:553-559) and pushes the warnings that
  `verificationContradictionWarnings` (IR:4927-4943) returns.
- Nothing writes `requestBody` or `specification` after it. So the body compared is the body `buildConfirmationBody` shows and
  `attachDispatchVerdict` signs (research a; #374 Context).
- The verdict binds the operation, the target ids and the SHA-256 of `requestBody`, not the top-level `specification`
  (`src/tools/dispatch-verdict.ts:75-93`).

**What writes the specification copies.**
- Only the deterministic builder writes them: the body's `intentSpecification: { id: specId, specKey }` (IR:4753) and the top-level
  `specification: { specId, specKey, expressionIri: iri, ... }` (IR:4788), from the same locals.
- No step writes them on an AI path: not ingress (it trims top-level keys only, IR:2490-2493, IR:2536-2547), not the merge branches,
  not backfill, not `applyLocationGate`, and not the allowlist strip. The strip deletes unknown keys and keeps
  `intentSpecification.{id,specKey}` (IR:1922).
- The deterministic `specKey` comes from the catalogue regex alone (`src/tools/service-type-registry.ts:160-176`). It needs at least
  one character, and `spec?.specKey || ''` (IR:4587) is `''` only when no spec was found, which returns `SPEC_NOT_FOUND`, unresolved
  (IR:4600-4602).
- So a resolved full-path deterministic result always carries a non-empty `specKey`, equal in both copies. All five rows of the
  ingested catalogue (sibling repo `im`, `baseline/nlp-kb/*/spec-identity-catalogue.md`) carry one. Whether the live dev knowledge
  base matches that baseline is not verified.

**Today's operation holds.**
- There is exactly one producer of `OPERATION_DIVERGENCE`: the both-resolved merge (IR:2962-2976).
  - It is marked overridable (`OFFERS_OVERRIDE`, a `Symbol` no JSON can carry, IR:113) only when the regex operation is empty or
    `unknown` (IR:2973).
  - Such an operation is `unverified` in `compareReading` (SUM:521), so a marked divergence never meets a contradicted operation
    (research c).
- On the AI-only branch (IR:2809-2831) and the domain-ambiguity branch (IR:2632-2685) a contradicted operation gets only
  `VERIFICATION_CONTRADICTED_ADVISORY`. The result's other holds decide whether an override is accepted:
  - an AI-only create or conditional write with a location: `LOCATION_NOT_GROUNDED` (overridable);
  - without a location: `AI_ONLY_UNCORROBORATED` (not overridable, IR:3115-3122);
  - a domain ambiguity: `DOMAIN_AMBIGUITY_DIVERGENCE` (overridable). `AI_ONLY_UNCORROBORATED` is skipped (IR:3117) and
    `RESULT_AMBIGUOUS` is not counted (IR:5102-5106), so the result is fully overridable.
- **A gap outside `verification`.** A domain ambiguity whose AI answer is a read or destructive operation carries no `reasoning`
  (SUM:384-394), so no `verification` and no advisory (research, Surprise 1).
  - The deterministic path reaches domain matching for a create, or a read with no id that is not `listIntents` (IR:4400-4407,
    IR:4491-4503).
  - So an AI `deleteIntent` with an id, on text the classifier read as `createIntent`, is dispatched by `override: true` today.
    This was found by reading, not run.
- An AI-only read or destructive result is held by `AI_ONLY_UNCORROBORATED` unless the same catalogued operation and ids corroborate
  it (IR:3063-3082). So a contradicted one is never corroborated.

**"The deterministic path has no value" is not "the deterministic path did not resolve".**
- A destructive operation, a read with an id, `listIntents` and `authorSpecDraft` resolve deterministically with no `specification`
  and no `constraints` (IR:4365-4407). Their snapshot is `resolved: true` with no spec id or service type (research, Surprise 3).
- Paired with an AI write, they get the merge's unmarked `OPERATION_DIVERGENCE`, which is not overridable.

**Ingress and schemas.**
- A non-exempt resolved AI answer must carry a truthy `constraints.serviceType` and `specification.specId` (IR:902-913; truthiness,
  not "is a string").
- `specification.specKey` is not checked at ingress. The MCP output schema declares `specification.{specId,specKey,expressionIri}`
  as required strings (IR:412-417). So over MCP a result without a top-level `specKey` already fails as a tool error; REST has no
  output validation (research e). This was read in the installed SDK of a sibling worktree, not run.

**Dispatch side.** `dispatchIntent` enumerates no reasons. `overrideRefusal` and `notReadyRefusal` read the signed verdict and map
each refusing hold through `resendInstructionOf` (`src/tools/dispatch-intent.ts:380-413`, import :41). A new reason therefore needs
no dispatch-side code, only its instruction in `resendInstructionOf`.

## Goals / Non-Goals

**Goals:**
- No result whose operation the deterministic classifier contradicts can be dispatched by `override: true`, whatever the merge
  branch or the operation's class.
- No result whose request body does not carry the identity its own top level returns can be dispatched, with or without
  `override`, where the deterministic reading cannot be compared instead.
- `specKey` joins the specification identity that `verification` and `VERIFICATION_CONTRADICTED` compare.
- Every new hold fails closed: no display-step error drops it, no AI-written value forges or pre-empts it, and no malformed body
  makes the comparison throw.

**Non-Goals:**
- Reconciling or overwriting the AI's body copies from the catalogue or the top level. The result keeps the AI's values; it is only
  held (as #347 and #374).
- Comparing the top-level `specification.expressionIri` with the deterministic reading. #374 D1 compares the body's IRI, which is
  what is signed and sent, and that is unchanged.
- Holding on `unverified`, or changing `verification`'s shape, keys or values. `REQUEST_BODY_INCONSISTENT` leaves the field
  `unverified`.
- The location: it stays advisory-only (#347 D1). It cannot be contradicted through the handler today.
- `replaceDraft`'s body. It is an ID-MS spec-draft PUT that today gets `reasoning`, `verification` and the Intent allowlist (IR:5279-5283;
  research, Surprise 7). Under D3 an AI-only `replaceDraft` body without the Intent identity is held, which fails closed. Treating
  its body as a spec draft is a separate, pre-existing defect: a follow-up issue tracks it.
- Malformed object levels inside the AI body's `expression`: `expressionValue`, `context`, `targets`, `constraints`,
  `constraints.location` and `preferences`. Since #390 (PR #397, `bc371e32`, `malformedRequestBodyLevel` in
  `validateAIResolvedResult`) such a level makes the AI path fail at ingress, so it never reaches this comparison.
  - That check deliberately leaves out the body itself, `intentSpecification` and `expression`, which reach the comparison.
  - On the AI-only path, the #390 probe found those three shapes held only by the overridable `LOCATION_NOT_GROUNDED`, with
    `override: true` returning a token. The shapes were a body of `"x"`, `intentSpecification: 42` and `expression: "x"`
    (comment on #388).
  - D3's strict rule holds them: each has no copy of the specification id or the service type.
- Any change to `dispatchIntent`'s code, the verdict format, or an MCP or REST schema.

## Decisions

### D1. A contradicted operation adds a non-overridable `OPERATION_DIVERGENCE` (#378)

The rule:
- The operation counts as contradicted when the AI path resolved (`aiOutcome === 'resolved'`), the result is resolved as the gate
  tests it (truthy), the deterministic snapshot's operation is concrete (not absent, empty or `unknown`), and the returned
  `operation.operation` differs from it.
- When the result has no `OPERATION_DIVERGENCE` that refuses override, the service pushes one, unmarked, so `gatingWarningOffersOverride`
  (IR:1426-1430) refuses override for it.
- Its message is fixed: `contradictedReadingSentence(['operation'])` ("The deterministic reading of the query contradicts the
  operation this result returns.") followed by `withheldClosingSentence`, which for an unmarked `OPERATION_DIVERGENCE` is " Dispatch
  is withheld. Re-send the request with an explicit operation and, for an existing resource, its id." It contains no value.
- The operation leaves `ADVISORY_READING_FIELDS` (IR:4903-4906), so `VERIFICATION_CONTRADICTED_ADVISORY` names only the location from
  now on.

**Why reuse `OPERATION_DIVERGENCE`:**
- The maintainer asked for an existing reason and no new contract value.
- Its non-overridable form already means exactly this: a concrete deterministic operation differs from the returned one
  (`audit-accepted-dispatch-overrides` D5).
- `resendInstructionOf`, the verdict, `dispatchIntent`'s refusal text and every consumer keyed on the reason already handle it.

**Why not reuse the advisory or `VERIFICATION_CONTRADICTED`:**
- `VERIFICATION_CONTRADICTED_ADVISORY` cannot become gating: a gating and a non-gating warning cannot share a reason (#347 D3), and
  the advisory still covers the location.
- `VERIFICATION_CONTRADICTED`'s re-send text names the specification and service type, which is wrong for an operation.

**The eligibility is not `verification`'s.** The rule does not require a `reasoning` block, so a read, a destructive operation or the
authoring of a specification is covered.
- Without this, the domain-ambiguity gap in Context (an AI `deleteIntent` overriding a classifier's `createIntent`) stays open.
- The decision's principle ("matching the rule for a concrete `OPERATION_DIVERGENCE` when both paths resolve") applies to every
  class, because the merge's rule does.
- Where `verification` exists, the two cannot disagree. The new comparison is the same field test that `compareReading` applies to
  the operation (SUM:521, :524), shared as one helper, and an invariant test pins that `verification.operation === 'contradicted'`
  exactly when the rule fires.
- AI-only read or destructive results are already non-overridable through `AI_ONLY_UNCORROBORATED`. A contradicted one gains a second
  non-overridable hold and changes nothing else.

**Scope reading (recorded).** The rule covers the AI-only branch and the domain-ambiguity branch alike. #378's body names both
overridable holds (`LOCATION_NOT_GROUNDED`, `DOMAIN_AMBIGUITY_DIVERGENCE`) as the exposure, and in both branches only the AI path
resolved a reading.

**Suppression.** Only an `OPERATION_DIVERGENCE` that refuses override suppresses the new one. A marked one cannot coexist with a
contradicted operation through the handler (Context). If it ever did, the unmarked one is added. `dispatchHoldsOf` keeps the stricter
permission for a repeated reason (IR:5060-5068), so the result fails closed.

Alternatives:
- Emit it in the AI-only merge (issue #378's second option). Rejected:
  - it runs before `applyLocationGate`, so the reading it checks may not be the one returned (#347 D5);
  - it misses the domain-ambiguity branch;
  - it would carry the merge's "AI operation returned as authoritative" text.
- Make the advisory gating for the operation only. Rejected for #347 D3's reason above.
- Hold only where `verification` exists. Rejected: it leaves the read or destructive domain-ambiguity override open.

### D2. `specKey` joins the specification comparison (#391)

- `DeterministicSnapshot` gains `specKey?: string`. `snapshotDeterministic` sets it from the deterministic **body's**
  `intentSpecification.specKey`, under the same rule as `expressionIri`: a resolved result and a non-empty string (SUM:342).
- `compareReading` adds two pairs to `specification`: `[specification.specKey, snapshot.specKey]` and
  `[requestBody.intentSpecification.specKey, snapshot.specKey]`.
  - `copiesState` (SUM:462-466) already leaves out a pair whose deterministic value is absent. So "a deterministic result with no
    `specKey` → not compared" needs no new code path, and the field's `unverified` still depends only on `snapshot.specId`.
- The returned side is strict, as the decision and #374 D2 require: a missing, empty or non-string copy, or one under a non-object
  parent, is `contradicted`. The body is read with `valueAt` (SUM:290-299), so no shape can throw.
- The display (`verification.specification`) and the hold (`VERIFICATION_CONTRADICTED`) follow through the same function (#374 D3).
  Nothing else changes: the warning text, the override rule and `dispatchIntent`.

**Why the body's `specKey` as the deterministic value:**
- The two deterministic copies are equal (Context).
- The body is what is signed and sent.
- It mirrors `expressionIri` (#374 D5).

**Why the top-level copy is compared too, though the verdict does not bind it:**
- It is what the human reads when deciding, and what the audit row stores (`spec_key`, IR:4871).
- #374 compares the top-level `specId` for the same reason.
- The decision names it.

Alternative: overwrite or strip the body's `specKey` from the catalogue (#391's "if not read" branch). Rejected by the decision:
IC-MS reads it.

### D3. `REQUEST_BODY_INCONSISTENT`: a body that does not carry its own result's identity (#388)

A new pure function in SUM, with the same eligibility as `compareReadingForDispatch` (an entity-resolution result whose AI path
resolved and that the gate treats as resolved), returns the fields, in the fixed order specification then service type, for which:
- the snapshot has **no** deterministic value (`snapshot.specId` or `snapshot.serviceType` is undefined). This is keyed on the field,
  not on `snapshot.resolved`, because of the deterministic results resolved with no spec (Context);
- and some pair disagrees:
  - specification: `intentSpecification.id` against `specification.specId`; `intentSpecification.specKey` against
    `specification.specKey`; `expression.iri` against `specification.expressionIri`;
  - service type: the body's context `constraints.serviceType` against `constraints.serviceType`.

A pair agrees only when both copies are the same non-empty string. Both sides are read defensively. The function is pure, and like
`compareReading` it does no I/O and no logging.

`applyVerificationContradictions` pushes one warning for those fields:
`{ code: 'VALIDATION_WARNING', reason: 'REQUEST_BODY_INCONSISTENT', httpStatus: 200 }`.
- Its fixed message is: "The request body this result would dispatch does not carry the <labels> this result returns." followed by
  `withheldClosingSentence`.
- `<labels>` comes from the same label map as `VERIFICATION_CONTRADICTED` (`specification`, `service type`).

The reason's place in the rest of the service:
- It joins `DISPATCH_GATING_WARNING_REASONS` (IR:1590) and `SERVICE_OWNED_WARNING_REASONS` (SUM:187-213), but not
  `POST_MERGE_WARNING_REASONS`, which stays `[DETERMINISTIC_PATH_PARTIAL]`.
- `gatingWarningOffersOverride` returns `false` for it.
- `resendInstructionOf` returns the specification and service type instruction for it, as for `VERIFICATION_CONTRADICTED`, so the
  warning's closing sentence and `dispatchIntent`'s `HOLD_NOT_OVERRIDABLE` text ask for the same thing.
- `verification` is untouched, so the field stays `unverified`. `contradicted` keeps its single meaning: "the deterministic reading
  contradicts".

**Why a new reason:** `VERIFICATION_CONTRADICTED`'s text says the deterministic reading contradicts the result, which would be false
here. The decision names a new reason.

**Why strict on absence (a missing or non-string copy is a difference):**
- It matches #374 D2 and #391's "a missing or different copy counts as contradicted".
- A body without `intentSpecification` would otherwise be sent by an override as a draft that nothing checks.
- The prompt makes every copy mandatory (`prompts/intent-resolution.md:70`, :174-176, :305).
- Every result this can newly hold is already held (`LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED`, `DOMAIN_AMBIGUITY_DIVERGENCE`,
  or an unmarked `OPERATION_DIVERGENCE`). So the visible change is the refused override.
- The top-level side is strict too:
  - ingress already requires truthy `specId` and `serviceType`;
  - over MCP, the output schema already rejects a missing top-level `specKey` or `expressionIri`;
  - over REST, such a result is now held instead of being overridable.

**Why the `specKey` and IRI pairs (a derived choice, recorded).** The decision names the "specification id". The specification's
identity, as IC-MS admission checks it, is the id and the IRI (#374 D1), and #391's decision folds `specKey` into it.
- Leaving the IRI and `specKey` out would let an override send a body that names the right id under another catalogue entry's key or
  IRI. That is the body #391 holds when the deterministic path has a value.
- So "the specification id" is read as the specification's identity copies.
- The top-level counterpart of the body's IRI is `specification.expressionIri`, the only top-level copy of it.

**Why the same eligibility as `VERIFICATION_CONTRADICTED`:**
- A read, a destructive operation or the authoring of a specification sends no Intent body (OD:540-599; `applySpecActivationBody`
  replaces an `authorSpecDraft` body, IR:2072-2090).
- An AI-only read that is corroborated can be dispatch-ready today. A rule over those would hold it for a body that is never sent.

**A field with a deterministic value is not compared here.** `compareReading` compares it against the deterministic reading, which
also catches a disagreeing body. One field is never held by both reasons.

Alternatives:
- Hold with `VERIFICATION_CONTRADICTED`: its text would be false.
- Mark `verification.specification` `contradicted`: that changes the enum's meaning, and #374's scenario "Only the AI path resolved,
  and its top level and body disagree → `unverified`".
- Lenient on absence: it reopens the override of a body that drops its ids.
- Reject at ingress (`AI_PATH_FAILED`): it falls back silently, and is a larger behaviour change (#374 D5's alternative).

### D4. One place, failing closed

All three rules run in `applyVerificationContradictions`, the place #347 D5 chose:
- after the display step, so its `catch` cannot drop them;
- after `applyLocationGate`, so the reading is the one returned;
- before every M4 branch, so the gate and `dispatchHoldsOf` see the holds and the verdict signs them.

How it works there:
- It reads the reasoning context and the result, never `result.verification`.
- The two pure SUM functions, the operation test and the body-consistency test, and `compareReading` take the same inputs and change
  nothing.
- The warnings are pushed with IR's `pushWarning`, and each reason literal is written in IR in the form the drift guard scans
  (`code: 'VALIDATION_WARNING', reason: '<X>'`).
- A throw reaches the handler's `catch`: `INTERNAL_ERROR`, no `dispatch`.
- The existing info line names the reasons it added, the four verification states and the inconsistent field names. It never logs a
  compared value.

### D5. Ownership

- `REQUEST_BODY_INCONSISTENT` joins `SERVICE_OWNED_WARNING_REASONS`, so an AI-written copy is dropped at ingress on every AI path.
  The AI can neither forge the hold nor pre-empt the service's.
- `OPERATION_DIVERGENCE` is already service-owned, and the override mark is a `Symbol`, so a forged warning cannot make the new hold
  overridable.
- The drift guard (`intent-resolution-service-owned-warning-reasons.test.ts:728-743`) fails on any reason literal in IR that is not
  in that set.

### D6. The prompt names `specKey` in its verbatim rule

`prompts/intent-resolution.md:305` says "Never write a specification id or IRI that the knowledge base did not return". It becomes
"a specification id, specKey or IRI". The prompt already asks for the catalogue `specKey` (:70, :176, :299), so this is wording, not
a new instruction. It lowers the chance that a live model writes an example or invented key, which D2 now holds.
`tests/unit/tools/prompt-example-kb-identity-drift.test.ts` keeps guarding the examples.

### D7. Contract

- There is one new `warnings[].reason` value and one new verdict hold, `REQUEST_BODY_INCONSISTENT`. `RESOLUTION_ERROR_SCHEMA.reason`
  is `z.string()` (IR:323-328), verdict holds are `string[]`, and the OpenAPI document is generated from the zod shapes. No schema
  text changes, so this is additive, not breaking.
- `OPERATION_DIVERGENCE` and `VERIFICATION_CONTRADICTED` gain producers and inputs, but keep their reasons, shapes and override
  rules.
- `VERIFICATION_CONTRADICTED_ADVISORY` stays in the contract, now for the location only.
- The behaviour changes, stated in the PR and the changelog fragment:
  - some overridable results now refuse `override: true` (#378, #388);
  - some ready results are now held (#391).
- Human design gate: the three decisions are the maintainer's (2026-12-05). This change implements them as hardening within the
  existing security model, and it adds no runtime dependency.

### D8. What this supersedes

By the maintainer's decisions:
- #347 (`hold-on-contradicted-verification`) D1 "operation: advisory warning", and its Risks bullet that leaves the override open;
- #374 (`compare-request-body-ids-in-verification`) D1 "`specKey` is not compared", and D4 "no self-consistency hold";
- Engram #1053 and #1055, in those parts. The Engram decisions are marked superseded in part when this change's decisions are saved.

## Risks / Trade-offs

- **[Live-AI `specKey` drift.]** A live model that writes a wrong or missing `specKey` in either copy, on a both-resolved create, is
  now held by `VERIFICATION_CONTRADICTED`, with no override.
  - Single-shot live tests need a dispatch-ready create:
    - `tests/integration/tools/intent-resolution-reasoning-summary.test.ts:163`;
    - `intent-resolution-gating-warning-messages.test.ts:228`;
    - `intent-resolution-location-gate-messages.test.ts:204`.
  - Others retry through `resolveUntilDispatchReady` (`helpers/intent-resolution-shared.ts:152-190`).
  - Mitigations:
    - the prompt already asks for the exact catalogue key, and D6 tightens the wording;
    - the catalogue rows carry it;
    - the PR's live-AI CI jobs are the check, and the PR reports their outcome. How often a model alters the key is not verified.
- **[More overrides refused.]**
  - Results that offered `override: true` and now refuse it:
    - an AI-only or domain-ambiguity result whose operation the classifier contradicts;
    - one whose body does not carry its own identity.
  - Each is a result that the service has evidence against, or that has an inconsistent body. The warnings tell the caller what to
    re-send.
- **[`VERIFICATION_CONTRADICTED_ADVISORY` becomes unreachable through the handler.]** The operation now always gets
  `OPERATION_DIVERGENCE`, and the location cannot be contradicted today.
  - The reason stays: removing it is a contract change, and it covers the location if the merge ever stops replacing it.
  - Its pure-function tests stay. The forged-advisory test needs a new premise.
- **[Two `OPERATION_DIVERGENCE` texts.]** The merge's says "AI and deterministic operations differ. AI operation returned as
  authoritative."; the new one says the deterministic reading contradicts the operation. → Both end with the same closing sentence
  and the same override rule, and callers key on the reason.
- **[Unit fixture fallout.]**
  - The shared harness's AI body has no `specKey` (`tests/unit/tools/helpers/reasoning-summary-harness.ts:107`), and several AI-only
    fixtures carry bodies without ids. → As #374 D5 did, the harness body gets the catalogue `specKey`, so tests model a
    prompt-following answer.
  - Fixtures whose subject is a hold keep their own bodies, and their expected holds are updated in the same change.
  - A targeted red run of the affected files gives the real list (tasks).
- **[An AI-only `replaceDraft` is held non-overridably.]** Its body carries no Intent identity. → Today it is already held by
  `AI_ONLY_UNCORROBORATED` unless it names a location. It fails closed. The follow-up issue on its body shape owns the real fix.
- **[Failure mode: the operation hold and `verification.operation` disagree.]** → One shared field test, and the invariant test
  extends to the operation.
- **[Failure mode: a malformed body.]** → Defensive reads in both pure functions. A malformed copy is a difference, held rather than
  `INTERNAL_ERROR`, and a scenario pins it. That includes the three AI-only shapes the #390 probe found: a non-object body,
  `intentSpecification` or `expression`. Malformed levels inside `expression` fail the AI path at ingress since #390.

## Migration Plan

- No data migration and no configuration. The change deploys with the server image.
- Rollback is a revert. The three gaps reopen: contradicted AI-only operations are advisory again, the self-consistency hold
  disappears, and `specKey` is not compared. Verdicts signed before the rollback stay valid until their tokens expire.
- OpenSpec archive order: archive `verify-ai-reading-per-field`, `sign-dispatch-verdict-and-single-use-tokens`,
  `hold-on-contradicted-verification` and `compare-request-body-ids-in-verification` before this change. Its RENAMED and MODIFIED
  deltas target requirements those changes add or rename.
