## Context

See proposal.md, "Why". Line numbers are at `main` `670cdc0b`. IR is `src/tools/intent-resolution.ts`, SUM is
`src/tools/intent-reasoning-summary.ts`. The facts below come from a read-only research pass over the code. Each was read in
code unless it says "not verified".

**Where the AI body's copies come from (Q1).** On every AI exit the three copies are the AI's own JSON:
- ingress (`validateAIResolvedResult`, IR:688-917) trims only top-level keys and checks only the top-level
  `constraints.serviceType` and `specification.specId` (IR:902-916);
- the AI-only branch returns `aiResult` as it is (IR:2803-2834). `backfillTargetsConstraintsFromDefaults` (IR:2192-2213)
  fills only the top-level `targets` and `constraints`;
- the both-resolved merge writes into the body only `submit`, the location object, the location type and scope, and the
  preferences (IR:1042-1061, IR:1210-1219, IR:2143-2164, IR:1796-1897);
- the handler's allowlist (`stripUnknownRequestFields`, IR:2010-2060) keeps `intentSpecification.{id,specKey}`,
  `expression.iri` and `constraints.serviceType` (IR:1925-1930);
- after `applyVerificationContradictions` (IR:5326) nothing writes `requestBody`. Its next reader is `buildConfirmationBody`
  (IR:5486), and the verdict is signed over the same body. **So the body compared is the body signed.**

**The deterministic side (Q2, Q3).**
- A resolved Intent result always carries all three copies, equal to the top-level ones. They come from the same local
  variables (IR:4752-4792).
- An empty spec id or service type returns unresolved (IR:4596-4602).
- The only `Specification` constructor is the catalogue regex, which requires an `http(s)://` iri
  (`src/tools/service-type-registry.ts:162-176`). So a resolved deterministic iri is non-empty.
- `snapshotDeterministic` (SUM:304-317) receives the whole deterministic result at both call sites (IR:3186, IR:5254), so it
  can read the body's iri with no new parameter.
- In the ingested knowledge base each spec id has one iri (the five `baseline/nlp-kb/*/spec-identity-catalogue.md` rows). That
  is a property of the data: the IC-MS decision allows one iri for several specs, and a non-ingested template maps
  `ispec-lb-001` to another iri version. Assumption, not verified against the live dev knowledge base. D1 does not depend on
  it.

**No deterministic value (Q4).** The snapshot has no spec id or service type exactly when the deterministic result was not
resolved (SUM:314-315).
- No result in that state is `dispatch.ready: true` with an AI body:
  - an AI-only create gets `LOCATION_NOT_GROUNDED` (IR:3006-3034) or `AI_ONLY_UNCORROBORATED` (IR:3111-3133);
  - a deterministic domain ambiguity gets `DOMAIN_AMBIGUITY_DIVERGENCE` (IR:2681-2686).
- But `LOCATION_NOT_GROUNDED` and `DOMAIN_AMBIGUITY_DIVERGENCE` offer `override:true` (IR:1429-1433). An override there
  dispatches the AI's body, whatever ids it carries.

**dispatchIntent (Q5).** It re-runs no comparison. It enforces only the holds signed into the verdict (`readPostedVerdict`,
`overrideRefusal`, `notReadyRefusal`, `src/tools/dispatch-intent.ts:355-411, 511-562`). A change to `compareReading` reaches
both of its refusals with no dispatch-side change.

**Tests (Q6).**
- The shared unit harness `aiResolved()` (`tests/unit/tools/helpers/reasoning-summary-harness.ts:96-106`) returns
  `requestBody: { humanExpression, submit: true }`, with no ids. About 33 unit test files import it.
- Assumption, from a search rather than a run: no fixture carries a present body id that differs from the top-level one. The
  only differing body id found (`intent-resolution-ai-field-trust.test.ts:177`) sits in an answer that fails ingress. The
  coder's targeted red run of the harness importers checks this (tasks 3.1, 4.1).

## Goals / Non-Goals

**Goals:**
- No AI result gets `dispatch.ready: true` and a token for a body whose specification id, specification iri or service type the
  deterministic reading contradicts.
