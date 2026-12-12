## Context

See proposal.md, "Why". Line numbers are at `main` `7bd4de0b`. IR is `src/tools/intent-resolution.ts`, SUM is
`src/tools/intent-reasoning-summary.ts` and STR is `src/tools/service-type-registry.ts`. The facts below come from a read-only
research pass over the code, with a few runs of a throw-away prototype of this design in a scratch copy. Each was read in code
unless it says "run" or "not verified". The change builds on `close-contradicted-reading-gaps` (#378, #388, #391), which is on
`main` and not yet archived: read its design.md (D3, D4, D5) first.

**The decision (maintainer comment on #407).** It is settled; this design implements it and does not reopen it: "add a new,
distinct, non-overridable hold reason for an AI-path spec triple (specId, specKey, expressionIri) that matches no single
catalogue row, rather than reusing REQUEST_BODY_INCONSISTENT. It is an additive contract change, like #388's. Name it in the
OpenSpec change (for example SPEC_NOT_IN_CATALOGUE) and sign it into the verdict like the other service-owned holds."

**What checks the AI's specification identity today.**
- Ingress: a resolved, non-exempt AI answer needs a truthy `specification.specId` and `constraints.serviceType` (IR:984-990).
  Nothing checks `specKey` or the IRI, or that the three are related.
- The per-field verification (`compareReading`, SUM) compares every copy with the deterministic reading, but only where that
  reading has a value. `snapshot.specId` is undefined when the deterministic path found no specification (it asked for a
  location, or flagged a domain ambiguity, or failed, or resolved an operation that carries none).
- #388's `inconsistentBodyFields` (SUM:645) compares each body copy with the result's own top-level copy, keyed on the same
  undefined `snapshot.specId`. A pair agrees when both copies are the same non-empty string, so a wrong triple written the same
  in both places agrees.

**Eligibility.** `dispatchReadingSnapshot` (SUM:593) gives the snapshot only for an entity-resolution result whose AI path
resolved and that the gate treats as resolved, and `inconsistentBodyFieldsForDispatch` (SUM:663) uses it. A read, a destructive
operation or the authoring of a specification carries no reasoning block, so it is never checked: it sends no Intent body.

**Where the catalogue rows are today.**
- `intentRegexResolution` (IR:4400) runs up to four `searchKnowledgeBase` calls with `limit: 40` each (IR:4535-4542; the location query runs only when the request names a location), then
  `buildDomainContexts` (IR:3949-4004, called at IR:4555) groups the chunks by the name of their `uri`'s parent directory
  (`extractDomainKeyFromUri`, IR:3940) and builds one `MultiDomainResolver` per group (IR:3982-3983). Each resolver's
  `SpecCatalogueResolver` (STR:145) parses the identity table lines with one regex (STR:163; it is not anchored to a line, so a row may
  span lines and the adjacent chunks of one group), which yields `Specification { specId, specKey, iri, activeVersion? }` (STR:15-20).
- `SpecCatalogueResolver.getAllSpecs()` (STR:276) returns the parsed rows. `MultiDomainResolver` keeps its
  `SpecCatalogueResolver` private (STR:332) and exposes only a count (`getDiagnostics`, STR:396-401). So the rows are not
  reachable from outside today (research, Surprise 1).
- The chunks are fetched, parsed and grouped before domain selection (IR:4556). Domain selection failing or flagging an
  ambiguity is not an exit before the parse. So the rows exist on every exit after IR:4555: ambiguity, `LOCATION_NOT_PROVIDED`,
  `SPEC_NOT_FOUND`, no service type and `CONFIDENCE_TOO_LOW` (research 1a).
- The existing out-parameters (`accessTechAliasesRef`, `accessTechExclusionsRef`, `locationSemanticsRef`) are passed positionally
  from `doIntentResolution` (IR:3385-3390) and written after domain selection, from the selected context (IR:4558-4568).
  `selectDomainContext` matches only service words and specification patterns in the intent text, never the location, and it returns
  its best-scoring context even when it flags an ambiguity (IR:4236-4242). So those three are set on the ambiguity return and on
  `LOCATION_NOT_PROVIDED` too, and a catalogue written beside them would cover the same exits. What differs is the content: they come
  from the one selected context, and the catalogue must be the union over every domain (below). It is written right after
  `buildDomainContexts` so that it never depends on the selection (which is `null` when no domain matches at all).

**Exits with no rows.**
- `KB_UNAVAILABLE` (IR:4550-4552): no chunk at all. The regex result is `resolved: false`.
- The exits that return before any search, with `resolved: true` and no specification: `authorSpecDraft` (IR:4461-4468), a
  destructive operation (IR:4496-4498), and a read with a target id or `listIntents` (IR:4499-4506). Their snapshot has
  `resolved: true` and `specId` undefined.
- A search that throws rejects the whole resolution and ends in `INTERNAL_ERROR`; no AI answer reaches the hold.
- On the second group, an AI answer that is a create is eligible with no rows [run]. The merge's own non-overridable
  `OPERATION_DIVERGENCE` (a concrete deterministic operation against the AI's) already refuses override there, so dispatchability
  does not change; the result gains one more reason.

**The knowledge bases CI uses.**
- The location registry plus four domains (the `intent` and `ai-stub` KB, `tests/integration/tools/helpers/intent-resolution-shared.ts:95-121`)
  is 31 chunks; with five domains (the edge KB) it is 38 [run]. Both are under the limit of 40, so every search returns every
  chunk and the catalogue is complete.
- The `ai-stub` KB holds two rows that this change needs: `ispec-hss-001` / `hospital-surgical-slice-spec` /
  `https://ime.example.com.au/tio/hospital-surgical-slice/v1.0` and `ispec-lb-001` / `application-load-balancer-spec` /
  `https://ime.example.com.au/tio/application-load-balancer/v2.1`. It does not hold `mobile-connectivity`.
- Whether the live dev knowledge base is complete under the same limit is not verified.

**Dispatch side.** `dispatchIntent` enumerates no reasons. It reads the signed verdict's `withheld` and `noOverride` and maps each
refusing hold through `resendInstructionOf` (`src/tools/dispatch-intent.ts:380-420`). The verdict's holds are `string[]`
(`src/tools/dispatch-verdict.ts:35-36`). A new reason therefore needs no dispatch-side code, only its instruction in
`resendInstructionOf` (research 5).

## Goals / Non-Goals

**Goals:**
- No AI-path result whose specification id, key and IRI do not together form one catalogue row can be dispatched, with or
  without `override`, where the deterministic reading has no specification.
- The new hold fails closed: no display-step error drops it, no AI-written value forges or pre-empts it, no malformed shape makes
  the check throw, and a missing catalogue holds rather than passes.
- The contract stays additive: one reason, one verdict hold, no schema text.

**Non-Goals:**
- Reconciling or overwriting the AI's copies from the catalogue. The result keeps the AI's values; it is only held (as #347,
  #374 and #388).
- Comparing the request body's copies with the catalogue. #388 already holds a body copy that differs from the top level, so
  the two rules together cover the body that is signed and sent (D1).
- Changing `verification`. The specification stays `unverified` where only the AI resolved it.
- Domain-scoped knowledge base retrieval, the durable fix named at IR:4517-4534. This change adds no search and relies on the
  retrieval the deterministic path already does.
- A prompt change. No file under `prompts/` or `shared-prompts/` lists hold reasons (grep matched nothing), and
  `prompts/intent-resolution.md:305` already says "Never write a specification id, specKey or IRI that the knowledge base did not
  return" (#388 D6). Lines 72 and 276 make the id and IRI mandatory but not `specKey`; an answer that omits the top-level
  `specKey` is now held without override, which fails closed. The MCP output schema already types `specification.specKey` as a
  required string (IR:419-424).
- Any change to `dispatchIntent`'s code, the verdict format, the token format (#350's v3 token and v2 verdict) or an MCP or REST
  schema.

## Decisions

### D1. The rule: the top-level triple is one catalogue row (#407)

The rule:
- It applies to the results `inconsistentBodyFieldsForDispatch` accepts (SUM:593, :663) whose snapshot has no `specId`. The test
  is keyed on the field, not on `snapshot.resolved`, because some deterministic results resolve with no specification (the
  second group of exits in Context).
- The result's top-level `specification.specId`, `specification.specKey` and `specification.expressionIri` must equal one
  catalogue row's `specId`, `specKey` and `iri`, all three. Each comparison is `===` on a string: no trimming, no change of case.
  A missing, empty or non-string value, a non-object `specification`, and values from two rows are each a difference of the check
  (through the service, a missing or empty `specId` and a non-object `specification` are dropped at ingress first: see Risks).
- When no row matches, the handler pushes one warning, `{ code: 'VALIDATION_WARNING', reason: 'SPEC_NOT_IN_CATALOGUE',
  httpStatus: 200 }`.
- It is a new pure function in SUM, next to `inconsistentBodyFields`, with a dispatch wrapper that has the same eligibility. Like
  `compareReading` it does no I/O and no logging, reads both sides defensively (`valueAt`) and cannot throw.

**Why top-level only.** The body that is signed and sent is covered without comparing it:
- When a body copy differs from the top level, `REQUEST_BODY_INCONSISTENT` holds (#388 D3).
- When every body copy equals the top level, the top-level triple is the body's triple, so one check covers both.
- A result can carry both holds when its top level is off-catalogue and its body differs from it. The texts differ, and so do the
  facts they report.

**Why a both-resolved result is not checked.** `compareReading` already compares the id, the key and the IRI (top level and body)
with the deterministic reading, which is a catalogue row by construction (`SpecCatalogueResolver.findByAlias`). A triple that
differs from it is `VERIFICATION_CONTRADICTED`. One field is never held by two reasons (#388 D3).

**Why strict string equality.** It is #374's and #391's rule for the same values, and IC-MS authorises by the exact `specKey`
(ADR-021). A looser match (trimmed, case-folded, trailing slash on the IRI) would send a body IC-MS reads differently from the
catalogue.

**Why a new reason.** The maintainer's decision. `REQUEST_BODY_INCONSISTENT`'s text says the body does not carry what the result
returns, which is false for a body that matches its own top level. `VERIFICATION_CONTRADICTED`'s says the deterministic reading
contradicts the result, which is false where the deterministic path has no reading.

Alternatives:
- Reuse `REQUEST_BODY_INCONSISTENT`. Rejected by the decision, and its text would be false.
- Also compare the body copies with the catalogue. Rejected: it adds a second reason for the same result without a case the pair
  of rules leaves open, and it doubles the surface the tests must pin.
- Mark `verification.specification` `contradicted`. Rejected for #388 D3's reason: `contradicted` means the deterministic reading
  contradicts, and #374's scenario keeps an AI-only specification `unverified`.
- Reject the answer at ingress (`AI_PATH_FAILED`, fall back to the deterministic result). Rejected: it falls back silently, and
  it is a larger behaviour change (#374 D5's alternative).
- Run the check only where the result also carries a location hold. Rejected: it would leave the same body overridable under any
  other overridable hold (`DOMAIN_AMBIGUITY_DIVERGENCE`).

### D2. The rows are the deterministic path's own parse, for every domain

- `MultiDomainResolver` gets one accessor that returns the rows its `SpecCatalogueResolver` parsed (delegating to
  `getAllSpecs()`, STR:276). It adds no parse and changes no existing method.
- `intentRegexResolution` gets one more optional out-parameter, written right after `buildDomainContexts` (IR:4555) and before
  `selectDomainContext`, holding the union of the accessor's rows over all domain contexts. It is passed positionally like the
  others, after `accessTechExclusionsRef`.
- `doIntentResolution` creates the ref beside the others (IR:3383-3385), and copies `.current` into the new optional
  `ReasoningContext` field (SUM:141) once, right after it reads the regex result and before it branches. Only a resolved AI
  outcome makes a result eligible, so the branches that record `failed` or `unresolved` never use it.
- An absent or empty list means no row matches. The result is held. This is the issue's rule ("hold ... when no single row
  matches all three") and it fails closed.

**Why the union over all domains.** A mixed-row triple (the issue's example: spec A's id and IRI with spec B's `specKey`) spans
domains. The selected domain's rows alone would hold a correct triple of another domain, and on an ambiguity they would hold only the
best-scoring domain's rows although the deterministic path commits to none. Selection reads only the service words and the specification patterns of the intent,
so it picks a best match on the ambiguity return and before the location check, and is `null` only when no domain matches.

**Why the deterministic path's parse and not the AI's text.** The rows are evidence the service obtained itself, from the
knowledge base, by queries the AI cannot influence (they carry the received query, never the AI's output). Text the AI's own
tool-loop retrieved depends on the AI's queries.

**Why write it right after `buildDomainContexts`.** The existing out-parameters are written after domain selection and stay as
they are. The catalogue must be on every exit after the parse, the ambiguity return included (IR:4587), and domain selection
does not change it.

**The empty catalogue also holds where the deterministic path never searched.** On the exits listed in Context, an AI answer that
is an Intent create is eligible with no rows. The result then carries `SPEC_NOT_IN_CATALOGUE` beside the merge's non-overridable
`OPERATION_DIVERGENCE` (a read or a destructive operation read concretely, the AI's a create). Dispatchability does not change;
one reason is added. This is recorded as a decision, not left implicit:
- The message must stay true when no catalogue was loaded. "Does not match one entry of the specification catalogue" is true
  whether the catalogue was loaded or not. A message that said "the catalogue lists no such specification" would not be.
- Not holding there would leave the check passable by any answer the deterministic path happened to resolve without a
  specification. The hold is cheap and fails closed.

Alternatives:
- A dedicated catalogue query in the handler (one more `searchKnowledgeBase` with `uriFilter`). Rejected: one more call per
  request, a second failure mode, and a copy of the data that may differ from the one the deterministic path parsed.
- The selected domain's rows only. Rejected above.
- Pass the rows when they are absent as "not checked". Rejected: a `KB_UNAVAILABLE` result with an invented triple would then
  pass, which is the case the hold is for.
- Return the rows from `intentRegexResolution` by widening its return type. Rejected for the reason its own comment gives for the
  existing out-parameters: it has many early-return failure paths, none of which has rows to report.

### D3. The reason joins the sets, the wording and the instruction (#388 D3, D5 pattern)

- `SPEC_NOT_IN_CATALOGUE` joins `DISPATCH_GATING_WARNING_REASONS` (IR:1683-1694) and `SERVICE_OWNED_WARNING_REASONS` (SUM:199-230),
  not `POST_MERGE_WARNING_REASONS`. The AI's copy is dropped at ingress on every AI path, and the handler's push survives the
  strips.
- `gatingWarningOffersOverride` (IR:1510-1514) returns `false` for it. So the warning ends with the not-overridable closing
  sentence and `dispatchHoldsOf` signs it into `noOverride`.
- `resendInstructionOf` (IR:1486-1490) returns the specification instruction for it, 'Re-send the request naming the
  specification and service type you want.', as for the other two specification holds. The warning's closing sentence and
  `dispatchIntent`'s `HOLD_NOT_OVERRIDABLE` text then ask for the same thing.
- `ReadingChecks` (IR:5014-5017) gains a **required** boolean field. `verificationContradictionWarnings` (IR:5038-5075) pushes
  the warning after `REQUEST_BODY_INCONSISTENT` and before the operation hold, so the specification identity holds sit together.
  Its message is fixed: "The specification this result returns does not match one entry of the specification catalogue."
  followed by `withheldClosingSentence`. It contains no value and no text of the AI.
- `applyVerificationContradictions` (IR:5089-5105) computes the check beside the other two, from the reasoning context and the
  final result, never from `result.verification`. The existing info line names the reasons it added; it logs no compared value.
- The reason literal is written in IR in the form the drift guard scans
  (`code: 'VALIDATION_WARNING', reason: 'SPEC_NOT_IN_CATALOGUE'`). The guard
  (`tests/unit/tools/intent-resolution-service-owned-warning-reasons.test.ts`) fails on any reason literal in IR that is not in
  the service-owned set.
- `verification` is not touched.

**Why a required field on `ReadingChecks`.** It has one production caller (`applyVerificationContradictions`) and
`verificationContradictionWarnings` is exported. A required field means no caller can forget the check, which is the fail-closed
direction. The cost is seven test literals that stop compiling under `npm run typecheck:tests` (research 2): `intent-resolution-merge.test.ts`,
`intent-resolution-request-body-inconsistent.test.ts`, `intent-resolution-verification.test.ts` and
`intent-resolution-service-owned-warning-reasons.test.ts`; the coder updates them. An optional field would let a future caller
leave the hold out without a compile error.

**Shared types and other call sites.** `ReasoningContext` is written by `recordReasoningContext` (IR:3271) and by the location gate
(IR:5393-5396); neither touches the new field. `DISPATCH_GATING_WARNING_REASONS`, `SERVICE_OWNED_WARNING_REASONS` and
`resendInstructionOf` are read by `dispatchIntent`, `applyAiOnlyProvenanceWarning` (IR:3213, which runs inside the merge before
the handler's hold, so it is unaffected) and three scanner tests (Risks).

### D4. Contract (additive)

- There is one new `warnings[].reason` value and one new verdict hold string, `SPEC_NOT_IN_CATALOGUE`. `RESOLUTION_ERROR_SCHEMA.reason`
  is `z.string()` (IR:330-335), `DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA.reason` is `z.string().optional()`
  (`dispatch-intent.ts:161`), the verdict's holds are `string[]`, and `schema/openapi.json` and
  `catalogue/intent-operations.openapi.yaml` name no hold reason (research 6). No schema text changes, so this is additive, not
  breaking.
- The behaviour change, stated in the PR and the changelog fragment: some AI-only results that offered `override: true` now
  refuse it. Every result this can newly hold is already held (`LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED`,
  `DOMAIN_AMBIGUITY_DIVERGENCE` or an `OPERATION_DIVERGENCE`), so the visible change is the refused override, plus one more
  reason where the result was already non-overridable.
- Tokens and verdicts: the new hold is a string in the verdict's existing `withheld` and `noOverride` lists. #350's v3 token and
  v2 verdict formats do not change, and a verdict signed before this change stays valid until its token expires.

### D5. Human design gate: not applicable

Checked against AGENTS.md "Human design gate", condition by condition:
- It settles no question its issue leaves to a human: the maintainer decided the reason and its overridability (comment on #407).
  The reason's name is the maintainer's example.
- It breaks no published contract: no `RESOLVE_INTENT_TOOL_*_SCHEMA`, no `src/api/` shape, no `breaking` fragment (D4).
- It does not change the security model. It hardens a check inside it: a value the service already refuses to trust (an AI-written
  specification identity) is now verified against the catalogue. Who is authenticated, how tokens and signatures work and what is
  trusted do not change.
- It moves no ownership boundary: the check is in the MCP server's orchestration; IC-MS keeps authorising by `specKey`.
- It adds no runtime dependency and no data or storage migration.
- It supersedes no active Engram `architecture/*` decision and no OpenSpec design decision. It extends #388's rule (D3 of
  `close-contradicted-reading-gaps`) and Engram #1053's, to a case they left open.
- It makes no new major architecture decision that no spec asks for: the issue asks for exactly this check.

If the change cannot stay additive, the implementation stops at the gate with a `## Human decision needed` section in the PR.

## Risks / Trade-offs

- **[Partial knowledge base retrieval holds a correct triple.]** The rows are those of the top 40 chunks of each of up to four queries (the location query runs only when the request names a location).
  A catalogue chunk that does not rank there is missing, and an AI answer with that domain's correct triple is held without
  override (IR:4517-4534 records the same failure at `limit: 12`). → It fails closed. The CI knowledge bases are complete (31 and 38
  chunks, under 40). The durable fix is the domain-scoped retrieval that comment names, out of scope here. A follow-up issue is
  opened only if a miss is demonstrated on a real knowledge base (check for a duplicate first).
- **[Live-model drift in `specKey` or the IRI.]** A live model that writes a wrong or missing top-level `specKey` or IRI, on an
  AI-only create, is now held with no override. → The prompt already asks for the exact catalogue values (:70, :174-176, :299, :305),
  and #388 D6 tightened :305. The PR's live-AI CI jobs are the check, and the PR reports their outcome. How often a model alters
  a key is not verified.
- **[More overrides refused.]** Results that offered `override: true` and now refuse it: an AI-only result whose triple is no
  catalogue row. → Each is a result the service has evidence against (the catalogue it parsed holds no such row). The warning
  tells the caller what to re-send.
- **[A second reason on results already non-overridable.]** Where the deterministic path never searched the knowledge base, an AI
  create gets `SPEC_NOT_IN_CATALOGUE` beside the merge's `OPERATION_DIVERGENCE`. → Dispatchability does not change. The message is
  true when no catalogue was loaded (D2), and `resendInstructionOf` gives both instructions once.
- **[Unit fixture fallout, found by a prototype run.]** 29 of 63 candidate unit files' tests went red [run].
  - 24 use `installKb({ emptyPasses: 99 })` (the deterministic path gets no chunks, so no rows) with the harness's own correct
    triple: `intent-resolution-service-owned-warning-reasons.test.ts` (11), `intent-resolution-verification.test.ts` (6),
    `intent-resolution-request-body-inconsistent.test.ts` (4), `dispatch-intent-verdict-tokens.test.ts` (2) and
    `intent-resolution-submit-override-warning.test.ts` (1).
  - 2 use an AI-only triple that is not in the rows they mock (`intent-resolution-fail-closed-dispatch-gate.test.ts`, the two
    `createIntent` rows of the `test.each` near :207).
  - 3 are reason-set scanners: `intent-resolution-service-owned-warning-reasons.test.ts:105` (the exact service-owned set),
    `intent-resolution-divergence-gate.test.ts:543` (its scenarios must equal the gating set, with the per-reason maps near :604 and
    :607-612) and `intent-resolution-merge.test.ts:2124-2127` (`HOLD_ROWS` covers the gating set and has length 10).
  - → Tests whose subject is a hold keep their fixtures, and their expected reasons gain the new one in the same change. A
    control that expects an override to return `needs_confirmation` (the #388 probe's agreeing control, `dispatch-intent-verdict-tokens.test.ts`)
    must reach a loaded catalogue: it uses a locationless create intent, for which the deterministic path parses the catalogue
    and returns `LOCATION_NOT_PROVIDED`, instead of `emptyPasses`. The harness's second catalogue row (needed for a mixed row)
    is added to the shared harness. A targeted red run of the affected files gives the real list; the coder runs only those files.
- **[Failure mode: an AI answer written to avoid the check.]** → The check reads the top-level triple the result returns and
  compares it with rows the service parsed. The AI's copy of the reason is dropped at ingress, and the override mark is not
  involved (the hold is never marked). A body that disagrees with a correct top level is #388's.
- **[Failure mode: a malformed top level.]** → Defensive reads. A non-object `specification`, a missing key or a non-string value
  is a difference, held rather than `INTERNAL_ERROR`. Through the handler, a missing `specKey` or `expressionIri`, an empty or
  non-string one, and a truthy non-string `specId` reach the check and are held, and a scenario pins them. A non-object
  `specification`, and a missing or empty `specId`, never reach it: the AI path's ingress (`validateAIResolvedResult`,
  `!aiResult.specification?.specId`) drops those answers as `INCOMPLETE_AI_RESPONSE`, so those shapes are pinned at the pure function.
- **[Failure mode: a result carries the hold but the display step failed.]** → The check does not read `result.verification` and
  runs after the display step (#347 D5), so a failure there cannot drop it.
- **[Failure mode: the knowledge base holds a row it should not.]** → The rows are what the deterministic path's parse yields from
  every retrieved chunk, not only `spec-identity-catalogue.md`: `extractDomainKeyFromUri` groups each chunk by the name of its
  uri's parent directory (`global` for a one-segment uri), whatever that name is, and the rows of every group are used. So a
  document ingested under any directory, with text in the catalogue row shape (the pattern may span lines and the adjacent chunks of one group), contributes a row once its
  chunk is retrieved. The knowledge base is the service's evidence and the AI cannot write
  to it, so this does not reopen the AI-side gap; it is the same trust the deterministic path's own lookup places in those rows.
  Restricting the parse to the catalogue file would change deterministic resolution, which is out of scope. Write access to the
  knowledge base (`manageKnowledge` ingest) is therefore write access to the catalogue this hold trusts: a follow-up issue.
- **[Failure mode: data drift between the catalogue the service parsed and the one IC-MS holds.]** → Not detectable here: the rows
  are the knowledge base's. That the catalogue matches IC-MS is the knowledge base's concern, as for the deterministic path.

## Migration Plan

- No data migration and no configuration. The change deploys with the server image.
- Rollback is a revert. The gap reopens: an AI-only result whose triple is no catalogue row is overridable again. Verdicts signed
  before the rollback stay valid until their tokens expire, and a verdict that names `SPEC_NOT_IN_CATALOGUE` is still refused by
  the reverted `dispatchIntent` as an unknown reason that refuses override (it reads `noOverride` generically).
- OpenSpec archive order: archive `close-contradicted-reading-gaps` (and the changes it depends on: `verify-ai-reading-per-field`,
  `sign-dispatch-verdict-and-single-use-tokens`, `hold-on-contradicted-verification`, `compare-request-body-ids-in-verification`)
  before this change. Its MODIFIED deltas target requirements those changes add.