- `verification` keeps describing the reading the dispatch would carry, so the field and the hold cannot disagree.
- The comparison never throws on a malformed AI body.

**Non-Goals:**
- Reconciling the AI's body ids to the deterministic ones, or syncing top-level fields into the body (as #347, D1 Non-Goals).
- Comparing the operation or the location in more places. The merge already replaces the AI's location object in the body with
  the deterministic one when it overrides (IR:1210-1219). The operation has one copy.
- A self-consistency hold, top level against body, where the deterministic path has no value (D4).
- Changing the AI prompt. Its success example's `expressionIri` host differs from the knowledge base's (Risks).
- Changing `buildVerification`'s eligibility, `compareReadingForDispatch`, `verificationContradictionWarnings`, the override
  rule, the warning texts or `dispatchIntent`.

## Decisions

### D1. Which copies are compared, and against what

| Field | Returned copies | Compared with |
|---|---|---|
| specification | `specification.specId`; `requestBody.intentSpecification.id` | the deterministic `specification.specId` |
| specification | `requestBody.expression.iri` | the deterministic `requestBody.expression.iri` (when present) |
| serviceType | `constraints.serviceType`; `requestBody.expression.expressionValue.context.constraints.serviceType` | the deterministic `constraints.serviceType` |

- These are the copies the verdict's body digest binds and `dispatchIntent` sends. The top-level copies stay because they are
  what a human reads when deciding, and #347 holds on them.
- **The iri is compared with the deterministic body's iri, not with an iri looked up from the spec id.** The deterministic iri
  is the one for the spec the deterministic path chose, so the check is exact even if the catalogue ever maps one id to
  several iris. A lookup would need catalogue I/O inside a pure function, and would pick the first matching row
  (`findByAlias`, service-type-registry.ts:247-267).
- The iri is folded into `specification`, not a fifth field. `verification` keeps exactly five keys, and IC-MS admission
  treats the id and the iri as one identity (`intent_iri_specification_id_decision.md` §1, §7).
- **`specKey` is not compared**, at the top level (`specification.specKey`) or in the body (`requestBody.intentSpecification.specKey`),
  even though the allowlist keeps the body copy (`INTENT_SPECIFICATION_ALLOWED_KEYS`, IR:1921), the verdict binds it and
  `dispatchIntent` sends it. The security audit raised this (Low-1). The reasons for leaving it out:
  - it is not part of the identity IC-MS admission checks (the id and the iri, above);
  - whether IC-MS reads it at all can't be checked from this repo;
  - a strict comparison would add the same live-AI drift exposure as the iri (Risks), because the prompt asks the model to
    write it (`prompts/intent-resolution.md:70`, `:176`).

  Whether to compare it, or to normalise the body's copy from the catalogue, is decided in #391.

Alternatives:
- Compare only `intentSpecification.id`, not the iri. That leaves a body that names the right spec under another iri
  dispatch-ready. IC-MS would reject it at admission when `submit: true`, but accept it as a draft.
- A new `verification` key per copy. That is a schema change for no gating difference: the hold acts per field.

### D2. A missing copy is a difference (strict)

A body copy that is missing, empty or not a string, against a deterministic value, makes the field `contradicted`. This is the
rule #236 already applies to the top-level copy (`fieldState`, SUM:424-427).
- It fails closed. A body with no `intentSpecification` would otherwise be dispatch-ready as a `submit: false` draft that
  nothing downstream checks.
- The prompt makes all three copies mandatory (`prompts/intent-resolution.md:70-72`, template :165-208). So an AI answer
  that follows it is unaffected.

Alternative: lenient, so a missing copy is not compared. Rejected: it reopens the bypass for any AI body that drops the ids.

### D3. The display and the hold stay one comparison

The new copies go inside `compareReading`, which builds both the displayed `verification` and the hold
(`compareReadingForDispatch`). So `verification.specification`/`serviceType` read `contradicted` for a body-only
contradiction.
- It keeps #347 D5's guarantee that the two cannot disagree, and its invariant test
  (`intent-resolution-verification.test.ts:610-622`).
- It keeps `verification` honest. A `verified` specification over a body that names another one would mislead the human
  deciding.
- It extends what #236 already meant. Its comparison doc says the values "are identifiers, and the body that would be
  dispatched carries them as they are" (SUM:438-439), which assumed the body agrees with the top level.
- Shape, the five keys, the three values and presence are unchanged. The enum value `contradicted` gains no new meaning: "the
  deterministic reading contradicts what this result returns".

Alternative: compare the body only in the hold, and leave `verification` on the top level. Rejected. A held result would show
`verification` all `verified` beside `VERIFICATION_CONTRADICTED` naming the specification. It would also break the #347
requirement that the hold is "decided by the same field comparison that builds `verification`".

**Contract note for the human design gate.** This changes what the displayed field reports for some inputs, not its shape.
The design review (reviewer-terra, CR review of `be032332`) ruled that it **supersedes** the field mapping of the #236 decision
(Engram #992; `verify-ai-reading-per-field` spec :8-17). Under D3, a top-level match can read `contradicted` because of a body
copy alone.
- The alternative (body only in the hold) would supersede #347's requirement that the hold is decided by "the same field
  comparison that builds `verification`". So no option avoids a superseded decision.
- D3 is kept as the recommendation. The human design gate applies: the PR is taken to green CI and a terminal review, and
  stops with a `## Human decision needed` section. The question: should the displayed `verification` report the body copies
  (D3), or should only the hold?

### D4. No self-consistency hold without a deterministic value

When the deterministic path did not resolve, every copy is `unverified` (as today), and this change adds no hold. The reasons:
- No such result is dispatch-ready today (Context, Q4). Each one already carries a gating hold.
- Holding there would need a new gating condition and either a new reason or new text. `VERIFICATION_CONTRADICTED`'s fixed
  text says the deterministic reading contradicts the result, which would be false. That is a contract and security-model
  change, which the task puts behind the human design gate.
- The remaining exposure is an override of `LOCATION_NOT_GROUNDED` or `DOMAIN_AMBIGUITY_DIVERGENCE` that sends an AI body whose
  top level and body disagree. The human confirming it is shown the body in `confirmationBody`.

A follow-up issue records this for a human decision.

Alternatives:
- Hold with `VERIFICATION_CONTRADICTED`: its text would be false.
- Hold with a new reason: a contract change that the issue marks optional. It goes to the follow-up instead.

### D5. Where and how

- `DeterministicSnapshot` gains `expressionIri?: string`. `snapshotDeterministic` sets it from the deterministic result's
  `requestBody.expression.iri`, under the same "resolved and non-empty string" rule as `specId` and `serviceType`.
- `compareReading` reads the two body copies with defensive access: it checks that each step is a non-null, non-array object
  and reads nothing that is not a string. It combines per field:
  - `unverified` when the deterministic value is absent;
  - otherwise `contradicted` if any compared copy differs;
  - otherwise `verified`.
  
  The iri copy joins the specification only when the snapshot has an iri. It stays pure: no I/O, no logging, and it changes
  nothing.
- Nothing else changes. `buildVerification`, `compareReadingForDispatch`, `applyVerificationContradictions`,
  `verificationContradictionWarnings`, `DISPATCH_GATING_WARNING_REASONS`, `gatingWarningOffersOverride` and the messages all
  receive the new states through the same path.
- The shared unit harness `aiResolved()` gets a full body that matches its knowledge base:
  - spec `ispec-hss-001`;
  - iri `https://example.com/surgical` (`KB_SPEC`, harness:58-59);
  - service type `surgical-connectivity`.

  So the tests model an AI answer that follows the prompt. Tests that pin exact bodies are updated to the new default.

Alternatives:
- A separate gating check beside `compareReading`. Rejected for D3's reason.
- A check at ingress that rejects a body/top-level mismatch (`AI_PATH_FAILED`). That would fall back to the deterministic
  result silently and change the AI-path outcome for answers that are only held today. It is also a larger behaviour change.

## Risks / Trade-offs

- **[Live-AI iri drift.]** The prompt's success example carries `expressionIri`
  `https://mycsp.com.au/tio/hospital-surgical-slice/v1.0` (prompt:299). The knowledge base's catalogue iri for that spec uses
  a different host. A live model that copies the example host into `expression.iri` is now held, with no
  override. That could make live-AI integration tests that need a dispatch-ready create flaky.
  - Mitigation: those tests mostly retry through `resolveUntilDispatchReady` (`helpers/intent-resolution-shared.ts:152-190`,
    3 attempts).
  - The PR's CI run on the live-AI jobs is the check.
  - A follow-up issue aligns the prompt example (Non-Goal here). How often a model copies the example is not verified.
- **[iri is 1:1 only in today's data.]** → D1 compares with the deterministic body's iri, not a lookup. So two specs sharing
  an iri, or one spec under two iris, cannot produce a false `verified`.
- **[Unit test fallout from the strict rule.]** → D5 fixes the harness default body rather than relaxing the rule. Tests that
  pin exact bodies are updated in the same change. A targeted red run of the affected files gives the real list.
- **[A body-only contradiction reads the same as a top-level one in the warning text.]** → Intended. The text is fixed
  (#347 D4). The values are visible in `specification`, `constraints` and `requestBody`.
- **[More results held]**: every one has a body the deterministic reading contradicts. The warning tells the caller to re-send
  naming the specification and service type.
- **[A malformed id copy: an array, a number, null.]** Applies where the body's `intentSpecification`, `expression`, an id,
  the iri or the service type is malformed. → Defensive reads in `compareReading`: a malformed copy is a difference, so the
  result is held rather than ending in `INTERNAL_ERROR`. A scenario pins it.
- **[A body the merge cannot process (pre-existing, review CR-001).]**
  - The failure: earlier steps write into the AI body. An AI body whose `expression.expressionValue.context`, `constraints`
    or `constraints.location` is a truthy primitive makes them throw in strict mode, before the comparison runs:
    - `reconcileLocationValueFromRegex` (write at IR:1223), when a grounded deterministic location overrides;
    - `applyLocationSemanticsCorrection` (write at IR:2158);
    - `reconcilePreferencesFromRegex` (write at IR:1875), for a primitive `context`, when the domain declares
      `preferredAccessTechnology` aliases and the query names one. The second security audit found this case (Low-3).

    Line numbers are from after the #383 merge.
  - The handler's `catch` returns `INTERNAL_ERROR` with no `dispatch`, so it fails closed, as it does on `main` today. This
    change does not cause or widen it.
  - Not fixed here. Guarding those writes would let such a body continue. On an overridable path (`LOCATION_NOT_GROUNDED`)
    an override could then send a body with a malformed location, so the fix needs its own decision.
  - → A handler test pins "no dispatch, no token" for the `constraints` and `constraints.location` shapes. Follow-up #390
    tracks all three shapes, including the `context` case. `compareReading`'s defensive
    reads guarantee only that the comparison itself never throws.
  - Fixed by #390 at ingress: an answer with a level inside `expression` (`expressionValue`, `context`, `targets`,
    `constraints`, `constraints.location`, `preferences`) that is not an object is a failed AI path, so the comparison
    never sees it. That holds when the body also carries a malformed id copy: the AI path failed, so the scenario "No AI
    reading, no new warning" applies, not "A malformed id copy is held, not an error", as for a malformed id copy in an
    answer with no service type before #390. A body, `intentSpecification` or `expression` that is not an object is not
    checked there, and is still held by this comparison.
- **[Failure mode: the display step and the rule disagree.]** → One function, and the existing invariant test covers the new
  copies through the handler tables.

## Migration Plan

- No data migration and no configuration. The change deploys with the server image.
- Rollback is a revert. Results with a body-only contradiction become dispatch-ready again, and `verification` goes back to
  comparing the top level only. Verdicts signed before the rollback stay valid until their tokens expire.
- OpenSpec archive order: archive `verify-ai-reading-per-field` and `hold-on-contradicted-verification` (and, before them,
  `sign-dispatch-verdict-and-single-use-tokens`) before this change. Its MODIFIED deltas target requirements those changes add.
