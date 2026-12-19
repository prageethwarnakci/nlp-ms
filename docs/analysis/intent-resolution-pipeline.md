# Intent Resolution & Operation Classification Pipeline

Codebase-analysis task 12. Covers `resolveIntent` and `dispatchIntent`: how
natural language is parsed, classified against the operation catalogue, and
dispatched to IC-MS/ID-MS. Verified against source on 2026-07-14; updated
2026-07-20 for PRD #49 (concurrent AI+regex, regex fallback) and PRD #51
(`OPERATION_UNDETERMINED`); updated 2026-07-22 for PRD #58 (domain-aware
location-type disambiguation); updated 2026-11-29 for the OpenSpec change
`show-interpreted-query-and-reasoning-status` (the `reasoning`,
`interpretedQuery` and `interpretedQueryVerified` response fields, see
"Interpreted query and reasoning status" below); updated again 2026-11-29 for
the OpenSpec change `remove-text-echo-from-interpreted-guidance` (the
`guidance` that section describes is now fixed text); updated again 2026-11-29
for the OpenSpec change `warn-partial-deterministic-and-show-original-query`
(the `originalQuery` response field and the `DETERMINISTIC_PATH_PARTIAL`
warning, described in the same section, including how the service owns that
reason: an AI-written warning with it is dropped); updated again 2026-11-29 for
the OpenSpec change `drop-ai-forged-service-warning-reasons` (the same drop for
every warning reason the service computes itself, with the AI-written reasons
left alone, in the same section). Updated again 2026-12-01 for the OpenSpec change
`bound-ai-text-in-resolve-intent` (the text the AI and the AI provider write is
bounded before it reaches a caller or a log; see "The `AI_PATH_FAILED` message"
and "What the trust boundary covers" below). Updated again 2026-12-03 for issue
#307: the code citations were re-checked against the code on `main` at
`f79cf061`, the claims found wrong were corrected, and a citation names the
function, constant, type or prompt section it points at instead of a line
number, which drifted with every change. Updated again 2026-12-04 for the
OpenSpec change `verify-ai-reading-per-field` (issue #236): the `verification`
response field, a per-field check of the returned reading against the
deterministic one; see "The per-field verification" below. Updated again
2026-12-05 for the OpenSpec change `hold-on-contradicted-verification` (issue
#347): the same comparison now withholds dispatch for a contradicted
specification or service type (`VERIFICATION_CONTRADICTED`, which no override
lifts) and adds the non-gating `VERIFICATION_CONTRADICTED_ADVISORY` for a
contradicted operation or location; see "What a contradiction gates", in the
same section. Updated again 2026-12-05 for the OpenSpec change
`compare-request-body-ids-in-verification` (issue #374): `verification`, and so
the hold, now also compares the request body's copies of the specification id,
the specification IRI and the service type, so a result whose request body alone
names another specification or service type is held; see "The per-field
verification" below. Updated again 2026-12-05 for the OpenSpec change
`close-contradicted-reading-gaps` (issues #378, #388 and #391): a contradicted
operation now adds an `OPERATION_DIVERGENCE` that refuses an override on every
merge branch, so the advisory names only the location; a request body that does
not carry the specification or service type its own result returns, where the
deterministic reading has none, is held by the new `REQUEST_BODY_INCONSISTENT`;
and both `specKey` copies join the specification comparison. See "What a
contradiction gates" below. Updated again 2026-12-06 for the OpenSpec change
`hold-spec-identity-outside-catalogue` (issue #407): where the deterministic
reading has no specification, a result whose top-level specification id, key and
IRI are not together one row of the specification catalogue the deterministic
path parsed is held by the new `SPEC_NOT_IN_CATALOGUE`, which no override lifts.
See "What a contradiction gates" below. Updated again 2026-12-12 for the OpenSpec
change `hold-service-type-outside-spec-domain` (issue #430): where the
deterministic reading has no specification and the result's top-level specification
IS one catalogue row, a top-level service type that is not one of a domain that holds
that row is held by the new `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, which no override
lifts and which never sits beside `SPEC_NOT_IN_CATALOGUE`. See "What a contradiction
gates" below.

## Two-path resolution, concurrent since PRD #49

`doIntentResolution()` (`src/tools/intent-resolution.ts`) is the core of
`resolveIntent`. Every non-trivial intent goes through **two independent
classifiers**, run concurrently and then merged rather than one trusting the
other blindly:

1. **AI path**: a tool-loop (`nlpMs.ai.toolLoop`, max 8 iterations) driven by
   `prompts/intent-resolution.md`, with one tool available —
   `search_knowledge_base` (`kbSearchExecutor` → `searchKnowledgeBase()` in
   `manage-knowledge.ts`) — so the AI can pull domain-specific entity aliases,
   defaults, and spec identities from the KB before answering. The AI returns
   one combined JSON blob (`parseAIResponse`) containing both the
   entity-resolution result (location/serviceType/spec confidences,
   `requestBody`) **and** the operation classification in one shot — there is
   no separate AI call for "what operation is this."
2. **Regex path**: `intentRegexResolution()` — fully deterministic. It's the
   sole path when `nlpMs.ai` isn't initialized; otherwise (PRD #49,
   `Promise.allSettled` in `doIntentResolution`) it now runs **genuinely
   concurrently** with the AI tool-loop, not after it, since the two have no
   data dependency on each other.

If the AI promise rejects outright (provider outage/auth failure — the old
hard-fail case), PRD #49 no longer fails the whole request: the regex-only
result is returned instead, tagged with an `AI_PATH_FAILED` warning and
`resolution_path: 'regex-fallback'` on the audit-trail record, so a silent
credential outage is still visible to the caller rather than indistinguishable
from a normal request. The warning's message names what the provider reported,
bounded to 500 characters (see "The `AI_PATH_FAILED` message" below).
`resolution_path` is `'regex'` when AI was never
attempted, `'regex-fallback'` on this AI-rejection path, or `'both'` when both
settled and were merged — there is no `'ai'`-only value.

When both settle, `mergeAIandRegexResults()` (`intent-resolution.ts`)
combines them. Operation classification specifically:

- If AI omitted `operation` entirely (an incomplete model output, not a real
  disagreement), silently take regex's.
- If the two agree (the same operation, or two operations the catalogue gives
  the same `read` or `destructive` class: `operationsMatch` in
  `mergeAIandRegexResultsInner`), replace AI's whole `operation` object with
  regex's, its `confidence`, `reason`, `target` and `candidates` included —
  regex is authoritative for the operation, AI for the rest of the result.
- If they genuinely disagree, **AI's operation is returned as authoritative**,
  with an `OPERATION_DIVERGENCE` warning logged and attached — not a
  conservative candidate-surfacing choice.

**Note on dead code**: `operation-classifier.ts` also exports
`reconcileOperation()`/`chooseConservative()`, which implement a *different*,
more conservative merge policy (never write when either side reads
read/delete, never prefer `createIntent` over `submitExistingDraft`, surface
both as capped-confidence `candidates` on disagreement instead of picking
one). That policy is **not used by production `resolveIntent`** — grep
confirms its only callers are `tests/unit/tools/operation-reconcile.test.ts`
and the offline eval harness (`src/evaluation/run-operation-classification.ts`).
The "wrong operation has a larger blast radius than a wrong parameter" risk
(`operation-classifier.ts` header comment) that motivated it is real, but the
live merge path above does not currently implement that mitigation — worth
flagging as a gap, not assuming it's covered.

## IntentSpecification authoring bypasses the AI tool-loop entirely

`doIntentResolution()` checks `classifyOperation(intent).operation ===
'createSpecification'` *before* touching the AI path and routes straight to
`intentRegexResolution()`. Reason (from the source comment): the
`intent-resolution.md` prompt and `mergeAIandRegexResults()` are both built
around the *Intent* shape (location/serviceType/spec entity confidence) —
none of that applies to authoring a spec, and a dedicated spec-authoring AI
prompt is deliberately deferred (`spec-creation-nlp` tag, task 5, currently
`deferred` status — see `.taskmaster/docs/spec-creation-nlp-prd.txt`). Spec
authoring today is 100% regex/deterministic, no AI involvement.

**The activation of a spec draft (`authorSpecDraft`) is different: the AI can
still resolve it, and its body is the service's constant on every path.** The
deterministic path returns `buildSpecActivationBody()`, `{ "lifecycleStatus":
"ACTIVE" }` (the `authorSpecDraft` branch of `intentRegexResolution` in
`intent-resolution.ts`; `buildSpecActivationBody` in `spec-body-builder.ts`), before
any knowledge-base lookup. On a result both paths resolved the merge returns
the AI's object, and on an AI-only result the AI's object is the result, so the
AI's own `requestBody` (any record, not validated) used to be the body shown for
confirmation and signed into `dispatch.confirmationToken`. The strip of the other
operations could not be reused (neither allowlist has a slot for
`lifecycleStatus`, and a strip only deletes keys), and it was skipped on the
premise that the body is a constant. Observed on unmodified code with scripted AI
answers and the real deterministic path, with the AI's `constraints.locationId`
left empty (so no grounding warning held the result): `{ lifecycleStatus:
'ACTIVE', extra: 'x' }`, `{ lifecycleStatus: 'RETIRED' }`, `{}` and no body were
each signed as written with `dispatch.ready: true`. `handleResolveIntentTool` now
writes the constant over the body of any result that names `authorSpecDraft`
(`applySpecActivationBody` in `intent-resolution.ts`, called by `handleResolveIntentTool`, before
the token is signed), so the body is `{ "lifecycleStatus": "ACTIVE" }` whichever
path produced the result; an unresolved result that has no body is left without
one. The call is placed after `applySubmitOverrideWarning` on purpose: that warning
reads a boolean `requestBody.submit`, which on an AI-only activation can only be
the AI's, so replacing the body earlier would drop `NL_DRAFT_OVERRIDDEN`. Dispatch
decisions, warnings and schemas are unchanged. Whether ID-MS itself
rejects an extra key or another status on `PATCH
/intentSpecification/draft/{draftId}` is not examined: nothing in this repository
says. OpenSpec `own-spec-activation-body-in-resolve-intent` (issue #256) has the
option comparison.

## Operation catalogue: 16 in-scope, 9 named by the classifier

`catalogue/intent-operations.openapi.yaml` marks **16 operations**
`x-in-scope: true` — every operation it defines. The deterministic classifier
names 9 of them:

- `classifyOperation()` (deterministic, `operation-classifier.ts`) has
  exhaustive branches for exactly: `createIntent`, `submitExistingDraft`,
  `createSpecification`, `authorSpecDraft`, `getIntent`, `listIntents`,
  `deleteIntent`, plus the `unknown` sentinel, and the two report reads,
  `listIntentReports` ("show reports for intent int-1") and `getIntentReport`
  ("show report rep-2 of intent int-1"), added by issue #328; the report
  branch needs a read verb, so "reports for intent int-1" alone is `unknown`.
- The AI prompt is written for the first 7: `prompts/intent-resolution.md`
  ("Step 2.5: Classify Operation" → "Output in Result") enumerates the
  7-operation set as the values the model is told it may return for
  `operation`. The prompt is the only limit: the code keeps any catalogued
  name the AI writes (see below).

A delete the deterministic classifier cannot map to `deleteIntent` is not forced onto it (OpenSpec change
`refuse-undeletable-deletes-and-keep-id-case`, issue #343). A delete that names a report or a specification (no operation the
classifier names deletes either) comes back as the `unknown` sentinel with `reason: "unsupported"`, confidence 0, no target and a
`confidenceReason` that names what was asked (`isUnsupportedRequest`). `doIntentResolution` sends such a request through the
deterministic path only, before the AI and no-AI branches, and `intentRegexResolution` returns it as a refinement whose `guidance`
is that reason. Before #343, "delete report rep-2 of intent int-1" was `deleteIntent` of `int-1` at confidence 1. Every id the
classifier extracts keeps the case the user typed: it is read from the text as received, not from its lowercased copy.

The other 7 catalogued, in-scope operations — `replaceIntent`,
`listSpecifications`, `getSpecification`, `retireSpecification`, `getDraft`,
`replaceDraft`, `deleteDraft` — are **never named by the deterministic
classifier**. `operation-classifier.ts`'s type comment explains why: they were
reachable only via the `manageIntent`/`manageIntentSpecification` tools
(direct, non-NLP-classified operations), which were removed 2026-07-13 (see
`docs/analysis/architectural-map.md`). The catalogue entries were kept "as
documentation of the full IC-MS/ID-MS surface".

That does not make them unreachable from `resolveIntent`. The AI answer is not
limited to the prompt's list: an `operation` name is kept when the catalogue
knows it (`isValidOperation`; any other name becomes `unknown`), so an AI
answer that names one of the 7 is carried through the merge, the gates and
`dispatchIntent` like any other. `tests/integration/tools/ai-stub-resolve-intent.test.ts`
sends AI-named `replaceIntent`, `replaceDraft`, `retireSpecification` and
`deleteDraft` answers through `resolveIntent`. The deterministic reading never
names these operations, so it can never corroborate such a result
(`aiOnlyResultIsCorroborated` needs the same operation on both sides). When the
deterministic path did not resolve the request, the AI-only gates apply to it;
when it resolved another operation (for example "show spec ispec-1" reads as
`getIntent`), the divergence gates apply instead (`OPERATION_DIVERGENCE`,
issue #378). An AI-named `replaceDraft` whose draft id the
request does not type after the word `draft` is held with
`AI_ONLY_UNCORROBORATED`, which no override lifts
(`applyAiChosenReplaceDraftHold`, issue #403). Not measured: how often a live
model names one of the 7 when the prompt lists the other operations. So "no
path can ever select them" is not true; what is true is that nothing
deterministic reaches them, and the catalogue metadata overstates what a
plain-language request dispatches. Worth flagging for a follow-up: either flip
these 7 back to `x-in-scope: false` or accept that the catalogue intentionally
documents more than the deterministic path can name.

## A second, unused AI classifier module

`src/tools/operation-classifier-ai.ts` (`classifyOperationAI()`) is a
separate, single-shot, KB-free AI classifier built around its own prompt
(`prompts/operation-classification.md`). It is fully implemented, exported,
and exercised by `src/evaluation/run-operation-classification.ts` (the
offline eval harness against `src/evaluation/datasets/operation-classification.jsonl`,
checked into the repo — distinct from the *generated*, gitignored
`eval/datasets/*.jsonl` used by other evaluators)
— but it is **never called from `intent-resolution.ts`** or any other
production code path (confirmed by grep: the only hit in
`intent-resolution.ts` is a comment referencing its *contract*, not a call
site). Production operation classification comes entirely from the combined
`intent-resolution.md` prompt's `operation` field, not this module. This
isn't a bug — the two prompts/paths appear to be deliberately decoupled so
the eval harness can score operation-classification-in-isolation against a
fixed dataset without KB variance — but it means "how good is operation
classification" evals and "how good is resolveIntent's actual classification"
are measuring two different code paths that happen to encode the same
7-operation policy independently in two prompt files
(`operation-classification.md` and `intent-resolution.md`). A prompt-copy
drift between the two would not be caught by either test suite alone.

## Dispatch gating (`handleResolveIntentTool` → `dispatchIntent`)

After entity/operation resolution and location-gate reconciliation, `resolveIntent`
decides dispatch readiness through an ordered set of gates
(`handleResolveIntentTool`, `intent-resolution.ts`):

1. **Ambiguous operation** (`operation.candidates` present) → `dispatch.ready
   = false`, `ambiguous = true`, guidance listing the candidates.
2. **PRD #51 — operation undetermined**: `operation.operation === 'unknown'`
   (a bare service-type noun with no verb, `classifyOperation`'s `unknown`
   sentinel) and `refinementNeeded` isn't already set by an earlier,
   more-specific guard (e.g. missing/too-short intent) → `renegotiationReason
   = 'OPERATION_UNDETERMINED'`, guidance asking for an explicit action
   ("create", "delete", "show"). Distinct from #1: there's no competing
   candidate set to choose between, just no verb to classify at all —
   previously this silently guessed `createIntent` instead of asking.
3. **Renegotiation — no draft ID** for `submitExistingDraft`/`authorSpecDraft`
   → `renegotiationNeeded = true`, `renegotiationReason =
   'TARGET_DRAFT_REQUIRED'`. Its "please provide the draft ID" sentence is not
   written over a sentence the service already put on a result blocked for
   refinement (`refinementNeeded` or `ambiguous`), such as the domain-ambiguity
   sentence (issue #294); the reason and `dispatch` are set either way.
4. **Renegotiation — no target ID** for any in-scope, explicitly-stated
   (`reason: 'defined'`) read/destructive op that `requiresTarget` per the
   catalogue but whose target names no id under any key the dispatcher reads (`targetIdOf`: `id`, `draftId`, `intentId`, `specId`; `id` since issue #295) →
   `renegotiationReason = 'TARGET_ID_REQUIRED'` (the `TARGET_ID_REQUIRED` branch of `handleResolveIntentTool`, `intent-resolution.ts`).
   Its id sentence follows the same rule as #3 on a blocked result (issue #294).
   (Deliberately does **not** check `gatedResult.resolved` — this gate only
   asks for a missing id, and it never makes a result ready by itself: gate #6
   below requires `resolved` for every class. Its scope and class come from
   the catalogue entry of the operation, not from the `inScope` and
   `operationClass` labels the result carries (OpenSpec
   `own-ai-claimed-fields-in-resolve-intent`, D4); `reason: 'defined'` is
   still the result's own.)
5. **PRD #57 — AI/regex divergence (or PRD #64's ungrounded-resolution
   extension)**: `gatedResult.warnings` contains any reason in
   `DISPATCH_GATING_WARNING_REASONS` (`intent-resolution.ts`, checked by
   `hasGatingWarning` in `evaluateDispatchGate`) →
   `dispatch.ready = false`, no confirmation token — mirrors gate #2's
   override/`needs_confirmation` pattern rather than a new UX shape. See the
   dedicated sections below for what's actually in that set and why.
6. **Otherwise**, `evaluateDispatchGate` (`intent-resolution.ts`, called by
   `handleResolveIntentTool`) decides, for **every** class, `read` and `destructive`
   included. A result is dispatchable only when its operation is in scope and
   explicitly defined (`reason: 'defined'`), where "in scope" must be true both
   for the `inScope` the result carries (a label the AI writes, so it can only
   withhold) and for the catalogue's `x-in-scope` of the named operation
   (OpenSpec `catalogue-decides-remaining-label-checks`, issue #304); the operation is in the operation
   catalogue with a safety class of `create`, `conditional`, `read` or
   `destructive` (an uncatalogued operation, the `unknown` sentinel included,
   never is); the result is `resolved`, not `refinementNeeded` and not
   `ambiguous`; the `operationClass` the result carries equals the catalogue's
   class (a disagreeing label is withheld, so the gate can only withhold); and
   no gating warning (#5) is present. The class that decides the gate, and the
   read-versus-token branch, is the catalogue's, never the label (the AI writes
   the label). Reads get `dispatch.ready = true` with **no confirmation
   token** (never mutate); everything else gets a confirmation token signed
   over the exact request body via `signConfirmation()`
   (`confirmation-tokens.ts`) — `HMAC-SHA256(JSON(body) + DISPATCH_TOKEN_SECRET)`,
   stateless, no TTL, constant-time verified. Before the change
   `fail-closed-dispatch-gate-on-unresolved-result`, only `create`/`conditional`
   required `resolved`, and the class was the label; an unresolved result keeps
   the AI's complete `operation` object through the merge (the both-failed
   branch and the ambiguity hard block of `mergeAIandRegexResultsInner`), so a read or
   destructive one came back ready, with a token for the destructive case,
   beside `resolved: false`. A withheld decision on the three new grounds is
   logged once (`Dispatch withheld by the fail-closed gate`, in
   `handleResolveIntentTool`) with
   the request id, a fixed reason (`RESULT_NOT_SETTLED`,
   `OPERATION_CLASS_MISMATCH` or `OPERATION_NOT_CATALOGUED`), the catalogue
   class and three flags, and no text from the query or the AI.

Per an explicit 2026-07-11 policy comment in the same function: NLP may
dispatch *every* non-`/hub` IC-MS/ID-MS operation the catalogue marks
in-scope, not just Phase-1 writes — fine-grained per-caller authorization is
deferred to a future access-control layer. (In practice the deterministic path names
9 of the 16 operations, and an AI-named one of the other 7 goes through the same gates,
per the previous section.)

### What the fail-closed gate leaves open

The gate closes the shape "an unresolved, refinement-needing or ambiguous result
is ready". It does not close these (recorded in the archived change's `design.md`,
`openspec/changes/archive/2026-11-30-fail-closed-dispatch-gate-on-unresolved-result/`,
as open questions and follow-ups, not fixed there):

- **`override:true` (closed by the change `sign-dispatch-verdict-and-single-use-tokens`,
  issue #237 Phase 2).** `dispatchIntent` used to accept a not-ready result with
  `override:true` unless the operation's confidence was 0.0 or it had candidates, and it
  could not tell why `ready` was false. `handleResolveIntentTool` now signs a dispatch
  verdict (`signDispatchVerdict`, `dispatch-verdict.ts`) into `dispatch.verdict` after the
  gate: readiness, every hold (`dispatchHoldsOf`) and the holds that refuse an override,
  bound to the operation, the target ids and a digest of the request body, with an issue
  time. `handleDispatchIntentToolInner` reads readiness and holds only from a verdict that
  verifies (`readDispatchVerdict`), and accepts an override only when no hold refuses one.
  One rule, `gatingWarningOffersOverride`, decides both whether a gating warning's text
  offers `override:true` and whether the override is accepted. An inferred operation stays
  overridable; an unresolved, refinement-needing or ambiguous result, a structural hold,
  `AI_ONLY_UNCORROBORATED` and an `OPERATION_DIVERGENCE` against a concrete deterministic
  operation do not. Confirmation tokens now expire (`confirmationLifetimeMs`, 15 minutes by
  default) and are spent once (`spendConfirmationAndVerdict`, in the spent-nonce store: the
  `spent_nonces` table when Postgres is configured, process memory otherwise, issue #350). An accepted
  override is still recorded in the audit row and a `warn` log line: see "What an accepted
  override leaves behind" below.
- **Token versus target (closed by the change `dispatch-bind-request-to-signed-body`).**
  The token used to be verified against the `dispatch.confirmationBody` the caller
  posts back while the HTTP request was built from the posted `operation.target`,
  `requestBody` and operation name, and nothing compared the two, so a token for
  one target could be aimed at another. The request is now built from the verified
  body; see the `dispatchIntent` paragraph below (the change is archived at
  `openspec/changes/archive/2026-11-30-dispatch-bind-request-to-signed-body/`). A
  confirmation binds a confirmation to the request, not a caller to a policy: an override
  the verdict allows (above) still yields a token for the request the caller posted.
- **`TARGET_ID_REQUIRED` keyed on the label (closed by the change
  `own-ai-claimed-fields-in-resolve-intent`).** The renegotiation now takes the
  operation's scope and class from the catalogue, not from the result's labels
  (the `TARGET_ID_REQUIRED` branch of `handleResolveIntentTool`); see gate #4 above.

(A resolved AI-only read or destructive result, which this list used to name, is no
longer open: the AI-only hold now exempts such a result only when the deterministic
classification corroborates it. See the next section.)

### What the AI-only hold exempts

A result that only the AI path resolved (the deterministic path did not resolve it)
carries `AI_ONLY_UNCORROBORATED`, one of the gating warnings of gate #5, unless it is
exempt. The decision is `applyAiOnlyProvenanceWarning`
(`intent-resolution.ts`), the last step of `mergeAIandRegexResults`. It skips a result that
already carries a gating warning (`aiOnlyHoldIsDue`), with two exceptions on a domain ambiguity:
since issue #408 (OpenSpec change `hold-ai-destructive-on-domain-ambiguity`) and since issue #471
(OpenSpec change `hold-ai-invented-id-on-domain-ambiguity`). When the deterministic path
flagged a domain ambiguity and the AI chose the operation, the overridable
`DOMAIN_AMBIGUITY_DIVERGENCE` does not stand in for the hold if the operation's catalogue class is
`destructive` (`deleteIntent`, `retireSpecification`, `deleteDraft`), or is `conditional`
(`replaceIntent`, `submitExistingDraft`, `replaceDraft`, `authorSpecDraft`) and the result carries a
target id (`id`, `draftId`, `intentId` or `specId`) that the request does not carry. An id is the request's
only when its value equals, exactly and in full (case-sensitive), an id of the deterministic reading: a target id of
`regexResult.operation` (what the classification extracted) or an id that `extractTypedTargetIds`
(`operation-classifier.ts`: the classifier's own `extractIdAfter` rules, at every occurrence, after the nouns
`intent`, `draft`, `spec` and `specification`) reads from the request text. The text is needed because the classifier
never names `replaceIntent` or `replaceDraft`, so it extracts no id for them. No AI-written field decides it (Engram #2751),
and a value that is not a string is never typed. Such a result, with no
corroborating deterministic operation, carries both warnings, `dispatchHoldsOf` signs
`AI_ONLY_UNCORROBORATED` into `noOverride`, and `dispatchIntent` refuses `override:true`.
A create or a read on the domain-ambiguity result, and a conditional operation whose ids the user typed, keep the overridable
warnings they had (`DOMAIN_AMBIGUITY_DIVERGENCE`, and `LOCATION_NOT_GROUNDED` on a create whose location is not grounded) and get no
`AI_ONLY_UNCORROBORATED`; a conditional operation that carries no id is withheld by `TARGET_ID_REQUIRED`, which no override lifts.
On a domain ambiguity the hold's message is `domainAmbiguityHoldMessage`'s (what is unclear: the competing services as
`formatContestedServices` names them, the AI's target when it is not the request's, bounded by `boundAiText`, then one
instruction that names what to send, passed to `withheldClosingSentence`); `dispatchIntent`'s refusal still gives the generic
`resendInstructionOf` text. The both-resolved merge's `OPERATION_DIVERGENCE` against a deterministic `unknown` is unchanged. Before the change `ai-only-hold-requires-matching-operation` (archived at
`openspec/changes/archive/2026-11-30-ai-only-hold-requires-matching-operation/`) the
exemption compared the two `operationClass` labels only: a result whose label and the
deterministic classification's label were each `read` or `destructive` was exempt, so
a read classification and a destructive one counted as the same thing, the label
(a field of the AI's JSON) decided, and an id the AI wrote passed
`TARGET_ID_REQUIRED` (which only checks that an id is present). Now the exemption
applies only when the deterministic classification of the request genuinely
corroborates the result (`aiOnlyResultIsCorroborated`):

- both operations are in the operation catalogue with a safety class of `read` or
  `destructive` (the class is the catalogue's class of the named operation), and the
  `operationClass` label each carries equals it, so a label the catalogue does not
  confirm is never trusted and can only deny;
- the two operation names are equal, so a read never corroborates a destructive
  operation, nor the reverse, and `getIntent` does not corroborate `listIntents`;
- every target id the AI carries (under `id`, `draftId`, `intentId` or `specId`, the
  keys `dispatchOperation` reads a target id from, `targetIdOf` in `operation-dispatcher.ts`)
  equals the id the deterministic classification extracted under the same key. An id
  carried when none was extracted, or a different one, is uncorroborated.

Otherwise the hold fires as it always did: the warning, its gating and its log line
are unchanged, except that the two classes in the log line are the catalogue's (or
`absent`), never the label the AI wrote. Its message changed in one respect only: it
no longer tells the caller to use `override:true`. It ends ` Dispatch is withheld.
Re-send the request with an explicit operation and, for an existing resource, its id.`
(`withheldClosingSentence` with `resendInstructionOf` in `intent-resolution.ts`, called by `applyAiOnlyProvenanceWarning`),
because for this hold "the service cannot tell this is what the user asked for", and
a human has nothing concrete to confirm. The text is not a control: see "What an
accepted override leaves behind" below.

Which requests can reach the decision. The deterministic path resolves every
`destructive` classification and every `read` that carries an id or is a list
(the read/destructive early return of `intentRegexResolution` in `intent-resolution.ts`),
so the only read or destructive classification that is both present and unresolved is a
`getIntent` with no id: a read verb with none of the plural or "my" words and no id-like
token (the read branch of `classifyOperation` in `operation-classifier.ts`; ids are
extracted only when the token has a digit, a known id prefix or the start of a UUID,
`extractIdAfter`). In every real case, therefore, the deterministic
classification extracted no id, and an id on the AI's operation is held. What stays
exempt is the same operation with no id on either side (stopped from dispatching by
`TARGET_ID_REQUIRED`, as before). Two consequences are deliberate: a request the
classifier reads as `getIntent` that the AI answers as `listIntents` is now held (it
was exempt). Since issue #378 (design D1 of `close-contradicted-reading-gaps`) it
also carries an unmarked `OPERATION_DIVERGENCE`: that rule is strict equality with the
classifier's concrete operation, whatever the class, so an AI-only `listIntents` or
`deleteIntent` against a classifier `getIntent` carries both warnings.
`AI_ONLY_UNCORROBORATED` already refused override, so readiness is unchanged (pinned
by `tests/unit/tools/intent-resolution-ai-only-hold-operation-match.test.ts`). An
AI-only `createIntent` labelled `read` or `destructive` carries the
warning (before, the final gate's class-mismatch check withheld it without the
warning). Since issue #237 Phase 2 a held result can no longer be dispatched with
`override:true`: the signed verdict marks `AI_ONLY_UNCORROBORATED` as a hold that refuses
one (the first item of the list above). The AI-only branch keeps an AI target the deterministic path did
not extract; the both-resolved merge replaces the AI's operation, target included, with
the deterministic one when the operations match (`operationsMatch` in
`mergeAIandRegexResultsInner`).

`dispatchIntent` (`dispatch-intent.ts`) is pure orchestration. For a write it
verifies the confirmation token (never trusting the caller's token blindly: even
the `override` bootstrap path signs its own token rather than forwarding an
unverified one, per an explicit historical-bug comment in the source) against the
confirmation body in the form the signature covers: the parse of the JSON text
that was signed (`canonicalConfirmationBody`, `operation-dispatcher.ts`; a
`null` member, which the signature drops, is not in it) (`verifyConfirmation` in
`handleDispatchIntentToolInner`, `dispatch-intent.ts`).
It then requires the posted operation, target and request body to describe the
same request: the confirmation body rebuilt from them must equal the signed one,
ignoring object key order and `null` members, which the signature does not see
(`differingConfirmationParts`, `operation-dispatcher.ts`, called by `handleDispatchIntentToolInner`).
A difference is `rejected` with `CONFIRMATION_MISMATCH`, a message that names only
which of `method`, `path`, `operation`, `requestBody` and `target` differ, never a
value, and no HTTP call. The request is built through `dispatchOperation()` from
the signed operation, target and request body, not the posted ones
(the `dispatchOperation` call in `handleDispatchIntentToolInner`), and checked against
the signed body's method, path and body once more before it is sent
(`differingRequestParts`, `operation-dispatcher.ts`, called by
`handleDispatchIntentToolInner`). The signed path and the dispatched path come from
one builder (`targetIdOf`, `pathIds` and `fillPath`, `operation-dispatcher.ts`): the first of `id`, `draftId`, `intentId`,
`specId` the target carries fills a path's one `{id}` or `{draftId}`. A report read's path names the intent as `{intentId}`,
and there each placeholder takes the target key of its own name: `{intentId}` the `intentId`, `{id}` the report id under
`id` (OpenSpec change `dispatch-fail-closed-and-report-reads`, issue #328). `fillPath` encodes
the id with `encodeURIComponent`, so it fills exactly one path segment; every id
the resolver writes is made of unreserved characters and fills the path as it
is. An id no encoding makes one segment (a value that is not a string, `.`, `..`,
a string with an unpaired surrogate) is refused before any confirmation body is
built, signed or verified: `dispatchIntent` (`handleDispatchIntentToolInner`,
`dispatch-intent.ts`) and `dispatchOperation` return `needs_renegotiation` with
`INVALID_TARGET_ID` and no request (`targetIdPathProblem`, `operation-dispatcher.ts`; OpenSpec change
`encode-target-ids-in-dispatch-path`, issue #276). The HTTP client's own check on a
write's path (`executeConditionalRequest`) accepts exactly the segment `fillPath`
writes (`isTargetIdPathSegment`), so nothing that passed the check above is refused
there after the token was issued. A path with a placeholder the dispatcher does not fill
is refused with `UNSUPPORTED_OPERATION` (no catalogue path has one since #328), and an
operation whose path takes an id the target does not name with `MISSING_TARGET_ID`, once,
in `dispatchOperation` (`targetIdMissing`); neither sends a request (OpenSpec changes
`close-dispatch-target-id-gaps`, issue #284, and `dispatch-fail-closed-and-report-reads`).
The service that receives the request, its base URL and its bearer token come from the catalogue
entry of the operation, not from the `service` the posted result carries
(`isIdMs` and `serviceBaseUrl` in `handleDispatchIntentToolInner`, `dispatch-intent.ts`). A
service with no base URL fails closed: `BASE_URL_NOT_CONFIGURED`, after the checks of the
posted input and before anything is built or sent (issue #328; there is no
`localhost:3000` default any more). The dispatch
audit row's `target_service` records that catalogue service (`handleDispatchIntentTool`). What is not signed is not caller input: `Content-Type`
follows the method, `Authorization` and the base URL are server configuration,
`If-Match` is fetched from the resource at execution time, and no catalogue path
has a query string. A read signs nothing, so there is nothing to bind: it is the
GET of the posted operation, with no token. A dry-run sends nothing and previews
the posted request, and answers `status: "dry_run"` for every class, a read
included (`dispatchRead`, `operation-dispatcher.ts`; a dry-run read used to
answer `dispatched` and be audited as such, issue #285). The `request` the tool returns, whether a `needs_confirmation`
preview, a dry run or the request of an executed dispatch, never carries an
`Authorization` header: the service bearer token is on the request that is sent,
and `handleDispatchIntentTool` returns a copy of it without that header
(`redactRequestForCaller`, `operation-dispatcher.ts`, called at the one exit of
`handleDispatchIntentTool`, `dispatch-intent.ts`).
Method, path, body and `Content-Type` are unchanged. Execution is
`executeConditionalRequest()` (ETag read-then-write, keyed on the catalogue's
`ifMatch` flag, **not** `operationClass`, since `deleteIntent` is `destructive`
but still requires `If-Match`) or `executeRequest()`
(`src/clients/intent-management-client.ts`). No retries —
"caller decides retry for 5xx" (design doc §8, quoted in the file header). The
token has no expiry, so binding does not make it single-use.

### What an accepted override leaves behind (issue #237, Phase 1)

Before the OpenSpec change `audit-accepted-dispatch-overrides`, an accepted
`override:true` left no trace: only a rejection was logged, and the `dispatches` audit
row did not say that an override was set, what `dispatch.ready` the caller posted, or
which target or path the request named. Now `handleDispatchIntentTool` writes five more
nullable columns on every `dispatchIntent` call (migration
`003_add_dispatch_override_audit.sql`: no default, no index), and
`GET /api/v1/nlp/audit/dispatches` and the dispatches of
`GET /api/v1/nlp/audit/resolutions/:requestId` return them as raw snake_case fields.
No parameter, filter or response schema changed, and no filter selects on them.

| Column | Type | Value |
|---|---|---|
| `override_accepted` | `BOOLEAN` | `true` when the caller posted `override:true` and it passed the checks that reject an unresolvable (confidence 0 or missing) or ambiguous (non-empty candidates) operation and, since issue #237 Phase 2, the dispatch verdict's check (a valid verdict, and no hold that refuses an override); `false` otherwise, a rejected override included; `NULL` only for a row written before the migration |
| `posted_dispatch_ready` | `BOOLEAN` | the `dispatch.ready` the caller posted, read by truthiness; `NULL` when none was posted |
| `target_id` | `TEXT` | the id the posted operation's target names (the first of `id`, `draftId`, `intentId`, `specId`, through the same `targetIdOf` that fills the path), as posted but cut to its first 128 characters (`postedTargetId` and `MAX_POSTED_TARGET_ID_LENGTH`, `dispatch-intent.ts`; issue #284), and each NUL character is stored as U+FFFD |
| `request_path` | `TEXT` | the path of the request that was built or sent, for a confirmed write from the signed body; `NULL` when no request was built (a rejection, or an error before one) or when the built path is not a string; caller-asserted on a `needs_confirmation` row whose result was posted with `dispatch.ready: true` (see below); each NUL character is stored as U+FFFD; at most 1280 characters, a longer path cut to its first 1280 and never otherwise changed (issue #295; the `Executing dispatch request` log entry carries the same bound) |
| `operation_class_mismatch` | `JSONB` | an object with the keys `supplied` and `catalogue` when the `operationClass` the caller supplied differs from the operation catalogue's class; `supplied` is a recognised class, `invalid` or `absent`, never the raw label; `NULL` when the two agree, the operation is not in the catalogue, or no result was posted; recorded on every row |

`override_accepted` says the override gate was passed, not that the override changed the
outcome: an override on a result that was already ready is recorded as accepted too, so
`posted_dispatch_ready` tells the two apart, and the "overrides that mattered" are the
rows with `override_accepted` and `posted_dispatch_ready IS NOT TRUE`. `NULL` in
`override_accepted` means "not recorded", never "no override". `posted_dispatch_ready`
and `target_id` describe the posted input, so a call rejected before the override checks
carries them too. So does `operation_class_mismatch`, which describes the posted result:
it is recorded on every row, a call that was refused first (`DISPATCH_NOT_READY`,
`OVERRIDE_NOT_ALLOWED`) included, while the existing class-check log line (`Supplied
operationClass differs from catalogue safety class; catalogue class governs`) still fires
only when a call reaches that check. A `NULL` there means the classes agree, the
operation is not in the catalogue, or no result was posted, or, since issue #399, the
catalogue could not be read when the row was written: the two catalogue reads that build the
row (`target_service` and this column) are fail-open, each on its own, so such a call still gets
its audit write (itself fail-open) and its own answer, with `NULL` in the column it could not read and an error line
`Dispatch audit could not read the operation catalogue` (with the row's `requestId` and the
column, `auditField`) in the server log. An override handshake is two
calls (the bootstrap that returns a confirmation token, then the confirmed one), so it
leaves two rows. The rows record what the caller posted, not what `resolveIntent`
decided, and nothing links a posted result to a real one; a posted `requestId` that
matches no `resolutions` row shows up as an override row with no joinable resolution.
Nothing secret is stored: no token, bearer, request body, confirmation body or raw
`operationClass` label.

`request_path` is `NULL` when no request was built or when the built path is not a string.
For a confirmed write it is the path of the request that was sent, built from the signed
body. On a `needs_confirmation` row whose result the caller posted with
`dispatch.ready: true`, the preview is built from the posted confirmation body, which
nothing has verified, so that row's `request_path` is what the caller posted, not a path
the service chose. A NUL character in the posted target id (and so in the path built from
it) is stored as U+FFFD in `target_id` and `request_path`, because a database cannot store
NUL in text; the row, and the warn entry, are still written.

Each accepted override also writes one `warn` entry, `Dispatch override accepted`
(`handleDispatchIntentToolInner`, `dispatch-intent.ts`), with the dispatch call's request id, the originating
resolve request id, the operation (the posted operation cut to at most 128 characters,
UTF-16 code units, or `invalid` when it is not a string), the target id, the posted
readiness, `bypassedReadinessGate` (the override skipped the readiness check: the verdict's
readiness was not `true` and the call was not a dry run) and whether the call was a dry
run. It is written before the audit write and independently of it. The audit write is
fail-open and circuit-broken, so during a database outage the row is lost and this line
is the only record. A rejected override and a call with no override do not write it.

The warning text changed for two holds only. `dispatchWithheldSentence` still closes
the gating warnings with ` Dispatch is withheld. Confirm the <thing>, then use
override:true to dispatch if the operation allows an override.`; the two cases below,
where an override is the exposure and not the remedy, end with ` Dispatch is withheld.
Re-send the request with an explicit operation and, for an existing resource, its id.`
instead (`resendInstructionOf`, `intent-resolution.ts`). The gate reads
`reason`, never `message`, so `DISPATCH_GATING_WARNING_REASONS` and `dispatch.ready` do
not change. Since issue #237 Phase 2 the two re-send sites pick their sentence through
`withheldClosingSentence`, which asks `gatingWarningOffersOverride`, the same rule that
decides whether `dispatchIntent` accepts the override (the `OPERATION_DIVERGENCE` producer
marks the overridable case with the `OFFERS_OVERRIDE` symbol key).

Issue #347 (OpenSpec change `hold-on-contradicted-verification`, design D2 and D4) added a
third hold that refuses an override, `VERIFICATION_CONTRADICTED`. The re-send sentence
above speaks of an operation and an id, which this hold is not about, so it has its own:
` Dispatch is withheld. Re-send the request naming the specification and service type you
want.` (`resendInstructionOf`, `intent-resolution.ts`).
`withheldClosingSentence` still asks `gatingWarningOffersOverride` first, so one rule
still decides whether override is offered. The reason picks only among the not-overridable
sentences.

Issue #377: `resendInstructionOf` is the one source of the re-send instruction for both
texts that give it. The warning closes with ` Dispatch is withheld. ` and the instruction
for its reason, and `dispatchIntent`'s `HOLD_NOT_OVERRIDABLE` refusal (`overrideRefusal`
in `dispatch-intent.ts`) closes with the instruction of each hold in the verdict's
`noOverride`, each instruction named once, in the order of the signed (sorted) holds.
`VERIFICATION_CONTRADICTED`, since issue #388 `REQUEST_BODY_INCONSISTENT`, since
issue #407 `SPEC_NOT_IN_CATALOGUE`, and since issue #430
`SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, get the specification-and-service-type
instruction. Every other hold that refuses an override,
the structural holds `dispatchHoldsOf` signs included, gets the operation-and-id
instruction. So a result held for
`VERIFICATION_CONTRADICTED` alone is refused with `Cannot override: dispatch is withheld
for VERIFICATION_CONTRADICTED, which an override cannot lift. Re-send the request naming
the specification and service type you want.`, and one held for `AI_ONLY_UNCORROBORATED`
as well gets both instructions, the operation one first. The refusal's code
(`OVERRIDE_NOT_ALLOWED`) and reason (`HOLD_NOT_OVERRIDABLE`) are unchanged.

| Warning | Closing sentence |
|---|---|
| `AI_ONLY_UNCORROBORATED` (`applyAiOnlyProvenanceWarning`, `intent-resolution.ts`) | re-send |
| `VERIFICATION_CONTRADICTED` (`verificationContradictionWarnings`, `intent-resolution.ts`), when the deterministic reading contradicts the specification or service type the result returns | its own re-send sentence, naming the specification and service type |
| `REQUEST_BODY_INCONSISTENT` (`applyVerificationContradictions`, `intent-resolution.ts`, since issue #388), when the deterministic reading has no specification or service type and the request body does not carry the one the result returns | the same sentence as `VERIFICATION_CONTRADICTED`, naming the specification and service type |
| `SPEC_NOT_IN_CATALOGUE` (`applyVerificationContradictions`, `intent-resolution.ts`, since issue #407), when the deterministic reading has no specification and the one the result returns is not one row of the specification catalogue | the same sentence as `VERIFICATION_CONTRADICTED`, naming the specification and service type |
| `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` (`applyVerificationContradictions`, `intent-resolution.ts`, since issue #430), when the deterministic reading has no specification, the one the result returns IS one row of the specification catalogue, and the service type it returns is not one of a domain that holds that row | the same sentence as `VERIFICATION_CONTRADICTED`, naming the specification and service type |
| `OPERATION_DIVERGENCE` when the deterministic path classified a concrete operation that differs from the AI's (the operation-divergence branch of `mergeAIandRegexResultsInner`, `intent-resolution.ts`) | re-send |
| `OPERATION_DIVERGENCE` that `applyVerificationContradictions` adds (since issue #378) when only the AI path resolved, or the deterministic path flagged a domain ambiguity, and the deterministic classifier found a concrete operation that differs from the returned one | re-send |
| `OPERATION_DIVERGENCE` when the deterministic operation is absent or `unknown` | override sentence kept: the PRD #57 flow, where the classifier cannot name the verb and the AI infers the operation |
| `DOMAIN_AMBIGUITY_DIVERGENCE` | override sentence kept on purpose: PRD #68 made override its human validation path, and Phase 2 keeps it overridable. Since issue #408 a destructive AI-chosen operation on the result also carries `AI_ONLY_UNCORROBORATED`, which refuses the override, and since issue #471 so does a conditional one whose target id the request does not carry |
| `LOCATION_DIVERGENCE`, `PREFERENCE_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `LOCATION_NOT_GROUNDED` | override sentence kept: the value is in the message or the preview and a human confirms it |

*Phase 2 (OpenSpec change `sign-dispatch-verdict-and-single-use-tokens`).* The record is
now backed by a control. `dispatchIntent` accepts an override only for a result whose
signed `dispatch.verdict` verifies, matches the posted operation, target and body, has not
expired, and names no hold that refuses one; a forged `dispatch.ready:true` is not ready
whatever token it carries; and a token expires after `DISPATCH_TOKEN_TTL_SECONDS` (900 by
default) and is spent once (`spendConfirmation`, `confirmation-tokens.ts`). The unit tests
that pinned the gaps as `KNOWN GAP, issue #237 Phase 2` now pin the refusals. The
`guidance` of a verified rewrite says "dispatch with override:true" only when no hold
refuses one, and the MCP `override` description names the refusals. Spent tokens and
verdicts are recorded in the audit Postgres's `spent_nonces` table when the store mode is
`postgres` (`SPENT_NONCE_STORE`; unset, it is derived: `postgres` when any `POSTGRES_*` variable
is set, so a partial configuration fails closed, issue #421), so replicas share them and a restart keeps them, and the dispatch fails closed with
`SPENT_NONCE_STORE_UNAVAILABLE` when that store cannot answer (OpenSpec change
`share-dispatch-spent-nonce-store`, issue #350). With mode `memory`, or no `POSTGRES_*` variable at all, they stay in process
memory, per replica and forgotten on restart; the chart renders more than one replica only
when Postgres is configured (issue #406), so that case comes only from scaling outside the chart.
Still open: override is not yet limited to an elevated identity (issue #237 item 6). The `request_path` of a
`needs_confirmation` row posted with a ready verdict and its confirmation body is still
built from that posted body, and `target_id` and `request_path` are stored as posted apart
from a cut to their first 128 and 1280 characters (`postedTargetId` and
`recordedRequestPath`, `dispatch-intent.ts`): control characters kept (only NUL is
replaced).

## AI/regex divergence gates dispatch (PRD #57, fixed 2026-07-23)

Before PRD #57, `mergeAIandRegexResults` reconciled AI/regex disagreements
(operation, location, preferences) by picking a winner and attaching a
warning (e.g. `LOCATION_DIVERGENCE`) — but `dispatch.ready` stayed `true`
regardless. A caller only reading `dispatch.ready` had no way to tell "both
paths agreed" from "AI overruled a disagreeing regex", even though the
latter is exactly the situation PRD #51's pre-existing `reason:'inferred'`
gate already treats as needing confirmation for a *different* kind of
uncertainty (an unclear verb, not a disagreement).

Two new comparisons were added — `reconcileTargetsFromRegex` (targets:
`maxLatencyMs`/`minAvailabilityPercent`/`maxJitterMs`/`maxPacketLossPercent`)
and `reconcileConstraintsFromRegex` (`serviceClass`/`priority`/
`redundancyRequired`) — alongside the pre-existing operation/location/
preference checks, all producing a `*_DIVERGENCE` warning without
overriding AI's value (AI stays authoritative; the caller gets told). A new
`DISPATCH_GATING_WARNING_REASONS` set (`intent-resolution.ts`,
originally named `DIVERGENCE_WARNING_REASONS` — renamed under PRD #64, see
below) collects every reason that should block dispatch; the gate
(`evaluateDispatchGate`, `intent-resolution.ts`) checks `warnings.some(w =>
DISPATCH_GATING_WARNING_REASONS.has(w.reason))` generically, so it isn't
special-cased per divergence type and the override/`needs_confirmation`
round-trip in `dispatch-intent.ts` needed zero changes.

The same PRD also fixed two related bugs found while chasing integration
flakiness, both previously masked behind an identical, uninformative
`PARSE_FAILURE` warning: a genuine AI provider error (e.g. a live `403` from
`api.githubcopilot.com`) was silently indistinguishable from a malformed
AI response (`doIntentResolution`'s `aiSettled.value.status === 'failed'`
branch now surfaces it as `AI_PATH_FAILED` with the real message instead, which
since `bound-ai-text-in-resolve-intent` is cut to 500 characters, keeping its
start);
and an incomplete AI `operation` object on a genuinely ambiguous
(`resolved:false`) response crashed as a hard MCP protocol error instead of
degrading gracefully to regex's own classification.

## Location grounding gate (PRD #64, fixed 2026-07-23)

PRD #57's gate only fires on *disagreement* — both paths resolving and
landing on different values. It has a blind spot: a resolved location can
be dispatch-ready today even though it was never actually checked against
`location-registry.md` at all, in three ways: (1) regex is the sole
surviving path (AI failed) and its own match is `entityConfidence.
locationStatus: 'unverified'` (confidence `0.85` — a phrase was extracted
by `extractLocationPhrase` but never matched a registered alias; see the
comment at the `!locationMatched && locationPhrase` branch, "verification is
II MS's job"); (2) AI is the sole surviving path (regex failed) with no
grounding signal at all — AI never sets `locationStatus` itself; (3) both
paths *agree* on a value that is still ungrounded — regex's own match is
`unverified` and AI, reading the same ambiguous text, independently landed
on the identical raw phrase. Case 3 is the one PRD #57's gate structurally
could not catch: agreement between two independently-computed values isn't
the same guarantee as a KB-grounded match — two extraction methods reading
the same text can converge on the same wrong or nonexistent location with
nothing to catch it.

A new `LOCATION_NOT_GROUNDED` warning fires whenever the *final* merged
result's `entityConfidence.locationStatus !== 'grounded'` (checked only
when `resolved:true` and a `locationId` is actually present — ambiguous/
refinement/both-failed results have nothing to be ungrounded about), added
to `DISPATCH_GATING_WARNING_REASONS` so it blocks dispatch through the
exact same mechanism as a true divergence, with zero changes to
`dispatch-intent.ts`'s override round-trip. The check itself
(`applyLocationGroundingWarning`) is applied via a thin wrapper around
`mergeAIandRegexResultsInner` (the renamed former `mergeAIandRegexResults`
body) rather than duplicated before each of its ~6 return statements, so no
path can be missed by construction.

Both things the warning reads are the service's own (OpenSpec
`catalogue-decides-remaining-label-checks`, issue #304). It is skipped for a
read or destructive operation by the catalogue's class of the named
operation, and the `operationClass` label decides only for an operation the
catalogue does not hold. The `locationStatus` it reads is the deterministic
path's or none: the handler removes an AI-written `entityConfidence.locationStatus`
before the merge (`removeAiLocationStatus`, called right after
`validateAIResolvedResult`), so an AI claim never reaches this check or the
caller, on the AI-only, both-failed and ambiguity paths as well as when both
paths resolved.

That last point mattered in practice: a first implementation only wrapped
`mergeAIandRegexResultsInner`, missing that `doIntentResolution` has *two
more* early-return paths for AI infrastructure failures — a true `toolLoop`
promise rejection, and the `status:'failed'` case PRD #57 added (an AI
provider error caught internally by `vercel-provider.ts` and surfaced as a
resolved `AgenticResult` rather than a thrown error) — both of which return
`regexResult` directly, bypassing `mergeAIandRegexResults` entirely. Live
verification against the dev cluster caught this (`"create surgical slice
in Newtown..."` returned `dispatch.ready:true` with no warning despite
`locationStatus:'unverified'`, because the dev cluster's AI provider was
itself hitting the `status:'failed'` path) before it was fixed by applying
the same grounding check at both of those return sites too, with unit tests
added specifically for this gap (`intent-resolution-divergence-gate.test.ts`'s
`nlpMsWithAiFailure` and rejecting-toolLoop cases).

## The post-resolution location check keeps the merge's warnings and the caller's `submit` (OpenSpec `location-gate-rescue-keeps-merge-warnings`)

`handleResolveIntentTool` calls `applyLocationGate` on what `doIntentResolution`
returned (`intent-resolution.ts`). The gate is a rescue for a transient
first failure, and it fires only when all of these hold: the result is
unresolved, its `errors` contain `CONFIDENCE_TOO_LOW`, its
`entityConfidence.location` is exactly `0`, and the query names a location
(the checks at the top of `applyLocationGate`, `intent-resolution.ts`). The `CONFIDENCE_TOO_LOW` error and the `0` are AI output: the
deterministic path never writes a location confidence of `0` for a query that
names a location (the `entityConfidence` that `intentRegexResolution` builds, and
`LOCATION_NOT_PROVIDED` is returned first when it names none, in the same
function's location lookup). When it fires, the gate runs the deterministic path
again on the query (`rerun` in `applyLocationGate`).

Until this change the gate returned that re-run as it was, with `submit` taken
from the AI's own `requestBody.submit` (default `true`). Nothing the merge adds
to a result had been applied to it, so a write to a location the knowledge base
did not ground came back `dispatch.ready: true` with a confirmation token and
no `LOCATION_NOT_GROUNDED`, with no `AI_PATH_FAILED` although the AI path had
failed, and with a `submit` that was the AI's, not the caller's. Probed with the
unit harness (a stubbed AI, a mocked knowledge base whose first pass finds
nothing): `create surgical slice in Atlantis` with `submit:false` gave
`warnings` of `DETERMINISTIC_PATH_PARTIAL` only and `submit:true`, while the same
AI error with a location confidence of `1` (the gate does not fire) gave
`AI_PATH_FAILED`, `LOCATION_NOT_GROUNDED`, `DETERMINISTIC_PATH_PARTIAL`,
`dispatch.ready: false` and `submit:false`.

Now:

- The gate takes the caller's `submit` (`applyLocationGate`'s parameters) and
  passes it to the re-run, so `requestBody.submit` is the caller's value, or the
  draft inference from the query's wording when the caller sent none, like any
  deterministic result. The AI's `requestBody` is not read.
- A re-run that resolves goes through `mergeAIandRegexResults` with the AI's
  unresolved result (the last statement of `applyLocationGate`). That is the pair
  the merge's "AI failed, deterministic resolved" branch handles (the "only regex
  succeeded" branch of `mergeAIandRegexResultsInner`), so the result carries
  `AI_PATH_FAILED`, and the merge's wrapper adds `LOCATION_NOT_GROUNDED` for a
  location that is not grounded and the provenance check (`mergeAIandRegexResults`,
  `intent-resolution.ts`). A post-processing step added to the merge
  later reaches the rescue with no change to the gate. If the AI side also
  carried `ambiguous: true`, the merge's one-path-ambiguous branch keeps the
  ambiguity and withholds dispatch with `DOMAIN_AMBIGUITY_DIVERGENCE`, where the
  old rescue discarded it.
- A re-run that does not resolve is returned as it is
  (`applyLocationGate`), because it is a specific deterministic finding
  (`KB_UNAVAILABLE`, `SPEC_NOT_FOUND`) and the AI's `CONFIDENCE_TOO_LOW` is what
  the gate has just second-guessed.
- The rescue for a grounded location is unchanged: it resolves, grounds the
  location and is dispatch-ready with a token. It also carries the non-gating
  `AI_PATH_FAILED` now.
- The trigger is unchanged, and the gate still fires on AI-written conditions.
  Requiring that the first deterministic run really failed would separate a
  transient failure from a forged trigger but would change when the rescue fires;
  it is recorded as a follow-up in the archived change's `design.md`
  (`openspec/changes/archive/2026-11-30-location-gate-rescue-keeps-merge-warnings/`).

**The `AI_PATH_FAILED` message** built from an unresolved AI result no longer
copies the AI's `errors[0].reason`. It names the reason only when it is exactly
one of `PARSE_FAILURE`, `INCOMPLETE_AI_RESPONSE`, `RESOLUTION_FAILED`,
`CONFIDENCE_TOO_LOW`, `LOCATION_NOT_PROVIDED`, `SPEC_NOT_FOUND` or
`KB_UNAVAILABLE` (`AI_FAILURE_REASONS_NAMED_IN_MESSAGE` in
`intent-resolution.ts`, applied by `aiFailureReasonForMessage`), and reads `unknown reason` otherwise. For those
seven the text is what it always was. The other two `AI_PATH_FAILED` messages
(the AI call rejected, or returned a failure) still carry the provider's error
text, and since OpenSpec `bound-ai-text-in-resolve-intent` it is bounded:
`boundedProviderText` passes it through `boundAiText` with `MAX_AI_TEXT_LENGTH`
(500), so it is one line, has common credential shapes masked (best-effort) and,
when it is longer, is cut and ends `...(truncated)`; a missing or empty text
reads `unknown error`. The cut keeps the start of the text, so a failure that
begins `Error during investigation` still does: the integration guard
`expectAiPathRan` quotes that text and a CI step greps it to decide on a one-time
re-run. So only the first variant is a closed set; the other two repeat the
provider's words and keep a bounded excerpt of them on purpose, because that
text is how a credential or quota outage shows. The Error given to
the logger for these two failures is rebuilt with the bounded text (see
"What the trust boundary covers" below).

## Interpreted query and reasoning status (OpenSpec `show-interpreted-query-and-reasoning-status`, added 2026-11-29)

Before those fields existed, when the AI path and the deterministic path
disagreed, `resolveIntent` withheld dispatch through separate warnings
(`OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE`, `LOCATION_NOT_GROUNDED`) that
the caller had to decode, and nothing said how the AI had read the whole query
or which paths had worked. Four optional, additive response fields now do:
`reasoning` (which paths succeeded), `interpretedQuery` (the AI's rewrite of
the whole query), `originalQuery` (the query as received, returned beside the
rewrite) and `interpretedQueryVerified` (whether one extra deterministic pass
over that rewrite agrees with the returned result). One more addition is a
warning, not a field: `DETERMINISTIC_PATH_PARTIAL`, which names a deterministic
path that resolved the query only in part. How a caller reads them is in
[nlp-natural-language-guide.md](../nlp-natural-language-guide.md#when-the-ai-had-to-reason-about-your-request),
which has real captured responses for `reasoning`, `interpretedQuery` and
`interpretedQueryVerified`; its captures predate `originalQuery` and
`DETERMINISTIC_PATH_PARTIAL`, which it describes in prose. This section is how
they are produced. The requirements are in the main spec
`openspec/specs/resolution-reasoning-summary/spec.md`; the proposal and the
design (the Decision 2 truth table and the pinned live values) are in the
archived change
`openspec/changes/archive/2026-11-29-show-interpreted-query-and-reasoning-status/`
(`proposal.md`, `design.md`). The two fixed `guidance` sentences and the rule
that `guidance` carries no text from the query or the AI are in the same main
spec (the requirements "Guidance offers proceed or re-send only for a verified
rewrite" and "Guidance carries no text taken from the query or the AI"); the
reasons for fixing them, and the alternatives, are in the archived change
`openspec/changes/archive/2026-11-29-remove-text-echo-from-interpreted-guidance/`
(`proposal.md`, `design.md`). The requirements for `originalQuery` and
`DETERMINISTIC_PATH_PARTIAL` are in the same main spec (the requirements "The
result carries the query as received beside the AI's rewrite" and "A
deterministic path that resolved only part of the query is named in a
warning"); the decisions behind them (D1 to D8), the alternatives and their
risks are in the archived change
`openspec/changes/archive/2026-11-29-warn-partial-deterministic-and-show-original-query/`
(`proposal.md`, `design.md`). The rule that a warning the AI writes under a
reason the service computes never reaches the result is in the same main spec
too (the requirement "A warning the AI writes under a reason the service
computes never reaches the result", which also widened the `DETERMINISTIC_PATH_PARTIAL`
requirement named above); the decisions behind it (D1 to D9), the alternatives
and their risks are in the archived change
`openspec/changes/archive/2026-11-30-drop-ai-forged-service-warning-reasons/`
(`proposal.md`, `design.md`). The logic is pure
functions in `src/tools/intent-reasoning-summary.ts`, with the deterministic
resolver injected so they are testable without a knowledge base;
`src/tools/intent-resolution.ts` carries only the wiring. Every citation below
names the function or constant and its file, except in the list under "How
`reasoning` is built", where every name is in
`src/tools/intent-reasoning-summary.ts`.

**Where the deterministic snapshot D is taken.** The merge is not the single
exit of `doIntentResolution`, so the status cannot be built inside it. Same
out-parameter pattern as `ResolutionPathRef` (`intent-resolution.ts`),
`recordReasoningContext` (`intent-resolution.ts`) writes a
`ReasoningContext` (`intent-reasoning-summary.ts`): the AI outcome
(`not-run`, `failed`, `unresolved` or `resolved`) and a snapshot **D** of the
deterministic result for the query *as typed* (`snapshotDeterministic`,
`intent-reasoning-summary.ts`: `resolved`, the operation, the
service-type confidence, the `locationStatus`, and whether the text names a
location, via `namesLocation`, `intent-resolution.ts`). It is called
on every exit that went through entity resolution, before the merge can mutate
the deterministic result, all in `doIntentResolution`:

- no AI provider, regex only: the branch for an AI that is not initialized,
  outcome `not-run`;
- the AI promise rejected: the `aiSettled.status === 'rejected'` branch, outcome
  `failed`;
- the AI returned `status:'failed'`: the `aiSettled.value.status === 'failed'`
  branch, outcome `failed`;
- the AI answered: right after `validateAIResolvedResult`, outcome `resolved` or
  `unresolved`, with the AI's raw `interpretedQuery` stored beside it
  (`rawInterpretedQuery`).

The missing or too-short input exits (the two `buildRefinementResult` returns
at the top of `doIntentResolution`) and the specification-authoring exit (its
`createSpecification` check) never call
it, so there is no snapshot and `reasoning` is omitted (`buildReasoningSummary`
returns `undefined` for no snapshot, `intent-reasoning-summary.ts`). The
handler re-takes D when `applyLocationGate` replaced the result with a fresh
deterministic one (right after the `applyLocationGate` call in
`handleResolveIntentTool`; the replacement is the
merged result described under "The post-resolution location check" above), so
the statuses describe the result the caller gets. The gate returns a resolved result unchanged and,
by its own comment, fires only when both paths failed and the merge returned
the AI's raw failure object (the comment in `applyLocationGate`), so the AI
outcome recorded for that path is `unresolved` and `semanticAi` stays
`FAILED`.

*The specification catalogue rows (issue #407, design D2 of
`hold-spec-identity-outside-catalogue`).* The same context carries a second piece of
evidence, `ReasoningContext.specCatalogue` (`intent-reasoning-summary.ts`): the
catalogue rows (`specId`, `specKey`, IRI) the deterministic pass parsed from the
knowledge base for this request. `intentRegexResolution` takes one more optional
out-parameter after `accessTechExclusionsRef`, `specCatalogueRef`, and writes it right
after `buildDomainContexts` has built one `MultiDomainResolver` per group of chunks (one
per name of a uri's parent directory, a real domain or not) and before
`selectDomainContext`. Its value is the union, over every group, of
`MultiDomainResolver.getSpecifications()` (`service-type-registry.ts`), which returns
what that resolver's `SpecCatalogueResolver` parsed from chunks the pass had already
fetched. Since issue #431 its rows come only from the chunks of documents named
`spec-identity-catalogue.md` ("The rows", below). The other three out-parameters are
written after the domain is selected, from the selected context; like them, this one is set on every exit after the parse, the
domain-ambiguity return included (`selectDomainContext` matches only service words and
specification patterns in the intent text, never the location, and returns its best-scoring
context even when it flags an ambiguity). Unlike them it is the union over every domain
context and never depends on the selected domain, which is null only when no domain
matches. It stays
unset on an exit with no parse: the knowledge base returned no chunk at all
(`KB_UNAVAILABLE`), or the pass returned before any search (a destructive operation, a
read with a target id, `listIntents`, `authorSpecDraft`). `doIntentResolution` copies
`.current` into `reasoningContext.specCatalogue` once, right after it reads the
deterministic result and before any branch. No knowledge base call is added, and the
rows are the service's own parse, never the AI's text. Only
`specNotInCatalogueForDispatch` reads them ("What a contradiction gates", below).

*The per-domain data (issue #430, design D2 and D3 of
`hold-service-type-outside-spec-domain`).* The flat list loses which group a row came
from, and the hold on a service type outside its row's domain needs exactly that. So the
same context carries a third piece of evidence, `ReasoningContext.specDomains`
(`intent-reasoning-summary.ts`), one `SpecDomain` per group: `{ serviceTypes, rows }`.
It comes from the same place as the flat rows. `specDomainsOf` (`intent-resolution.ts`)
maps each of the contexts `buildDomainContexts` built, the buckets of retrieved chunks
keyed by the name of each uri's parent directory (a real domain or not, as above), to
that bucket's `rows` (`resolver.getSpecifications()`, the rows the flat list unions) and
its `serviceTypes`: the canonical values of the bucket's `serviceTypes` block
(`resolver.serviceTypeRegistry.getCanonicalTypes()`, the value side of each
`"alias, alias": "canonical"` entry, never an alias) plus the bucket's non-empty
`defaults.serviceType`, without duplicates and each exactly as written. The default is
included because the deterministic path can itself emit it and falls back to it when it
picks a domain, and because it is the bucket's only service type when the chunk that
declares the block was not among the search results. `intentRegexResolution` writes the
list as `specCatalogueRef.domains`, next to `specCatalogueRef.current`, on the same
line pair right after `buildDomainContexts` (the extra field on the one out-parameter,
not a new one), so it is set on every exit after the parse and stays unset on the same
exits (`KB_UNAVAILABLE`, and the exits before any search). `doIntentResolution` copies it
into `reasoningContext.specDomains` once, beside `specCatalogue`. No domain key is
carried: the check only asks whether one bucket holds both a row and a service type. No
knowledge base call is added, and the data is the service's own parse, never the AI's
text. Only `specServiceTypeDomainMismatchForDispatch` reads it.

**How `reasoning` is built.** `applyReasoningFields`
(`intent-reasoning-summary.ts`) is called from the handler after the
gate and the request-body strippers (`handleResolveIntentTool`, `intent-resolution.ts`) and
calls `buildReasoningSummary` (`intent-reasoning-summary.ts`). The
rules in short (the full truth table, one unit-test case per row, is Decision 2,
`### 2.`, of the OpenSpec `design.md` and is not copied here):

- `semanticAi`: `not-run` gives `SKIPPED`, `resolved` gives `SUCCESS`, anything
  else (rejected, failed, unresolved) gives `FAILED` (`semanticAi` in `buildReasoningSummary`). `SUCCESS` means
  the AI path returned a usable result, not that it was verified.
- `operation`: omitted when the final result has none; otherwise `MATCHED` only
  when D's operation is a determined one (not absent, not `unknown`) and equals
  the returned operation, else `DIVERGED` (`operation` in `buildReasoningSummary`). `unknown` is what
  `classifyOperation` returns when it finds no verb (`crat lb in melb`), and
  the deterministic path still resolves it, so comparing the strings alone
  would call `unknown` against `unknown` a match when the AI path is skipped.
- `serviceType`: `MATCHED` when D's service-type confidence is above 0 (a
  partial alias, 0.7, counts), else `UNMATCHED`, including when the
  deterministic path stopped before `entityConfidence` existed (`serviceType` in
  `buildReasoningSummary`).
- `location`: `grounded` gives `GROUNDED`, `unverified` gives `NOT_GROUNDED`,
  `absent` gives `ABSENT`; with no status it is `ABSENT` when the text names no
  location and `NOT_GROUNDED` when it names one, the same fail-closed reading
  `applyLocationGroundingWarning` applies (`locationStatusOf`).
- `deterministic`: `SUCCESS` only when D resolved and `operation`,
  `serviceType` and `location` are `MATCHED`, `MATCHED` and `GROUNDED`
  (`deterministic` in `buildReasoningSummary`).
- No `reasoning` at all for a read or destructive operation, or for
  `createSpecification` and `authorSpecDraft` (the early return of
  `buildReasoningSummary`). "Read or destructive"
  is the class the operation catalogue gives the returned operation, not the
  `operationClass` label on it (`isReadOrDestructive`); the label
  decides only for an operation the catalogue does not hold. An AI operation
  kept with a broken class carries the label `unknown`, so a `deleteIntent`
  with a broken class used to get a `reasoning` block and the non-gating
  `DETERMINISTIC_PATH_PARTIAL` that the honest answer does not (OpenSpec
  change `summary-uses-catalogue-class-and-dry-run-status`, issue #285).

**The verification pass.** When the AI path resolved and a rewrite survives
`sanitizeInterpretedQuery` (`intent-reasoning-summary.ts`, called in the
`aiOutcome === 'resolved'` block of `applyReasoningFields`), `verifyInterpretedQuery`
(`intent-reasoning-summary.ts`) calls the injected resolver once, on
the trimmed rewrite. The handler injects `intentRegexResolution(text, submit,
logger, requestId)` (`handleResolveIntentTool`): the deterministic path with
the same `submit` value. It does knowledge base retrieval (its fixed
`searchKnowledgeBase` queries with `limit: 40`, the last of them only when the
text names a location, in `intentRegexResolution`) and makes no LLM call.
It runs only when a safe rewrite that differs from the query exists, so it did
not run for `create lb in sydney` (no rewrite) and did run on every
`crat lb in melb` call. `compareForVerification`
(`intent-reasoning-summary.ts`) compares the whole request, strictly:
the rewrite's deterministic result must be resolved, have a grounded location,
a determined operation equal to the returned one, the same `specId` and
`locationId`, and the same value for every compared target, constraint and
preference. Targets and constraints are compared on the same field lists the
divergence checks use (`TARGETS_COMPARED_FIELDS` and
`CONSTRAINTS_COMPARED_FIELDS`, `intent-reasoning-summary.ts`, used by
`reconcileTargetsFromRegex` and `reconcileConstraintsFromRegex` in
`intent-resolution.ts`). The one
preference compared is `preferredAccessTechnology`
(`PREFERENCES_COMPARED_FIELDS`, `intent-reasoning-summary.ts`), the one that
`reconcilePreferencesFromRegex` (`intent-resolution.ts`) reconciles; that
list is not shared with it. The divergence checks skip a field when either side
is `undefined` (`divergingFields` in each of those two functions);
verification does not, so a value present on one side only is a difference
(the `!==` comparisons in `compareForVerification`). That can only turn "proceed" into
"re-send", never the reverse. A throw is caught, logged as a warning without
the rewrite, and gives `false` (`verifyInterpretedQuery`); if
computing any of the fields throws, all four are omitted, no partial warning is
added, and the request goes on (the `catch` of `applyReasoningFields`).

The pass costs one more run of the deterministic path's retrieval. It was
measured at five sequential calls per input on the `nlp-ms-test` cluster, the
same cluster before and after: medians 8.49 s to 9.01 s for `create lb in
sydney` (no rewrite, so the pass did not run) and 12.01 s to 11.54 s for `crat
lb in melb` (the pass ran on all five). The spread inside one column is larger
than either difference, so the measurement shows no added cost and cannot rule
out a small one (OpenSpec `design.md`, "After the change (task 4.4)").

**The per-field verification.** `interpretedQueryVerified` answers one
question about the rewrite. It says nothing about the result itself when the AI
path resolved the query and the merge kept the AI's object. Before the OpenSpec change
`hold-on-contradicted-verification` (issue #347), an AI answer that agreed with the
deterministic path on the operation and the location but named a different
specification or service type came back dispatch-ready, with a token and no
warning; `verify-ai-reading-per-field` (issue #236) made the disagreement visible,
and issue #347 made it withhold dispatch ("What a contradiction gates", below).
Until issue #374 (OpenSpec `compare-request-body-ids-in-verification`) that held
only for the top-level copies: an AI answer whose top level agreed but whose
`requestBody` named another specification or service type read `verified` in
every field and came back dispatch-ready with a token.
The merge never compares those two fields: `mergeAIandRegexResultsInner`
compares the operation and reconciles the location, the preferences, the targets
and the constraints (`reconcileLocationFromRegex`, `reconcilePreferencesFromRegex`,
`reconcileTargetsFromRegex`, `reconcileConstraintsFromRegex`), and the constraints
compared are `CONSTRAINTS_COMPARED_FIELDS`, which holds no `serviceType`. The `verification`
field now says, field by field, whether the deterministic path confirms the
reading the caller gets. `buildVerification` (`intent-reasoning-summary.ts`) is
a pure function over the `reasoning` summary, the snapshot D and the final
result. Since issue #347 it is an eligibility check followed by
`compareReading(snapshot, result)`, the pure function that makes the four field
comparisons and the overall state, which the hold reuses (below).
`applyReasoningFields` calls it once, right after it sets `reasoning`, so
it runs after the merge and the location gate and before the dispatch decision,
on the result the caller gets. The deterministic values come from D:
`snapshotDeterministic` records the deterministic service type, specification id,
specification IRI (`expressionIri`, read from the deterministic result's
`requestBody.expression.iri`), `specKey` (read from the deterministic result's
`requestBody.intentSpecification.specKey`, since issue #391) and location id, each
only when the deterministic result resolved and the value is a non-empty string. It
records the location id only when the location status is `grounded`.

| Field | Returned copies | Deterministic value (from D) |
|---|---|---|
| `operation` | `operation.operation` | D's operation, resolved or not; none when absent or `unknown` |
| `serviceType` | `constraints.serviceType`; `requestBody.expression.expressionValue.context.constraints.serviceType` | the deterministic `constraints.serviceType` |
| `location` | `constraints.locationId` | the deterministic `constraints.locationId`, only when grounded |
| `specification` | `specification.specId`; `requestBody.intentSpecification.id` | the deterministic `specification.specId` |
| `specification` | `requestBody.expression.iri` | the deterministic `requestBody.expression.iri` (`expressionIri`), compared only when D has one |
| `specification` | `specification.specKey`; `requestBody.intentSpecification.specKey` | the deterministic `requestBody.intentSpecification.specKey` (`specKey`), compared only when D has one (since issue #391) |

A field is `unverified` when the deterministic side has no value, whatever its
copies hold. Otherwise it is `verified` when every compared copy is the same string
as its deterministic value (exact equality: `fieldState` for the operation and the
location, `copiesState` for the service type and the specification) and
`contradicted` when any copy is not, including a copy that is missing, empty or
not a string. `overall` is `contradicted` when any field is, `verified` when
all four are, and `unverified` otherwise.

The request body's copies are compared since issue #374 (design D1 to D5 of
`compare-request-body-ids-in-verification`). The body is what the signed verdict
binds, through the SHA-256 digest of `requestBody` that `boundRequestOf`
(`dispatch-verdict.ts`) takes, and what `dispatchIntent` sends. On an AI path it is
the AI's own JSON. Ingress checks only the top-level copies (the completeness check
of `validateAIResolvedResult`), never the body's. The merge and the handler write
only its `humanExpression`, `submit`, location and preferences, and the handler's
allowlist (`stripUnknownRequestFields`) keeps the copies (`intentSpecification`
keeps `id` and `specKey`). Nothing writes the body's specification id, `specKey`,
IRI or service type, and nothing copies the top-level values into it. After
`applyVerificationContradictions` nothing writes `requestBody`, so the body compared
is the body signed. The IRI is compared with the deterministic body's own IRI, not
with one looked up from the specification id, so the check is exact for the
specification the deterministic path chose even if the catalogue ever maps one id
to several IRIs. It is folded into `specification` rather than given a key of its
own, so `verification` keeps its five keys. Since issue #390 ingress checks the
object levels inside the body's `expression` (its `expressionValue`, their `context`,
and the context's `targets`, `constraints`, `constraints.location` and `preferences`):
a resolved answer with one present but not an object is a failed AI path ("A request
body level that is not an object", below). The body itself, `intentSpecification` and
`expression` are left to this comparison, which reads the body through `valueAt`; it
steps only through objects that are not null and not arrays and never throws. A copy
under a parent that is not an object, or a copy that is not a string, is a difference,
so a malformed id copy (`intentSpecification`, `expression`, an id, the IRI or the
service type) is held, not turned into `INTERNAL_ERROR`. A body-only contradiction
changes what the displayed field reports, not its shape: a result whose top-level
copies match can read `contradicted` because of a body copy alone. The design keeps
the display and the hold on one comparison (design D3), so the field never reads
`verified` beside a `VERIFICATION_CONTRADICTED` naming the same field. The grounded-only location keeps a
location both paths merely echoed (`Sydni`, `locationStatus: unverified`) from
reading as `verified`. `unknown` is treated as no value for the same reason
`reasoning.operation` treats it so (above).

The two `specKey` copies are compared since issue #391 (design D2 of
`close-contradicted-reading-gaps`), because IC-MS's acceptance criteria rely on the
key (the maintainer's decision on the issue). The deterministic value is the body's,
as for the IRI: the deterministic builder writes the top-level and the body copy from
the same value, and the body is what is signed and sent. The top-level
`specification.specKey` is compared too, although the verdict does not bind it,
because it is what the person deciding reads and what the audit row stores
(`spec_key`). Both returned copies are strict, like the others: a missing, empty or
non-string copy is `contradicted`. A deterministic result with no `specKey` does not
compare it (`copiesState` leaves out a pair whose deterministic value is absent), so
the field's `unverified` still depends only on the specification id. The display and
the hold follow through the same `compareReading`, so nothing else changes for them.

The field is present only when the result carries `reasoning`, `semanticAi` is
`SUCCESS` and the result is resolved, with `resolved === true` (the eligibility
check of `buildVerification`). With no AI provider, or when the AI path failed or
answered unresolved, the result is the deterministic one. There is no second
reading to verify, so the field is omitted. The issue allowed either that or
every field `verified` against itself, and the design picked omission, because
"all verified" would claim `location: verified` for an ungrounded location that
`LOCATION_NOT_GROUNDED` holds. Some results never get `reasoning`: the read and
destructive operations, the authoring of a specification, and a missing or
too-short query. They get no `verification` either.

The `verification` key itself is display only. `evaluateDispatchGate` reads the
operation, the catalogue entry, `resolved`, `refinementNeeded`, `ambiguous` and the
warning reasons, never `verification`, and no code in `src/` reads the field except
the log line below. What gates is the comparison behind it, recomputed, as the next
paragraph describes.

**What a contradiction gates (OpenSpec `hold-on-contradicted-verification`, issue
#347, `close-contradicted-reading-gaps`, issues #378, #388 and #391, and
`hold-spec-identity-outside-catalogue`, issue #407).** This is a
behaviour change. A result whose specification or service type the deterministic
reading contradicts used to be `dispatch.ready: true` with a token and no warning.
It is now held, and the hold refuses `override:true`. Since issue #374 the hold
covers a contradiction in any copy, the request body's included, because it comes
from the same `compareReading`, and since issue #391 the copies include both
`specKey`s. Since issue #378 a contradicted operation refuses `override:true` on every
merge branch. Since issue #388 a request body that does not carry its own result's
specification or service type is held where the deterministic reading has nothing to
compare it with. Since issue #407 a top-level specification that is not one row of
the specification catalogue is held where the deterministic reading has no
specification. Since issue #430 a top-level service type that is not one of a domain
that holds the catalogue row the specification names is held in the same place.
Below, a design reference without a change name is to
`hold-on-contradicted-verification`.

| Field | Warning | Gating | Override |
|---|---|---|---|
| `specification`, `serviceType` contradicted | `VERIFICATION_CONTRADICTED`, one per result, naming each contradicted field | yes, in `DISPATCH_GATING_WARNING_REASONS` | refused (`gatingWarningOffersOverride` returns `false`) |
| `operation` contradicted, against a concrete deterministic operation | `OPERATION_DIVERGENCE`, unmarked, unless the result already carries one that refuses override | yes | refused (unmarked, so `gatingWarningOffersOverride` returns `false`) |
| `location` contradicted | `VERIFICATION_CONTRADICTED_ADVISORY`, one per result, left out when `LOCATION_DIVERGENCE` is present | no | not a hold |
| `specification`, `serviceType` `unverified`, and the request body disagrees with the result's own top level | `REQUEST_BODY_INCONSISTENT`, one per result, naming each such field | yes, in `DISPATCH_GATING_WARNING_REASONS` | refused (`gatingWarningOffersOverride` returns `false`) |
| `specification` `unverified`, and the result's top-level `specId`, `specKey` and `expressionIri` are not together one catalogue row | `SPEC_NOT_IN_CATALOGUE`, one per result, naming the specification, with no field label or value of the result | yes, in `DISPATCH_GATING_WARNING_REASONS` | refused (`gatingWarningOffersOverride` returns `false`) |
| `specification` and `serviceType` `unverified`, the result's top-level `specId`, `specKey` and `expressionIri` ARE together one catalogue row, and its top-level `constraints.serviceType` is not one of a domain that holds that row | `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, one per result, naming the service type, with no value of the result | yes, in `DISPATCH_GATING_WARNING_REASONS` | refused (`gatingWarningOffersOverride` returns `false`) |

`applyVerificationContradictions` (`intent-resolution.ts`) adds all six. For the
hold and the advisory it calls `verificationContradictionWarnings`, a pure function
of the four states and the warnings the result already carries, which returns what to
add. The messages are fixed text plus labels from `CONTRADICTED_FIELD_LABELS`
(`specification`, `service type`, `operation`, `location`), in that order, joined
with `and`, and never a value, so no AI-written text reaches them (design D4):

- `VERIFICATION_CONTRADICTED`: `The deterministic reading of the query contradicts
  the <labels> this result returns. Dispatch is withheld. Re-send the request naming
  the specification and service type you want.`
- `OPERATION_DIVERGENCE`, as this rule adds it: `The deterministic reading of the
  query contradicts the operation this result returns. Dispatch is withheld. Re-send
  the request with an explicit operation and, for an existing resource, its id.`
- `VERIFICATION_CONTRADICTED_ADVISORY`: `The deterministic reading of the query
  contradicts the location this result returns.`
- `REQUEST_BODY_INCONSISTENT`: `The request body this result would dispatch does not
  carry the <labels> this result returns. Dispatch is withheld. Re-send the request
  naming the specification and service type you want.`
- `SPEC_NOT_IN_CATALOGUE`: `The specification this result returns does not match one
  entry of the specification catalogue. Dispatch is withheld. Re-send the request
  naming the specification and service type you want.` It has no `<labels>`: the
  first sentence is fixed whole.
- `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`: `The service type this result returns does not
  belong to the domain of the specification it names. Dispatch is withheld. Re-send
  the request naming the specification and service type you want.` It has no
  `<labels>` either: the first sentence is fixed whole, and it carries no value of the
  result.

All have `code` `VALIDATION_WARNING` and `httpStatus` 200. Each closing sentence comes
from `withheldClosingSentence`, so the text says what `gatingWarningOffersOverride`
decides. The texts are written by `verificationContradictionWarnings`, which joins
`<labels>` with ` and `, and match the design (D1, D3 of
`close-contradicted-reading-gaps`, D1, D3 of `hold-spec-identity-outside-catalogue`, D1
of `hold-service-type-outside-spec-domain`).
They are pinned by `tests/unit/tools/intent-resolution-verification.test.ts` and, for
`REQUEST_BODY_INCONSISTENT`, by
`tests/unit/tools/intent-resolution-request-body-inconsistent.test.ts` and, for
`SPEC_NOT_IN_CATALOGUE` and `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, by
`tests/unit/tools/intent-resolution-spec-not-in-catalogue.test.ts`.

*The specification and the service type (design D1, D2).* The merge compares the
operation and the location but never the specification or the service type, so for
those two nothing else holds the result. The override is refused because the
deterministic path resolved a concrete, different value and the result keeps the
AI's. Confirming it would sign and dispatch the AI's value as authoritative, the
same reason `OPERATION_DIVERGENCE` refuses an override against a concrete
deterministic operation.

*The operation (issue #378, design D1 of `close-contradicted-reading-gaps`).* #347
left a contradicted operation advisory. The merge's `OPERATION_DIVERGENCE` held it
when both paths resolved. On the AI-only branch and under a deterministic-side
domain ambiguity it got only the advisory, and the result's other holds decided the
override: `AI_ONLY_UNCORROBORATED` refused it, but `LOCATION_NOT_GROUNDED` and
`DOMAIN_AMBIGUITY_DIVERGENCE` accepted it, so an override dispatched the AI's
operation against the classifier's concrete one. A domain-ambiguity result whose AI
answer is a read or destructive operation carries no `reasoning`, so it had no
`verification` and no advisory either: an AI `deleteIntent` with an id, on text the
classifier read as `createIntent`, was dispatched by `override:true` (found by
reading the code, not run). Now `applyVerificationContradictions` treats the
operation as contradicted when the AI path resolved, the gate treats the result as
resolved (truthy), the deterministic operation is concrete (not absent, empty or
`unknown`) and the returned `operation.operation` differs from it. It then pushes an
unmarked `OPERATION_DIVERGENCE`, unless the result already carries one that refuses
override. The rule does not require `reasoning`, so it covers reads, destructive
operations and the authoring of a specification. Where `verification` exists, the
rule and `compareReading` share one field test for the operation, so
`verification.operation` is `contradicted` exactly when the rule fires.
- *Why `OPERATION_DIVERGENCE`.* Its non-overridable form already means exactly this
  (a concrete deterministic operation differs from the returned one), and the
  maintainer asked for no new contract value. `resendInstructionOf`, the verdict and
  `dispatchIntent`'s refusal already handle it. The advisory could not become gating
  for the operation alone, because a gating and a non-gating warning cannot share a
  reason (#347 D3).
- *Suppression.* Only an `OPERATION_DIVERGENCE` that refuses override suppresses the
  new one. The merge marks one overridable (`OFFERS_OVERRIDE`) only when the
  deterministic operation is empty or `unknown`, which `compareReading` reads as
  `unverified`, so a marked one never meets a contradicted operation through the
  handler. If it ever did, the unmarked one is added, and `dispatchHoldsOf` keeps the
  stricter permission for a repeated reason, so the result fails closed.
- *Two texts.* The merge's says `AI and deterministic operations differ. AI
  operation returned as authoritative.`; this one says the deterministic reading
  contradicts the operation. Both end with the same closing sentence and the same
  override rule, and callers key on the reason.

*The location.* The operation left `ADVISORY_READING_FIELDS`, so
`VERIFICATION_CONTRADICTED_ADVISORY` names only the location. A contradicted location
is not reachable through the handler today, because when both paths resolved and the
location is grounded, the merge replaces the AI's location with the deterministic
one and pushes `LOCATION_DIVERGENCE`. So no result from the handler carries the
advisory. It stays in the contract: removing it would be a contract change, and it
covers the location if the merge ever stops replacing it. Only `LOCATION_DIVERGENCE`
suppresses it. `LOCATION_NOT_GROUNDED` reports an `unverified` location, not a
contradicted one.

*The request body against its own result (issue #388, design D3 of
`close-contradicted-reading-gaps`).* `compareReading` compares a field only where the
deterministic path has a value. Where it has none, every copy is `unverified`, and
before this change nothing compared the AI's top level with its own body. No such
result was dispatch-ready, but an override of `LOCATION_NOT_GROUNDED` or
`DOMAIN_AMBIGUITY_DIVERGENCE` dispatched the AI's body whatever ids it carried. A pure
function in `intent-reasoning-summary.ts`, with the eligibility of
`compareReadingForDispatch` (an entity-resolution result whose AI path resolved and
that the gate treats as resolved), returns, in the order specification then service
type, each field for which the snapshot has no value and some pair disagrees:
- specification: `requestBody.intentSpecification.id` with `specification.specId`,
  `requestBody.intentSpecification.specKey` with `specification.specKey`, and
  `requestBody.expression.iri` with `specification.expressionIri`;
- service type: `requestBody.expression.expressionValue.context.constraints.serviceType`
  with `constraints.serviceType`.

The test is keyed on the field, not on whether the deterministic result resolved: a
destructive operation, a read with an id, `listIntents` and `authorSpecDraft` resolve
deterministically with no specification and no constraints. A pair agrees only when
both copies are the same non-empty string. A missing or non-string copy on either
side, or one under a parent that is not an object, is a difference. Both sides are
read defensively, so a malformed copy is held, not turned into `INTERNAL_ERROR`.
`applyVerificationContradictions` pushes one `REQUEST_BODY_INCONSISTENT` for those
fields.
- *Why a new reason.* `VERIFICATION_CONTRADICTED`'s text says the deterministic
  reading contradicts the result, which would be false here.
- *Its place.* It is in `DISPATCH_GATING_WARNING_REASONS` and
  `SERVICE_OWNED_WARNING_REASONS`, not in `POST_MERGE_WARNING_REASONS`.
  `gatingWarningOffersOverride` returns `false` for it, and `resendInstructionOf`
  gives it the specification-and-service-type instruction, so the warning and
  `dispatchIntent`'s `HOLD_NOT_OVERRIDABLE` text ask for the same thing.
- *`verification` is untouched.* The field stays `unverified`, so `contradicted` keeps
  its one meaning: the deterministic reading contradicts.
- *Why strict on absence.* A body without `intentSpecification` would otherwise be
  sent by an override as a body nothing checks, and the prompt makes every copy
  mandatory. Every result this can newly hold was already held (by
  `LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED`, `DOMAIN_AMBIGUITY_DIVERGENCE` or
  an unmarked `OPERATION_DIVERGENCE`), so the visible change is the refused override.
- *Why the `specKey` and IRI pairs.* The specification's identity, as IC-MS admission
  checks it, is the id and the IRI, and #391 folds `specKey` into it. Leaving them
  out would let an override send a body that names the right id under another
  catalogue entry's key or IRI.
- *Not compared here.* A field with a deterministic value: `compareReading` compares
  it, which also catches a disagreeing body, so one field is never held by both
  reasons. A read, a destructive operation and the authoring of a specification:
  they send no Intent body.

*The specification against the catalogue (issue #407, design D1 to D3 of
`hold-spec-identity-outside-catalogue`).* `compareReading` compares the specification only
where the deterministic path has one, and the body comparison above only compares each
body copy with the result's own top level. So a triple that mixes catalogue rows (one
specification's id and IRI with another's `specKey`), or that no row has, written the same
in both places, was compared with nothing, and on an AI-only create with a location it was
held only by the overridable `LOCATION_NOT_GROUNDED`: an override sent a `specKey` that does
not belong to its id. IC-MS authorises by `specKey` (ADR-021); that IC-MS rejects such a pair
is not verified from this repository. A pure function in `intent-reasoning-summary.ts`,
`specNotInCatalogue(snapshot, result, catalogue)`, with a dispatch wrapper,
`specNotInCatalogueForDispatch`, that has the eligibility of `compareReadingForDispatch`,
returns whether the result's specification identity is no single catalogue row:
- The test is keyed on the field, as the body comparison is: it runs only when
  `snapshot.specId` is undefined, whatever `snapshot.resolved` says, because a destructive
  operation, a read with an id, `listIntents` and `authorSpecDraft` resolve
  deterministically with no specification. Where the deterministic path has one,
  `compareReading` compares the result's, and a differing triple is
  `VERIFICATION_CONTRADICTED`, so one field is never held by two reasons.
- The top-level `specification.specId`, `specification.specKey` and
  `specification.expressionIri` must equal one row's `specId`, `specKey` and `iri`, all
  three, by `===` on strings: no trimming, no change of case (the rule of #374 and #391 for
  the same values; IC-MS authorises by the exact `specKey`). A missing, empty or non-string
  value, a `specification` that is not an object, and values taken from two rows are each a
  difference. That is the function's own behaviour, pinned at the function level only
  (`tests/unit/tools/intent-resolution-spec-not-in-catalogue.test.ts` calls it with a
  string, a number, `null`, an array and a missing `specification`): no response the
  handler returns carries a non-object `specification`, or a missing or empty `specId`, to
  it. The handler's ingress drops such an AI answer first: `validateAIResolvedResult` ("A
  request body level that is not an object", below, describes the same ingress) requires a
  truthy `specification.specId` of every answer that is not an exempt read or destructive
  one (`!aiResult.specification?.specId`; since #493 also not the authoring of a specification
  that leaves the object out, see "The authoring of a specification needs neither object"
  below), a non-object has none, and a falsy one (missing,
  empty, `null`, `0`) is none either, and the answer becomes `INCOMPLETE_AI_RESPONSE`, a
  failed AI path, as it did before #407. So through the handler the check sees a missing,
  empty or non-string `specKey` or IRI, a truthy non-string `specId` (a number, `true`, an
  array, an object), an id, key and IRI that no row has, values taken from two rows, and
  one wrong value among three correct ones. The top level is read with `valueAt`, so no
  shape throws and no value of the result or the rows is returned: the function gives a
  boolean.
- Only the top level is compared. A body copy that differs from it is the body
  comparison's, and one that equals it is then the top-level triple, so the two rules
  together cover the body that is signed and sent. A result can carry both reasons, and a
  body that disagrees with a top level that is one catalogue row carries only
  `REQUEST_BODY_INCONSISTENT` of the two (since issue #430 it can also carry
  `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, which runs only when a row matched).
- *The rows.* They are the ones written to `ReasoningContext.specCatalogue` ("Where the
  deterministic snapshot D is taken", above): the deterministic pass's own parse, from
  every group of retrieved chunks (below), with no knowledge base call added.
  `buildDomainContexts` groups every retrieved chunk by the
  name of the parent directory of its uri (`extractDomainKeyFromUri`: lower-cased, whatever
  the name is, and `global` for a one-segment uri), joins each group's text, builds one
  resolver per group, and `SpecCatalogueResolver.extractFromKBText`
  (`service-type-registry.ts`) runs its row pattern
  (`| pattern | ispec-... | specKey | https://... | version |`) over the group's catalogue
  text only (issue #431): the chunks whose uri's last `/`-separated part (`\` counts as
  `/`) is exactly `spec-identity-catalogue.md`, case included (`catalogueTextOf`). The
  domain-selection reading of the same rows (`findBestSpecPatternMatch`) reads the same
  text. The rows of every group are unioned, and a group need not be a real domain. So a
  row is any text in that shape (the pattern may span lines, and adjacent chunks) in a
  retrieved chunk of a document of that name, under any directory. Spec authoring
  templates and the other values parsed from a group's text still come from every chunk.
  The knowledge base is the service's evidence and the AI cannot write to it, so the AI
  cannot invent a row; but whoever can ingest a document into the knowledge base chooses
  its name, so write access to the knowledge base is still write access to the catalogue
  this hold trusts, the same trust the deterministic path's own specification lookup
  places in the same rows. The name is not access control: that needs per-caller identity,
  which does not exist yet (issue #405). An absent or
  empty list means no row
  matches, so the result is held (fail closed). That includes the exits where the pass never
  searched: a deterministic read, delete or listing beside an AI create is held by
  `SPEC_NOT_IN_CATALOGUE` and by the merge's own `OPERATION_DIVERGENCE`, which already
  refuses override, so whether the result is dispatch-ready does not change and it carries
  one more reason. The message says the specification does not match one catalogue entry,
  which is true whether or not a catalogue was loaded.
- *Why a new reason.* `REQUEST_BODY_INCONSISTENT`'s text says the body does not carry what
  the result returns, which is false for a body that matches its own top level, and
  `VERIFICATION_CONTRADICTED`'s says the deterministic reading contradicts the result, which
  is false where there is no reading. The maintainer's decision on #407.
- *Its place.* It is in `DISPATCH_GATING_WARNING_REASONS` and
  `SERVICE_OWNED_WARNING_REASONS`, not in `POST_MERGE_WARNING_REASONS`.
  `gatingWarningOffersOverride` returns `false` for it, and `resendInstructionOf` gives it
  the specification-and-service-type instruction. `ReadingChecks` gained a required boolean,
  `specNotInCatalogue`, so no caller can leave the hold out without a compile error, and
  `verificationContradictionWarnings` pushes it after `REQUEST_BODY_INCONSISTENT` and before
  the operation hold.
- *`verification` is untouched.* The specification stays `unverified`.
- *Behaviour change.* An AI-only result held only by holds that accept an override
  (`LOCATION_NOT_GROUNDED`, `DOMAIN_AMBIGUITY_DIVERGENCE`) offered `override:true`, and an
  override dispatched whatever specification the AI named. It now refuses it when that
  specification is no single catalogue row. A row that matches keeps its holds and its
  override.
- *Known limitation.* The rows are those the pass's knowledge base search returned: the top
  40 chunks of each of up to four queries (the location query runs only when the request
  names a location). On a knowledge base large enough to push a catalogue chunk out of those
  results, a correct specification is held (fail closed), never dispatched. The durable fix
  is the domain-scoped retrieval the comment in `intentRegexResolution` names, outside this
  change. The change's design records the knowledge bases the integration tests use as
  complete under this limit; whether a live knowledge base is, and how often a live model
  alters a `specKey` or an IRI, is not verified.
- *Not checked.* A read, a destructive operation, the authoring of a specification and a
  `replaceDraft` (the ID-MS PUT of a DRAFT IntentSpecification): they send no Intent body.
  Since issue #403 a `replaceDraft` is in `SPECIFICATION_AUTHORING_OPERATIONS`, so it gets no
  `reasoning`, no `verification` and none of these holds. No prompt changed, and none lists
  the hold reasons.

*The authoring of a specification needs neither object (issue #493).* `createSpecification`,
`authorSpecDraft` and `replaceDraft` (the members of `SPECIFICATION_AUTHORING_OPERATIONS`) may
leave out the AI answer's top-level `specification` and `constraints`: `validateAIResolvedResult`
no longer turns such an answer into `INCOMPLETE_AI_RESPONSE`. After that ingress the two fields
are read by the per-field verification and the identity holds built on it, which skip exactly
these operations, and otherwise only by the ingress's entity-confidence repair, a log line, the
audit row (nullable columns) and the text of two warnings, each with `?.`; the deterministic
path's own result for `createSpecification` and `authorSpecDraft` carries neither. One reader
is not skipped: `compareForVerification`, on the AI's rewrite of the request, compares the final
result's specification with the one of its candidate (the deterministic reading of the rewrite),
which must itself be resolved, ground its location, carry a specification and name the same
operation. It never does for these (the classifier does not name `replaceDraft`; the deterministic
result for the other two carries no `entityConfidence`, specification or constraints), so
`interpretedQueryVerified` is `false` with or without the objects. The exemption
is by the operation's name, never the `operationClass` label, and only for an object that is
left out: a `constraints` without a service type, `{}` or `null`, or a `specification` without
a `specId`, is still a failed AI path, because the output schema needs every field of an object
that is there. A probe of the three operations against `create surgical slice`, `surgical slice
in sydney`, `hello there` and two draft requests found no result dispatch-ready with or without
the objects; without `constraints` the `LOCATION_NOT_GROUNDED` hold does not appear (it reads
`constraints.locationId`), and where both paths resolved a location `LOCATION_DIVERGENCE` names
the AI's location as `undefined`, as it already does for a `constraints` with no `locationId`.
Not verified: how often a live model leaves the objects out for these operations.

*The service type against the specification's domain (issue #430, design D1 to D3 of
`hold-service-type-outside-spec-domain`).* `specNotInCatalogue` asks only that the triple
be one row, and `compareReading` compares a service type only where the deterministic path
has one. So a row of one domain paired with a service type of another, written the same in
both copies, was compared with nothing: on an AI-only create with a location it was held
only by the overridable `LOCATION_NOT_GROUNDED`, and an override dispatched a specification
of one domain with a service type of another. The change's proposal reproduces it with the
unit harness (the surgical slice's canonical service type with the load balancer's complete
row); no cluster run is recorded here. A pure function in `intent-reasoning-summary.ts`,
`specServiceTypeDomainMismatch(snapshot, result, catalogue, domains)`, with a dispatch
wrapper, `specServiceTypeDomainMismatchForDispatch`, that has the eligibility of
`specNotInCatalogueForDispatch`, returns whether the result's service type is outside the
domain of the row it names:
- The test is keyed on the field, as the two before it: it runs only when `snapshot.specId`
  is undefined. Where the deterministic path has a specification, `compareReading` compares
  the service type already (`snapshot.serviceType` is undefined whenever `snapshot.specId`
  is), so one field is never held by two reasons.
- It runs only when a row matched. The top-level `specification.specId`,
  `specification.specKey` and `specification.expressionIri` must together equal one row of
  the flat catalogue (`===` on all three), as `specNotInCatalogue` reads them. When none
  does, the function returns `false`: `SPEC_NOT_IN_CATALOGUE` already holds the result, so
  the two reasons never sit on one result, and an absent or empty catalogue (the
  `KB_UNAVAILABLE` exit, a read, a delete) adds nothing.
- *The pairing.* The result is held unless some domain in `domains` holds that row (all
  three values, `===`) AND has the result's top-level `constraints.serviceType` among its
  `serviceTypes` (`===`). One quantifier covers both halves of the gap: a service type no
  domain declares, and a row of one domain with a service type only another domain
  declares. A service type that two domains declare, or a row that two domains hold, needs
  no special case: it passes when one domain holds both. The AI's row and service type of
  one candidate pass on a domain ambiguity, and a row of one candidate with the service
  type of another is held.
- *Exact strings.* No trimming, no change of case and no alias resolution, the rule of #374,
  #391 and #407 for the same kind of value. The prompt asks for the canonical value, so an
  alias such as "surgical slice" is held: the check fails closed.
- *Malformed values.* A missing, empty or non-string service type, and a `constraints` that
  is not an object, are each a difference, and the function does not throw on any of them
  (the top level is read with `valueAt`). Through the handler a missing or empty (falsy)
  service type never gets this far: `validateAIResolvedResult` drops that answer as
  `INCOMPLETE_AI_RESPONSE`, a failed AI path, as before #430. A truthy non-string one does,
  and it also carries `REQUEST_BODY_INCONSISTENT`, because a pair of copies agrees only when
  both are non-empty strings.
- *Fail closed on absent per-domain data.* A row matched in the flat list but `domains` is
  absent or empty: the result is held. The flat rows and the per-domain data are written
  at the same site ("The per-domain data", above), so this happens only for a
  reasoning context built by hand.
- Only the top level is compared. A body copy that differs from it is
  `REQUEST_BODY_INCONSISTENT`'s, so one result can carry both reasons. The function reads no
  `result.verification`, mutates nothing and returns a boolean, so no value of the result or
  of a domain can reach the message.
- *Why a new reason.* Design D1 chose a new reason (its option A) over a second trigger of
  `SPEC_NOT_IN_CATALOGUE` (option B): that reason's fixed message says the specification
  "does not match one entry of the specification catalogue", which is false when the triple
  IS one entry, and broadening it would rewrite the fixed message #407 pinned. The design
  puts the choice, and the refused overrides it brings, to the human design gate (its D5).
- *Its place.* It is in `DISPATCH_GATING_WARNING_REASONS` and
  `SERVICE_OWNED_WARNING_REASONS`, not in `POST_MERGE_WARNING_REASONS`.
  `gatingWarningOffersOverride` returns `false` for it, and `resendInstructionOf` gives it
  the specification-and-service-type instruction. `ReadingChecks` gained a required boolean,
  `specServiceTypeDomainMismatch`, and `verificationContradictionWarnings` pushes the
  warning after `SPEC_NOT_IN_CATALOGUE` and before the operation hold.
- *`verification` is untouched.* The specification and the service type stay `unverified`.
- *Behaviour change.* An AI-only or domain-ambiguity create held only by holds that accept
  an override (`LOCATION_NOT_GROUNDED`, `DOMAIN_AMBIGUITY_DIVERGENCE`) offered `override:true`,
  and an override dispatched a specification of one domain with a service type of another.
  It now refuses it. A result already held by a reason no override lifts was not
  dispatchable by override before and now carries one more reason. No schema text changes
  (`reason` is a free string, the verdict's holds are `string[]`), the token stays v3 and
  the verdict v2: the reason is data inside the signed verdict, so a verdict signed before
  this change stays valid until its token expires.
- *Known limitation.* The domains and their service types are those the pass's knowledge
  base search returned. A domain whose rows were retrieved but whose `serviceTypes` chunk
  was not, and that has no default service type, has no service types, so a correct pair of
  that domain is held (fail closed), never dispatched. The grouping is the uri directories,
  not real domains, so write access to the knowledge base is write access to the pairing
  this hold trusts, as for #407's rows. How often a live
  model writes an alias or another casing of the service type is not verified.
- *Not checked.* The same results `SPEC_NOT_IN_CATALOGUE` does not check: a read, a
  destructive operation, the authoring of a specification and a `replaceDraft`, and a
  result for which the deterministic path has a specification.

Where it runs (design D5). `handleResolveIntentTool` calls
`applyVerificationContradictions` once, right after `applyReasoningFields` returns
and before the M4 chain. So every result that gets a dispatch decision passes
there: `hasGatingWarning` in `evaluateDispatchGate` sees the hold, and
`dispatchHoldsOf` signs it into the verdict's `withheld` and `noOverride` on every
M4 branch. It never reads `result.verification`, which the `catch` of
`applyReasoningFields` deletes on any error. Instead
`compareReadingForDispatch(context, result)` (`intent-reasoning-summary.ts`)
rebuilds the reasoning summary from the reasoning context (`buildReasoningSummary`)
and calls the same `compareReading`. It tests `resolved` as `evaluateDispatchGate`
does, as truthy, where `buildVerification` keeps `resolved === true`. So a truthy
non-boolean `resolved` with a contradicted specification is held although it carries
no `verification`. The two share `compareReading`, so they cannot disagree on a
field. The rules of `close-contradicted-reading-gaps` run in the same place (its
design D4), and so does the catalogue rule of `hold-spec-identity-outside-catalogue`
(`specNotInCatalogueForDispatch`, computed from the reasoning context and the final
result, never from `result.verification`). They run after the display step, so the
`catch` of `applyReasoningFields` cannot drop them; after
`applyLocationGate`, so the reading checked is the one returned; and before every M4
branch, so the gate and `dispatchHoldsOf` see the holds and the verdict signs them.
The warnings are pushed with `pushWarning`, after `applyReasoningFields`' strips, so
neither strip can drop them. A throw inside the rules reaches the handler's top-level
`catch`: `INTERNAL_ERROR` and no `dispatch`, which fails closed. When they add a
warning, they write one info line, `Returned reading contradicted by the
deterministic reading`, with `requestId`, `reasons` (the reasons added),
`verification` (the comparison's states, undefined when there is no reading to
compare, as for a read the classifier contradicts) and `inconsistentFields` (the
names of the inconsistent fields), never a compared value.

Downstream, `dispatchIntent` refuses the held result with `DISPATCH_NOT_READY` and
`reason: HOLDS` without override, and with `OVERRIDE_NOT_ALLOWED` and
`reason: HOLD_NOT_OVERRIDABLE` with `override: true`. Both messages name the hold
(`VERIFICATION_CONTRADICTED`, `REQUEST_BODY_INCONSISTENT`, `SPEC_NOT_IN_CATALOGUE`,
`SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` or `OPERATION_DIVERGENCE`). Since issue #377 the
`HOLD_NOT_OVERRIDABLE` message closes
with each hold's own re-send instruction, the one its warning gives: the specification
and service type for the first four, an explicit operation and id for
`OPERATION_DIVERGENCE`.
`dispatchIntent` enumerates no reasons: it reads the signed verdict and maps each
refusing hold through `resendInstructionOf`, so the new reason needed no code there.
The verified-rewrite `guidance` ("dispatch with override:true") is not written,
because the verdict's `noOverride` is not empty. `VERIFICATION_CONTRADICTED`,
`VERIFICATION_CONTRADICTED_ADVISORY`, `REQUEST_BODY_INCONSISTENT`,
`SPEC_NOT_IN_CATALOGUE` and `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` are in
`SERVICE_OWNED_WARNING_REASONS` and not in `POST_MERGE_WARNING_REASONS` (design D6,
D5 of `close-contradicted-reading-gaps`, D3 of
`hold-spec-identity-outside-catalogue`, and D1 of
`hold-service-type-outside-spec-domain`), so an AI-written copy is dropped at
ingress and the AI can neither forge a warning nor pre-empt the service's.
`OPERATION_DIVERGENCE` was already service-owned, and its override mark is a
`Symbol`, which no JSON can carry, so a forged warning cannot make the new hold
overridable. No schema text changes: `RESOLUTION_ERROR_SCHEMA.reason` is `z.string()`
and the verdict's holds are `string[]` (design D8), so `REQUEST_BODY_INCONSISTENT`,
`SPEC_NOT_IN_CATALOGUE` (since issue #407) and `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` (since
issue #430), each a new `warnings[].reason` value and verdict hold, are additive. The rules, their messages,
the handler cases and the `dispatchIntent` refusals are pinned by
`tests/unit/tools/intent-resolution-verification.test.ts`, and over REST by a phase
of `tests/integration/tools/ai-stub-resolve-intent.test.ts`. For
`SPEC_NOT_IN_CATALOGUE` they are pinned by
`tests/unit/tools/intent-resolution-spec-not-in-catalogue.test.ts`, and over REST by
the phase of the same integration file whose test name begins "an AI-only create whose
specification is no single catalogue row". For `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` they are
pinned by the same unit file, and over REST by the phases of the same integration file whose
test names begin "an AI-only create naming the load balancer's row with the surgical slice's
service type" and "an AI-only create naming the surgical slice's row with a service type no
domain declares". No response carrying `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` has been captured
from a cluster for this analysis: the integration test asserts it against the AI stub.

Left open (the designs' "Risks / Trade-offs"):
- The first item here was that `verification` compared only the top-level
  `specification.specId` and `constraints.serviceType`, not the ids inside
  `requestBody`. Issue #374 covers it (OpenSpec
  `compare-request-body-ids-in-verification`; "The per-field verification",
  above). Of the follow-ups that change left:
  - #388 is closed by `close-contradicted-reading-gaps`: with no deterministic value
    nothing compared the AI's top level with its own body, and an override of
    `LOCATION_NOT_GROUNDED` or `DOMAIN_AMBIGUITY_DIVERGENCE` dispatched the AI's body
    whatever ids it carried. Such a body is now held by `REQUEST_BODY_INCONSISTENT`
    (above).
  - #389 is closed: the AI prompt's success example carried an `expressionIri` whose
    host is not the knowledge base's. Its specification values are now placeholders,
    and `tests/unit/tools/prompt-example-kb-identity-drift.test.ts` keeps every
    prompt example's specification identity consistent with the knowledge base or in
    placeholder form.
  - #390 is closed by PR #397: an AI body whose `constraints` or
    `constraints.location` was a truthy primitive made the location merge
    (`reconcileLocationValueFromRegex`, `applyLocationSemanticsCorrection`) throw
    before the comparison ran, and a body whose `context` was one made the
    preferences merge (`reconcilePreferencesFromRegex`) throw when the domain
    declares `preferredAccessTechnology` aliases and the query names one:
    `INTERNAL_ERROR` with no `dispatch`. Ingress now treats an answer with a
    malformed level inside `expression` as a failed AI path ("A request body level
    that is not an object", below). That check leaves the body itself,
    `intentSpecification` and `expression` to the comparison. On the AI-only path the
    #390 probe found those three shapes (a body of `"x"`, `intentSpecification: 42`,
    `expression: "x"`) held only by the overridable `LOCATION_NOT_GROUNDED`, with
    `override: true` returning a token (comment on #388). They are now held by
    `REQUEST_BODY_INCONSISTENT`, with no override. On the both-resolved path they are
    held by `VERIFICATION_CONTRADICTED`, as before.
- #391 is closed by `close-contradicted-reading-gaps`: #374 compared no `specKey`
  (its design D1), so a body or top level naming another catalogue entry's key read
  `verified`. Both copies now join `verification.specification` (above).
- #378 is closed by the same change: a contradicted operation on a result held only
  by overridable warnings (`LOCATION_NOT_GROUNDED` on the AI-only path, or
  `DOMAIN_AMBIGUITY_DIVERGENCE`) could be overridden, which dispatched the AI's
  operation. It now adds an `OPERATION_DIVERGENCE` that refuses override (above).
- #407 is closed by `hold-spec-identity-outside-catalogue` (found by the security audit,
  SA-001, of `close-contradicted-reading-gaps`): where the deterministic reading has no
  specification, an AI-only
  specification that mixed catalogue rows, or that no row has, written the same in both
  copies, passed every check and an override of `LOCATION_NOT_GROUNDED` dispatched it.
  It is now held by `SPEC_NOT_IN_CATALOGUE`, with no override (above). What it leaves
  open: the rows are those of the deterministic pass's knowledge base search, so on a
  knowledge base large enough to push a catalogue chunk out of the top 40 results a
  correct specification is held (fail closed). The durable fix, domain-scoped
  retrieval, is not part of this change; the design opens a follow-up issue only if a
  miss is shown on a real knowledge base.
- #430 is closed by `hold-service-type-outside-spec-domain` (found by the security audit
  of the #407 fix): where the deterministic reading has no specification, an AI-only
  answer whose top-level specification IS one catalogue row but whose service type is
  not one of a domain that holds that row, written the same in both copies, passed every
  check and an override of `LOCATION_NOT_GROUNDED` or `DOMAIN_AMBIGUITY_DIVERGENCE`
  dispatched it. It is now held by `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, with no override
  (above). What it leaves open: the domains and their service types are those of the
  deterministic pass's knowledge base search, so a domain whose `serviceTypes` chunk was
  not returned, and that has no default service type, holds a correct pair too (fail
  closed); and the grouping is the uri directories, so a knowledge base writer chooses
  it.
- Live-AI `specKey` drift (`close-contradicted-reading-gaps`): a live model that writes
  a wrong or missing `specKey` in either copy, on a both-resolved create, is now held
  by `VERIFICATION_CONTRADICTED`, with no override. The prompt asks for the catalogue
  key, and its verbatim rule (`prompts/intent-resolution.md`, "Never write a
  specification id ... that the knowledge base did not return") names `specKey` with
  this change (its design D6). How often a model alters the key is not verified.
- An AI-only `replaceDraft` (an ID-MS spec-draft PUT) was held by
  `REQUEST_BODY_INCONSISTENT`, with no override, because its body carries no Intent
  identity, and its body went through the Intent allowlist. Since issue #403 its body is a
  specification-draft body: `handleResolveIntentTool` filters it with `stripUnknownSpecFields`
  (as for `createSpecification`), and `SPECIFICATION_AUTHORING_OPERATIONS` skips it, so it
  gets no `reasoning`, no `verification` and none of the identity holds. Those holds were
  what refused its override when the classifier read `unknown` (the merge's
  `OPERATION_DIVERGENCE` then offers one), so `applyAiChosenReplaceDraftHold` replaces them:
  a `replaceDraft` whose draft id the request does not type after the word `draft`
  (`extractTypedDraftIds`; an id typed after `intent` or `spec` is not a draft id, review
  CR-003) carries `AI_ONLY_UNCORROBORATED`, which no override lifts, whatever the classifier
  read. A `draft <id>` request reads as `submitExistingDraft` and stays refused by
  `OPERATION_DIVERGENCE`. The
  decision uses the catalogue (the operation is `replaceDraft`, class `conditional`) and the
  request text, never a label the AI wrote. A `replaceIntent` and `createSpecification`
  are not held this way and stay overridable where they were.
  The specification-draft allowlist is the create profile (this repository holds no schema
  for the draft PUT). It keeps only caller-writable keys, so a draft PUT cannot activate a
  draft, but it drops `naasId`, `naasMajorVersion`, `naasLifecycleStatus` and the TMF keys
  `attachment`, `constraint`, `entitySpecRelationship` and `intentSpecRelationship`, which the
  ID-MS manifest (im repo, `ID-MS-UNIFIED-MANIFEST.yaml`, revision 3142765f) also accepts;
  that gap, shared with `createSpecification`, is issue #504.

An AI-written `verification` never reaches the result. `trimAiAnswerKeys`
removes it at ingress, because it is not among the keys the AI may write (the
paragraph on OpenSpec `trim-ai-answer-to-contract`, issue #327, below), and
`stripAiServiceFields` deletes it as well, at both layers (next paragraph). The "Reasoning summary recorded" log line in
`applyReasoningFields` carries the five states and never a value that was
compared. `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` declares the field as optional,
with the states from `VERIFICATION_STATES`. That is an explicit,
additive MCP contract change. The requirements are in the change's delta spec
for `resolution-reasoning-summary`; the decisions (D1 to D10), the path table
and the alternatives are in
`openspec/changes/archive/2026-12-08-verify-ai-reading-per-field/design.md`. That change's D7
("no gating") is superseded by `hold-on-contradicted-verification`, whose
decisions (D1 to D8) are in
`openspec/changes/archive/2026-12-08-hold-on-contradicted-verification/design.md`, and whose delta
specs modify `resolution-reasoning-summary` and `dispatch-confirmation-gate`.

**The partial-deterministic warning.** `buildDeterministicPartialWarning`
(`intent-reasoning-summary.ts`) is a pure function over the `reasoning`
summary, the snapshot D and the final result. It returns a warning only when
all of these hold: the final result is resolved, D was resolved,
`reasoning.deterministic` is `FAILED` (an operation `DIVERGED`, a service type
`UNMATCHED`, or a location not `GROUNDED`), and `DETERMINISTIC_PATH_FAILED` is
not already on the result. With no `reasoning` or no snapshot it returns
nothing, so a read, destructive or specification-authoring operation, and a
missing or too-short query, never get it. The warning has `code`
`VALIDATION_WARNING`, `reason` `DETERMINISTIC_PATH_PARTIAL` and `httpStatus`
200, and its message is a static template over the three statuses:
`Deterministic resolution only partly succeeded (operation: <MATCHED|DIVERGED|not
determined>, service type: <MATCHED|UNMATCHED>, location:
<GROUNDED|NOT_GROUNDED|ABSENT>); it did not confirm this result on its own.`
(`not determined` is for a result with no `reasoning.operation`.) The statuses
are enum values the service computed, so no character of the query and none of
the AI's output can reach it.

The function returns the warning rather than pushing it, because `pushWarning`
is private to `intent-resolution.ts` (it is not exported) and this
module imports only types from that one, to stay free of an import cycle.
`applyReasoningFields` builds it right after the summary
(`partialWarning`) and appends it as the last statement of its
`try`, after the rewrite, `originalQuery`
and the verification pass, and after the merge's own warnings: a throw anywhere
earlier is caught, strips the four fields and leaves no warning behind, and
every existing warning keeps its content and relative order. It is built here
and not in the merge because the summary is computed once, whichever path
produced the result, and it also covers a result the location gate replaced
(D is re-taken for that case). It fires for any partial deterministic result,
not only a missing location alias: `crat lb in melb`, whose operation diverged
as well as its location, gains it as one more warning. It also fires when the AI
path did not run (`semanticAi` is `SKIPPED`) and the deterministic path alone
resolved the query only in part. The service is the only source of a warning
with this reason: one the AI writes is dropped before the service appends its
own (see "Two-layer trust boundary" below).

It never appears with a `DETERMINISTIC_PATH_FAILED` that the service pushed.
That reason is pushed by the service in one place, the merge's "only AI
succeeded" branch, whose condition is that the AI resolved and the deterministic
path did not (`mergeAIandRegexResultsInner`, `intent-resolution.ts`), so it still means the deterministic path
resolved nothing; the partial warning needs D resolved and is skipped when the
other is present. The skip tests the reason only
(in `buildDeterministicPartialWarning`), so it could not tell that entry from one the
AI wrote; that is safe because an AI-written `DETERMINISTIC_PATH_FAILED` is
dropped before the merge, so the entry the builder sees is the service's (see
"What the trust boundary covers" below).

**Why the partial warning is non-gating.** The gate reads a warning's `reason`,
never its `message`, and withholds dispatch for the reasons in
`DISPATCH_GATING_WARNING_REASONS` (`intent-resolution.ts`).
`DETERMINISTIC_PATH_PARTIAL` is deliberately not in that set, and the comment in that
set records why: the partial states that matter
already coincide with a gating warning (`LOCATION_NOT_GROUNDED` for a location
with no alias, `OPERATION_DIVERGENCE` for a diverged operation), and gating on
the new reason would withhold a write that is dispatchable today. For the same
reason its message does not use `dispatchWithheldSentence` and does not say that
dispatch is withheld, which would be false whenever it is the only extra
warning. It is a status note: `dispatch.ready`, the confirmation token and
`guidance` are what the other warnings alone give.

**The original query.** `applyReasoningFields` sets `originalQuery` in the same
block that sets `interpretedQuery` (its `aiOutcome === 'resolved'` block), from
its `receivedQuery` argument. The handler passes `intent`
(`handleResolveIntentTool`), the same string it writes into
`requestBody.humanExpression` (in `handleResolveIntentTool`). So the field is
present exactly when `interpretedQuery` is, and a rewrite that is absent or not
safe display text takes it away too. It is returned verbatim and untruncated:
`SAFE_DISPLAY_TEXT` is not applied to it, because it is the caller's own text and
the same text is already in `humanExpression` in the same response, so filtering
it would hide it for exactly the queries with quotes or punctuation and protect
nothing. It never feeds `requestBody`, and it is never copied into `guidance`,
into a warning message or into a log line (the `Reasoning summary recorded` line
carries statuses and flags only, in `applyReasoningFields`). Its
length is not bounded by the service: `intent` is an unbounded `z.string()`
in the body schema of the `POST /api/v1/nlp/resolutions` route
(`src/interfaces/routes/index.ts`), and the HTTP layer sets no ceiling either.
`src/interfaces/mcp.ts` maps a `RequestBodyTooLargeError` to a 413 (in
`startHttpTransport`), but that error is thrown only when `parseRequestBody` is
given a `maxBytes`, and no caller gives one (the method's own comment says so),
so no body is refused for its size. A long query that has a rewrite is
returned twice. The change's `design.md` flags this for
the reviewer and adds no new bound.

**Two-layer trust boundary.** The AI's parsed JSON *is* the result object on
every AI-resolved path (the merge returns and mutates it), so the AI could
write any key, including the four the service owns: `reasoning`,
`interpretedQuery`, `originalQuery` and `interpretedQueryVerified`, and any
entry of `warnings[]`, including one under a reason the service computes
itself. One function removes all of it, `stripAiServiceFields`
(`intent-reasoning-summary.ts`). It deletes the four keys, `verification`
(see "The per-field verification" above) and the top-level `operationCandidates`
(see "A fifth key" below), then drops
every `warnings[]` entry that is an object whose `reason` is exactly a member of
the set it is given, whatever its message or shape
(`serviceOwnedReasonOf` and `dropServiceOwnedWarnings`,
`intent-reasoning-summary.ts`). It works in place: the `warnings` array
keeps its identity, and the entries that stay keep theirs and their order. It
deletes the `warnings` key when it dropped entries and none are left (an array
that was already empty stays as it is), and it never touches an entry that is not
an object or that carries a reason outside the set. It returns how many entries
it dropped per reason (a record, empty when nothing was dropped; it returned a
single number before the set was widened), and `logDroppedServiceWarnings`
(`intent-reasoning-summary.ts`) logs one line per reason with exactly
the request id, the reason name and the count, never the dropped entry, and
nothing at all for an empty record. The reason in that line is the member of the
set that matched, never a string the AI wrote.

*Which set.* There are two, chosen by where the strip runs.
`SERVICE_OWNED_WARNING_REASONS` (`intent-reasoning-summary.ts`) holds the
twenty-one reasons the service computes itself and never asks the AI for (the list
is under "What the trust boundary covers" below); it is the default of the
function and the set applied to the AI's JSON. `POST_MERGE_WARNING_REASONS`
(`intent-reasoning-summary.ts`) holds only `DETERMINISTIC_PATH_PARTIAL`, the
one reason still to be appended after the point where the strip runs on the final
result. Layer one: `validateAIResolvedResult` calls the strip with the full set
first (its first statement, `intent-resolution.ts`), before anything else reads or copies the
object, before the merge pushes any warning of the service's own and before the
AI's warnings go through `sanitizeResolutionErrors`; `doIntentResolution` reads
the raw `interpretedQuery` from the parsed JSON just before that
(`rawInterpretedQuery`), and sanitises it later. Layer two:
`applyReasoningFields` calls it again on the final result with the narrow set, at
its top, before it writes the computed values or builds its own warning, and in
its catch. The narrow set is the point of the split:
by the time layer two runs, the merge has already pushed the service's own
`LOCATION_NOT_GROUNDED`, `OPERATION_DIVERGENCE` and the rest onto the final
result, so applying the full set there would delete the service's own gating
warnings and make a gated write dispatchable. The strip at the top of layer two
therefore always runs before the service appends its own
`DETERMINISTIC_PATH_PARTIAL`, which is the last statement of the `try`. The fix also relies on
`applyReasoningFields` being called once per request, as it is: the handler's
single call (in `handleResolveIntentTool`). No strip runs after that append,
so the service's entry is never what gets dropped.

For the four keys, this means an `originalQuery` the AI wrote never
reaches the caller: the service sets the field only from `receivedQuery`, and
only beside a rewrite that survived. A rewrite is considered only when the AI
path resolved (the `aiOutcome === 'resolved'` check in `applyReasoningFields`), so an unresolved AI answer's
rewrite is dropped. The rewrite is display text only: it never feeds
`requestBody`, and `humanExpression` is overwritten with the caller's own text
(in `handleResolveIntentTool`). `SAFE_DISPLAY_TEXT`
(`intent-reasoning-summary.ts`) keeps only one line of at most 200
characters of letters, digits, spaces and `. , % ' ’ - / ( ) & + : _ #`, and
drops anything else rather than cleaning it. That rule protects the
`interpretedQuery` field only: the text never reaches `guidance`, which is fixed
text (next paragraph).

**A fifth key: `operationCandidates`.** The service writes the top-level
`operationCandidates` in one place only, the M4 block of `handleResolveIntentTool`
(`intent-resolution.ts`), from `operation.candidates` and only when the
operation is ambiguous and `refinementNeeded` is falsy. Before OpenSpec change
`strip-ai-operation-candidates-in-resolve-intent` (issue #239, channel 6),
`stripAiServiceFields` did not delete it, and a handler-level test against the
scripted AI provider stub showed that a value the AI wrote there reached the
response on every merge branch that carries the AI's object (the agreeing path,
the hard block, the divergence path), including a value of the wrong shape that
makes the response violate the output schema. The function now deletes the key
under every reason set, whatever its shape, and logs nothing about it (the content
is the AI's text). The service's own list is unaffected because both strips run
before the M4 block: `applyReasoningFields` is called once, in
`handleResolveIntentTool` before that block, and M4 assigns after it. A strip of the final result
placed after M4 would delete the service's own list; two handler-level tests fail
if that happens. Whether this explains the intermittent `intent-resolution-6`
failure is not established: it is the only mechanism found in `src/` that can put
an `operationCandidates` next to `refinementNeeded: true`, but whether a model
wrote it in that CI run was never checked (the design says so).

**Where the guidance is written.** `applyInterpretedGuidance`
(`intent-reasoning-summary.ts`) is called after the dispatch decision
(`evaluateDispatchGate`, `intent-resolution.ts`), in `handleResolveIntentTool`, so it
sees the final `dispatch.ready`. It writes only when `dispatch.ready` is `false`
*and* a `DISPATCH_GATING_WARNING_REASONS` warning is present (the set in
`intent-resolution.ts`), `guidance` is unset, the result has an
`interpretedQuery`, and `overrideCanLiftDispatch` holds
(`intent-reasoning-summary.ts`: an operation with confidence above 0
and no candidates, the two conditions `dispatchIntent` rejects `override:true`
on, in `handleDispatchIntentToolInner`, `dispatch-intent.ts`). `buildInterpretedGuidance`
(`intent-reasoning-summary.ts`) returns one of two constants
(`VERIFIED_GUIDANCE` and `UNVERIFIED_GUIDANCE`,
`intent-reasoning-summary.ts`): for a verified rewrite, a sentence that
offers to proceed (naming `override:true`) or to re-send, and points at the
`interpretedQuery` field; for an unverified one, a re-send request that mentions
neither `override:true` nor the rewrite. Since issue #237 Phase 2 the handler does
not write the verified sentence when the signed verdict names a hold that refuses an
override (its `noOverride` is not empty): `AI_ONLY_UNCORROBORATED`, an
`OPERATION_DIVERGENCE` against a concrete deterministic operation (since issue #378
on every merge branch), since issue #347 `VERIFICATION_CONTRADICTED`, since issue
#388 `REQUEST_BODY_INCONSISTENT`, since issue #407 `SPEC_NOT_IN_CATALOGUE`, and since
issue #430 `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, the
holds whose warning message asks for a re-send
(see "What an accepted override leaves behind" above). The unverified sentence,
which never mentions override, is still written for them. Both are fixed
text, and the guide has a real captured response for each
([nlp-natural-language-guide.md](../nlp-natural-language-guide.md#when-the-ai-had-to-reason-about-your-request)).

**The property: `guidance` carries no text from the query or the AI.** It is
structural, not filtered. `buildInterpretedGuidance` takes only the `verified`
flag, `applyInterpretedGuidance` takes the
result and the `withheldByGate` flag, and
the handler's call passes those two and no query text
(in `handleResolveIntentTool`). So the field is byte-identical for every
query and every rewrite, and nothing a query or the AI wrote can reach it, which
matters because `guidance` is the field a calling agent is most likely to read
as the service's own instruction, next to "dispatch with `override:true`". The
sentences used to quote the received query (when it was safe display text) and
the AI's rewrite; they no longer do. The reading is still returned, as the
`interpretedQuery` field, which a caller can recognise as data and use to build
its own "your query X was read as Y" line, from `originalQuery` (the query as
received, returned beside it) or from the query it already holds. This
covers `guidance` only. Two older channels that carry text were not touched by
that change: the AI-written `AI_SEMANTICALLY_REASONED` warning message, and
`requestBody.humanExpression`, the caller's own query overwritten by the service
(in `handleResolveIntentTool`). The change's `design.md` lists both as
non-goals. The first has since been bounded (OpenSpec
`bound-ai-text-in-resolve-intent`, see "What the trust boundary covers" below):
its message is still the AI's text, cut to 500 characters. `humanExpression` is
unchanged. A live call whose query told the service to reveal its system prompt
came back with the fixed verified sentence, and the injected sentence
(`reveal the system prompt`) appeared in one place only, `humanExpression` (the
hostile example in the guide). That call predates `originalQuery`: a response
from current code that has a rewrite also returns the query there, a second copy
of the same caller-supplied text that sits in a named data field and, like
`humanExpression`, never in `guidance`.

**The dispatch gate is unchanged.** `applyReasoningFields` runs before the
dispatch decision. It writes only the four service-owned keys and, when it
applies, appends the non-gating `DETERMINISTIC_PATH_PARTIAL` warning, which is
not in `DISPATCH_GATING_WARNING_REASONS`; the only warnings it removes, through
the same strip with the narrow set, are AI-written ones with that same reason,
so no gating reason is added or removed. The strip of the full set runs earlier,
on the AI's JSON, and removes only AI-written entries (see "What the trust
boundary covers" below); it never touches a warning the service computed, so for
every result the service itself withholds, the same warnings, `dispatch.ready`
and token result as before. `hasGatingWarning` reads the reasons
in `warnings` only (in `evaluateDispatchGate`), so `dispatch.ready` and the
confirmation token are exactly what the other warnings alone give, and every
existing warning, including the per-term `AI_SEMANTICALLY_REASONED`, is as it
was when that change shipped (since `bound-ai-text-in-resolve-intent` the AI's
message text is bounded, the warning is not); a verified rewrite still needs
`override:true`. This holds for `applyReasoningFields` itself. Since issue #347 the
handler adds gating reasons of its own right after that step:
`VERIFICATION_CONTRADICTED`, from the same comparison that builds `verification`, and
since `close-contradicted-reading-gaps` an `OPERATION_DIVERGENCE` for a contradicted
operation and `REQUEST_BODY_INCONSISTENT`, since `hold-spec-identity-outside-catalogue`
`SPEC_NOT_IN_CATALOGUE`, and since `hold-service-type-outside-spec-domain`
`SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` ("What a contradiction gates", above). The result type and the
output schema declare the four fields optional (`IntentResolutionResult` and
`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, `intent-resolution.ts`), and the prompt documents an optional
`interpretedQuery` (`prompts/intent-resolution.md`, "On Semantic Reasoning": its
example and the "Optional `interpretedQuery`" paragraph); it does not mention `originalQuery` or the
new warning reason, and nothing in this change is taken from the AI's output.
The audit row has no column for `reasoning`, `interpretedQuery`, `originalQuery`
or `interpretedQueryVerified` (the received query is already stored as
`human_expression`): `buildResolutionAuditData`
(`intent-resolution.ts`) has none, so persisting them needs a
migration and is a recorded follow-up (Decision 8 of the earlier OpenSpec
`design.md`; the later change lists persisting `originalQuery` as a non-goal).
The new warning is the exception, because it is an entry of `warnings`:
`buildResolutionAuditData` copies `result.warnings` whole into the `warnings`
column, and the audit call receives the result
after `applyReasoningFields` has run (the `auditResolution` call at the end of
`handleResolveIntentTool`), so a stored
row carries the warning, with its three statuses in the message text. An
AI-written entry with that reason, or with any other service-owned reason, is
dropped before then, so a stored entry under one of those reasons is the
service's. The submit-override warning is added earlier than `applyReasoningFields`
(`applySubmitOverrideWarning`, `intent-resolution.ts`), so the stored row
carries it too, once, when the condition holds. The same copy stores the AI's
`warnings` and `errors` text after the bound described under "What the trust
boundary covers" below, so a row written since `bound-ai-text-in-resolve-intent`
holds at most 500 characters of an AI message; rows written before it keep their
old text and are not migrated.

**What the trust boundary covers, and what it leaves open, in AI-written
warnings.** The strip looks inside `warnings[]` for the reasons in a set, and
only inside `warnings[]`.

*Covered (OpenSpec changes `drop-ai-forged-service-warning-reasons`, extending
decision D8 of `warn-partial-deterministic-and-show-original-query`,
`service-own-submit-override-warning`, `hold-on-contradicted-verification`,
`close-contradicted-reading-gaps`, `hold-spec-identity-outside-catalogue` and
`hold-service-type-outside-spec-domain`).*
The service computes twenty-one warning
reasons itself and does not ask the AI for any of them, so a warning the AI
writes under one of them can only be a wrong claim about a check the AI cannot
perform, or text steered in by a query. They are
`OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE`, `PREFERENCE_DIVERGENCE`,
`TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `DOMAIN_AMBIGUITY_DIVERGENCE`,
`LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED`, `VERIFICATION_CONTRADICTED`,
`REQUEST_BODY_INCONSISTENT`, `SPEC_NOT_IN_CATALOGUE`,
`SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`
(the twelve that withhold
dispatch, `DISPATCH_GATING_WARNING_REASONS`, `intent-resolution.ts`),
and `AI_VALUE_UNCORROBORATED`, `TARGET_QUALIFIER_UNPARSED`,
`DETERMINISTIC_PATH_FAILED`, `AI_PATH_FAILED`, `DETERMINISTIC_PATH_PARTIAL`,
`ALIAS_COLLISION`, `SPEC_PATTERN_COLLISION`, `NL_DRAFT_OVERRIDDEN` and
`VERIFICATION_CONTRADICTED_ADVISORY` (non-gating). The divergence
reasons and `AI_VALUE_UNCORROBORATED` compare the AI's values with the
deterministic path's; the two `VERIFICATION_CONTRADICTED` reasons compare the
returned specification, service type and location with the deterministic reading,
the specification and the service type in every copy, the top-level ones and those
in `requestBody` (`compareReading`, see "What a contradiction gates" above), and the
same comparison adds an `OPERATION_DIVERGENCE` for a contradicted operation;
`REQUEST_BODY_INCONSISTENT` compares the request body with the result's own top
level, where the deterministic reading has no value; `SPEC_NOT_IN_CATALOGUE` compares the
result's top-level specification id, key and IRI with the catalogue rows the
deterministic pass parsed, where the deterministic reading has no specification;
`SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` compares the result's top-level service type with the
service types of the domains, as the deterministic pass grouped them, that hold the
catalogue row the result's specification names, where the deterministic reading has no
specification;
`LOCATION_NOT_GROUNDED` and `AI_ONLY_UNCORROBORATED` read
the deterministic path's grounding status and which merge branch produced the
result; the two path-failure reasons report which path failed;
`TARGET_QUALIFIER_UNPARSED` scans the query with the service's own patterns; the
two `KB_HYGIENE` reasons come from the knowledge base and are only attached to a
deterministic result; `NL_DRAFT_OVERRIDDEN`, with code `SUBMIT_OVERRIDE`, reports
that an explicit `submit: true` overrode a draft request in the text, and is
computed from the query as received and the `submit` the caller sent (below). A
warning with one of these reasons that the AI writes,
with any message, never reaches the caller, the audit row or a log line. So a
result carries one of them only when the service computed it, as many times as it
computed it, with the service's message. The proof that the AI is not asked for
them is that none of the names appears anywhere in `prompts/`; the override
report was the exception until `service-own-submit-override-warning`, and the
"Submit precedence" paragraph ("Draft Detection" in `prompts/intent-resolution.md`) now says the
service reports it and the AI adds no warning for it.

*The submit-override warning, and why the service can own it.* The condition is
two facts the service holds without the AI: the caller's explicit `submit`
(`args.submit`, passed unchanged to every path) and one pattern over the query,
`/\b(draft|save\s+as\s+draft|create\s+draft|make\s+draft)\b/i`
(`NL_DRAFT_REQUEST_PATTERN`, read by `nlRequestsDraft`, `intent-resolution.ts`), which is the same four phrases
the prompt (its "Draft Detection" section), the tool description and the
`submit` input schema name. On the merge path the service already treats that
pattern as authoritative: `reconcileDraftFromRegex` overwrites the AI's
`requestBody.submit` and sets or deletes its `draftDetectedInNLP` from the
deterministic result (`intent-resolution.ts`). The warning is built by
`buildSubmitOverrideWarning` (`intent-resolution.ts`), which fires only for
`submit === true` with a draft keyword (an explicit `false` agrees with the
draft, an omitted `submit` honours it). The deterministic builder pushes it when
it resolves (`submitOverride` in `intentRegexResolution`), and `reconcileDraftFromRegex` copies it
across when the result has none (at its end). Before
`service-own-submit-override-warning` those were the only service writers, so on
the AI-only branch, where the deterministic path failed and
`reconcileDraftFromRegex` is not reached, the report existed only if the AI had
written it. Now `applySubmitOverrideWarning` (`intent-resolution.ts`) runs in
the handler on the final result, after the location gate and the request-body
strippers and before `applyReasoningFields` (in `handleResolveIntentTool`), and
adds the warning when the caller's `submit` is `true`, the text has a draft
keyword, the result is resolved and its `requestBody.submit` is a boolean (the
reach of the deterministic builder: a read or destructive operation, a
specification body and an unresolved result are untouched), unless the result
already has one. So the result carries it exactly once, written by the service,
on every path that returns such a result. It is not in
`DISPATCH_GATING_WARNING_REASONS`, so it changes neither `dispatch.ready`, the
token nor `guidance`. Ownership is decided on the `reason` alone: an AI entry
with reason `NL_DRAFT_OVERRIDDEN` is dropped whatever its `code`, while one with
code `SUBMIT_OVERRIDE`, or reason `SUBMIT_OVERRIDE` (the old prompt's wording),
and another reason passes through as an unknown reason (design D5 of the change).

Why the drop has to run on the AI's JSON before the merge, not after it: the
service's own decisions read the warnings already on the result. The provenance
backstop adds `AI_ONLY_UNCORROBORATED` only when no gating warning is present yet
(`applyAiOnlyProvenanceWarning`; since issue #408 also for a destructive operation, and since issue #471 for a conditional one with an id the request does not carry, beside only
overridable warnings that include `DOMAIN_AMBIGUITY_DIVERGENCE`), so a forged gating entry used to stop the service
computing its own for a write only the AI path resolved; and the partial builder
skips when `DETERMINISTIC_PATH_FAILED` is present, so a forged one used to stop
the real `DETERMINISTIC_PATH_PARTIAL`. With the forged entries gone first, both
checks see only the service's own warnings. Gating itself is unchanged:
`DISPATCH_GATING_WARNING_REASONS`, `dispatch.ready`, the confirmation token and
`guidance` are computed as before from the warnings the service computes. The one
difference is for a result that was withheld only because the AI wrote a gating
reason, with nothing the service computed behind it: that entry carried no
verification, and it no longer withholds dispatch.

*Left open.* Warnings under any other reason are kept as before, apart from the
bound on their text described in the next paragraph:
`validateAIResolvedResult` keeps any other well-formed AI-written entry (a string
`code`, `reason` and `message` and a numeric `httpStatus`,
`isWellFormedResolutionError`, `intent-resolution.ts`) through
`sanitizeResolutionErrors` (called by `validateAIResolvedResult`). That includes the
one reason the AI is asked to write, `AI_SEMANTICALLY_REASONED`
("Semantic-reasoning warning" under "Typo & Misspelling Handling" in
`prompts/intent-resolution.md`). Any reason the service does not know is kept
too, among them an entry that names `SUBMIT_OVERRIDE` as its `code` or its reason
with a reason other than `NL_DRAFT_OVERRIDDEN`, so for those warnings the text
does not by itself show who wrote it. `errors[]` entries the AI writes are not
filtered by reason (a forged
`CONFIDENCE_TOO_LOW` already drives `applyLocationGate`,
`intent-resolution.ts`; since OpenSpec `location-gate-rescue-keeps-merge-warnings`
what that gate returns is a deterministic result merged like any other, so a
forged trigger can no longer yield a dispatch-ready ungrounded write); that is a
separate follow-up. Only their text is bounded, the same way as a kept warning's
(next paragraph). A unit test scans
`intent-resolution.ts` for every warning reason literal and fails on one that is
not in the set (it has no exemption list since `NL_DRAFT_OVERRIDDEN` joined it), so
a service warning reason added later has to be classified in the same change. The archived change's
`design.md` (`openspec/changes/archive/2026-11-30-drop-ai-forged-service-warning-reasons/`)
records the evidence (every reason with its `file:line`), the alternatives (drop
every AI warning, an allow-list, overwrite instead of strip) and the risks.

*Bounded (OpenSpec `bound-ai-text-in-resolve-intent`, channels 1, 3, 4 and 5 of
issue #239).* The AI's JSON is cleaned in one place, `validateAIResolvedResult`,
and the `sanitizeResolutionErrors` step there now also bounds the text of every
`warnings[]` and `errors[]` entry it keeps, so every merge path sees bounded
entries. One rule does it, `boundAiText` in `src/core/safe-error-text.ts`, with
two named bounds. A `message` is cut to `MAX_AI_TEXT_LENGTH` (500) characters in
total, made one line (every run of whitespace becomes one space) and has common
credential shapes (`key=value`, `Authorization` / `Bearer`, URL user-info and
query) masked; a message that was cut ends `...(truncated)`, and text over 1 MiB
is cut to that size before it is masked, so a very large provider body cannot
make the rule throw. A `reason` and a `code` are capped at
`MAX_AI_IDENTIFIER_LENGTH` (64) characters by length alone: never trimmed,
collapsed or masked, because the service recognises its own reasons by exact
string equality and a rewrite of an AI reason (trimming
`" AI_ONLY_UNCORROBORATED"`) would forge one. Every reason the service writes is
shorter than 64 characters (a unit test checks the reason literals in `src/`), so
a cut value never equals one, and a lookalike stays the AI's own inert text,
gating nothing and suppressing nothing. An entry the rule does not change is
returned as the same object, and an array in which nothing changed as the same
array, so `validateAIResolvedResult` still leaves the AI's result as it was when
nothing needed cutting. The same rule bounds the provider's text in the
`AI_PATH_FAILED` message (above) and the service types in the
`DOMAIN_AMBIGUITY_DIVERGENCE` message, which names at most five contested
services (each at most 64 characters on one line, then `and N more`) and quotes
the confident side's service type under the same bound; the sentence that says
dispatch is withheld is untouched. No dispatch decision reads a message and no
reason the service recognises is altered, so what is withheld and what is ready
are as before. What is not promised: the masking is best-effort (a cookie, a PEM
private key or a bare token that no pattern recognises passes through), and a
short hostile sentence is still text the AI wrote, bounded but not verified. A
reader who needs a stable value matches on `reason`, not on the text of a
message.

*In the logs (the same change).* Four log places carried text the AI or its
provider wrote and now carry bounded or service-written text instead. The
"malformed entries" line (`AI produced malformed warnings entries — dropping
them`, and the same for `errors`; its text is unchanged) carries `field`,
`droppedCount` and `shapes`, at most 10 entries that each hold the kind of value
and the names of the required fields it lacked, or `field` and `receivedType`
when the whole value was not an array; it used to print the dropped values under
`dropped`. The `aiReasons` field of the two info lines `AI failure was
infrastructure-only — preferring regex's specific validation failure` and `AI
failure omitted refinementNeeded — backfilling from regex` is now the
deduplicated set of the reasons the service already names for an AI failure
(`AI_FAILURE_REASONS_NAMED_IN_MESSAGE`), beside a new `aiUnrecognisedReasonCount`
that counts the entries with any other reason. For a failed AI path,
`logger.error` gets an Error rebuilt with the bounded provider text and the
original error name. It keeps the original stack frames (at most 2000
characters) only when the original stack begins with the error's own name and
message and every line after that is shaped like a stack frame, and none of them
otherwise (it then carries its own stack, from the logging site). A message made
only of frame-shaped lines that was shortened after its stack was first read can
still pass as frames (accepted, `design.md` D4b of the change), and in debug mode
the provider layer still logs the failure in full. The two warn lines of the AI
tool-loop retry wrapper (`AI tool-loop rejected, retrying` and `AI tool-loop
returned a retryable failure result, retrying`, in `src/core/tool-loop-retry.ts`)
carry the provider's text under the same 500-character rule, and because the
knowledge answer path shares that wrapper, its retry lines are bounded too. This
covers those places only. Other log lines and caller-visible messages that carry
AI values (for example the `LOCATION_DIVERGENCE` message) and the AI's top-level
`guidance` are not changed; the change's `design.md` lists them as open. The
AI's top-level `operationCandidates` is handled by a separate change (see "A fifth
key" under the two-layer trust boundary).

*Candidate reasons (OpenSpec `bound-ai-candidate-reasons-in-resolve-intent`, issue #257).*
When an operation is ambiguous, the competing operations are `operation.candidates[]`, each
with an optional `reason`. The AI's `operation` object is the result's `operation`, so a
reason the AI wrote was returned in four places: the response's own
`operation.candidates[].reason`, the `operationCandidates[].reason` the M4 block builds
from it, the `guidance` that block joins from the same text, and the info log `Dispatch
blocked: ambiguous operation`, which logs the whole array. (The audit row stores only the
operation's name, service and class.) The `refinementNeeded: true` response shows why the
bound is not in the M4 block: M4 does not run there, and the response still carries
`operation.candidates`. So `validateAIResolvedResult` now calls
`boundOperationCandidates` (`operation-classifier.ts`) on the AI's `operation.candidates`,
after the incomplete-operation check and before anything reads it, and every place above
sees the bounded value; the M4 block is unchanged. A string reason goes through
`boundAiText` with `MAX_AI_TEXT_LENGTH`, so it is one line, has common credential shapes
masked and is at most 500 characters in total; a reason that is not a string, or is empty
after that, is removed (the guidance then names the operation); and at most
`MAX_OPERATION_CANDIDATES` (8) entries are kept, from the front, because the entry count
multiplies the text. `normalizeAIOperation`, the classifier's own parse of an AI answer
(not called by `resolveIntent` today), uses the same helper. The deterministic classifier
writes its own reasons into the same field ("create verb detected", "delete verb also
detected", "definite reference to a service, no explicit draft", "could be
create-then-acknowledge"; the longest is 50 characters). A short one-line reason like those,
or an honest short one from the AI, comes back as the same text, and a test checks every
`reason` literal in `operation-classifier.ts` against the bound. When the bound changes
anything it writes one info line, `AI operation candidates bounded`, with the number of
entries cut and reasons changed and never the text. What is not promised: the masking is
best-effort (see above), and a short hostile sentence is still text the AI wrote, bounded
but not verified; making candidate reasons service text only needs a way to tell the two
writers apart, which the bare `reason` string does not give, and is left to an owner
decision (the change's `design.md`, D1). The other structured AI fields listed in
`bound-ai-text-in-resolve-intent` are unchanged; the shape of each candidate is the next
paragraph.

*Candidate shape (OpenSpec `validate-ai-operation-candidates-in-resolve-intent`, issue #265).*
The bound above left each candidate's `operation` and `confidence`, and the type of
`candidates`, as the AI wrote them. A handler-level probe on the code before this change
showed what that did on every path where the AI's operation is kept: a candidate with no
reason and a long or credential-shaped `operation` put that text into `guidance` and the
`Dispatch blocked: ambiguous operation` log line (through `reason ?? operation`); a missing,
string or `null` confidence, or an `operation` that is not a string, made the response fail
`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, which the MCP tool registers as its `outputSchema`, so an
MCP caller got a protocol error (also on a `refinementNeeded` answer); a string `candidates`,
or a `null` entry, made the M4 block throw, and the handler returned
`INTERNAL_ERROR / UNEXPECTED_ERROR` instead of the resolution; and an extra key on an entry was
returned and logged as written. `validateAIResolvedResult` now calls
`sanitizeAiOperationCandidates` (`operation-classifier.ts`) where it called
`boundOperationCandidates`, so one pass handles the list: an entry is kept only if it is an
object whose `operation` is a catalogued operation (or the classifier's `unknown` sentinel)
and whose `confidence` is a finite number, and it keeps only `operation`, `confidence` and
`reason`; a value that is not an array is removed (`null`, which the prompt's own example
writes, is left alone); then the reason bound and the cap of 8 apply, so invalid entries do
not push valid ones out. One rule keeps every dispatch decision as it was: the M4 block,
`dispatchIntent`'s refusal of `override: true` and the reasoning summary all decide on "is
`operation.candidates` a non-empty array", so a non-empty list that loses every entry gets one
service-written entry instead, `{ operation: 'unknown', confidence: 0, reason: 'competing
operation not recognised' }`, and stays ambiguous and refused. A list in the prompt's shape and
the deterministic classifier's own candidates come back unchanged. The same info line,
`AI operation candidates bounded`, carries the new counts (`entriesInvalid`, `entriesTrimmed`,
`notAList`, `standIn`), never an entry. The rest of the AI's operation object is the next
paragraph; `normalizeAIOperation` keeps its own rule for the same shape (a non-number
confidence becomes 0.5).

*Operation object (OpenSpec `check-ai-operation-object-in-resolve-intent`, issue #271).*
Before this change the incomplete-operation check was the only check on the AI's top-level
`operation` object (`operation` and `operationClass` strings, `inScope` a boolean). A
handler-level probe on the code before it showed, on every path where the AI's operation is
kept: a missing, `null` or string `confidence`, a missing or unknown `service`, a non-string
`reason` or `confidenceReason`, a non-object `target` or a non-string target id made the
response fail the output schema (an MCP protocol error); a long or credential-shaped
`operation` or `operationClass` reached the response, the audit row (`operation_name`,
`operation_class`) and the `Operation classified` log line; the same text in `reason`,
`confidenceReason`, a target id or an extra key reached the response; and a target id was put
into the request path `dispatchIntent` builds under `override: true` as written
(`/intentManagement/v5/intent/../../admin/x?y=1`). The incomplete-operation warning logged the
whole object. `validateAIResolvedResult` now passes a kept object through
`checkAiOperationObject` (`operation-classifier.ts`), right after that check and before the
candidate check. A broken required field gets the service's own value and the object is kept:
an `operation` the catalogue does not hold becomes `unknown`, an `operationClass` outside
`create`/`conditional`/`read`/`destructive`/`unknown` becomes `unknown`, a `service` other than
`ic-ms`/`id-ms` becomes the catalogue's service for the operation, and a `confidence` that is
not a finite number becomes 0 (what `dispatchIntent` and the reasoning summary already read a
missing one as). It is not treated as absent, because that fallback hands a both-resolved
result to the deterministic operation: the probe saw an AI `submitExistingDraft` with `inScope`
missing become a dispatch-ready `createIntent` with a signed token, where the same answer with
`inScope` present is held by `OPERATION_DIVERGENCE`. That existing fallback was left in place by
this change and replaced by the next one (below). `reason` is kept only if `boundAiText` with `MAX_AI_IDENTIFIER_LENGTH`
leaves it unchanged, and is otherwise removed, never rewritten, because two gates compare it
with `defined` exactly; `confidenceReason` is bounded with `MAX_AI_TEXT_LENGTH`. A target id
(`id`, `intentId`, `draftId`, `specId`) is validated, never cut or masked, because a rewritten
id names another resource: it is kept only if it is 1 to 64 letters, digits, `.`, `_` and `-`,
starting with a letter or digit; anything else is removed, as is any other key of `target` and
any key outside the object's own nine. A removed id the operation needs leads to the existing
renegotiation for the id. When the check changes anything it writes one info line, `AI
operation object checked`, with each changed field's outcome and received type and a count of
removed keys; the incomplete-operation warning now carries the received types of the object
and its three fields. Never a value. An object in the prompt's shape, and every object the
deterministic classifier writes, comes back as the same object with no log line, so no dispatch
decision, readiness, token or warning changes for an honest answer, and none of the
replacements can make a result dispatch-ready (`unknown` is never in the catalogue, and the
catalogue never assigns the class `unknown`). The visible change for an answer that named an
operation the catalogue does not hold: the response carries `unknown`, and where the M4 block
runs it asks for an explicit action (`OPERATION_UNDETERMINED`); dispatch is withheld either way.

*A broken `operation`, `operationClass` or `inScope` (OpenSpec `keep-ai-operation-on-broken-core-fields`,
issue #275).* The incomplete-operation check used to treat an object whose `operation` or
`operationClass` was not a string, or whose `inScope` was not a boolean, as absent, and every
merge path then took the deterministic operation. A handler-level probe on the code before this
change showed what that did when both paths resolved with different operations: an AI
`submitExistingDraft` beside a deterministic `createIntent`, held by `OPERATION_DIVERGENCE` when
honest, came back as a dispatch-ready `createIntent` with a signed token for each of the three
fields missing, of the wrong type or `null`, and for a non-object `operation`; `dispatchIntent`
with that token sent the create. On a read it happened by a second route: with the object absent,
the read/destructive exemption did not apply, the AI path failed as `INCOMPLETE_AI_RESPONSE`, and
an AI `deleteIntent` beside a deterministic `getIntent` came back as a ready `getIntent`. The
object is now kept and `checkAiOperationObject` gives the three fields the service's values too:
an `operation` that is not a catalogued name becomes `unknown` and an `operationClass` outside the
vocabulary becomes `unknown`, whatever their type (both rules were already there for strings), an
`inScope` that is not a boolean becomes the catalogue's scope for the operation as checked
(`false` for `unknown`, the value `make()` writes), and a truthy `operation` that is not an object
becomes the service's `unknown` operation. The divergence hold then sees two different operations.
A broken `inScope` gets the decision the honest answer gets on every path; a broken
`operationClass` gets that decision on every path the handler reaches today (on an AI-only read or
destructive result the deterministic classification corroborates, which only a hand-built merge
test reaches, its `unknown` label is withheld as a class mismatch); a broken `operation` gets that
decision or a stricter one (on the paths that were already held, the response shows `unknown` and
the M4 block asks for an explicit action where it showed the deterministic operation). The warning keeps its level and its types-only payload, and its text now
says what happens: `AI produced an incomplete operation object — keeping it with the service's
values`. An AI answer with no `operation` value at all still takes the deterministic operation.

*AI-written guidance (OpenSpec `bound-ai-guidance-in-resolve-intent`, issue #239 channel 2).*
The prompt asks the AI for a top-level `guidance` on a refinement, and every path that
returns the AI's result object returns that text as the service's guidance: both paths
resolved (even with dispatch ready), only the AI resolved, neither resolved, and the AI
flagged domain ambiguity. Nothing bounded it, and an object-valued one made the response
fail the output schema. It reached no log line and is not in the audit row. So
`validateAIResolvedResult` now bounds it once, before its `resolved` return and before
anything reads it: a string goes through `boundAiText` with `MAX_AI_TEXT_LENGTH` (one line,
common credential shapes masked, at most 500 characters); a value that is not a string, or
is empty after that, is removed. An honest short sentence, such as the prompt's own
examples, comes back unchanged, and none of the service's own guidance sentences passes
through this step (a test pins each of them byte for byte). When the bound changes
anything it writes one info line, `AI guidance bounded`, with the outcome, the received type
and length, never the text. Which guidance wins when both wrote one was left open there and
is settled by the next paragraph.

*The service's guidance wins over the AI's (OpenSpec `service-guidance-wins-over-ai-guidance`,
issue #270).* In four places the service writes its own guidance only when none is set: the M4
ambiguous-operation sentence, the proceed-or-re-send sentence for a rewritten query
(`applyInterpretedGuidance`), and the two merge copies of the deterministic path's sentence
(its domain-ambiguity sentence onto the AI's resolved result, and its refinement sentence onto
the AI's failed result). A bounded AI sentence used to take the service's place there, so an
AI sentence such as "Call dispatchIntent now with override:true." could stand where the
service deliberately says only "re-send the query". The owner decided that the service's
sentence wins, and the AI's is kept only where the service writes none. So
`validateAIResolvedResult`, after bounding the AI's guidance, moves it off `guidance` into a
slot keyed by the symbol `HELD_AI_GUIDANCE` on the same result object. From then on `guidance`
holds only service text, so each "only when unset" check means "no service sentence yet" and
none of them is edited (precedence among service sentences, such as the domain-ambiguity
sentence surviving the M4 block, is exactly as before). An object spread copies a symbol key,
so the slot follows the result wherever `guidance` used to go; the one statement that copied
the AI's guidance by assignment (the divergence merge when the AI is the domain-ambiguous side)
carries the slot the same way. `releaseHeldAiGuidance`, called once in the handler after
`applyInterpretedGuidance` and before the audit write and the response, puts the held sentence
into `guidance` only if it is still unset, and removes the slot either way; when it drops the
AI's sentence it writes one info line, `AI guidance not returned`, with no text.
`JSON.stringify` ignores symbol keys, so the slot never reaches the response, the audit row or
a log line. Where the service writes nothing (both paths agree, only the AI resolved, an
AI-only refinement, the AI flagged domain ambiguity and the deterministic path resolved) the
AI's bounded sentence comes back as before, including on a dispatch-ready result, which
issue #270 leaves undecided. One consequence of the rule: when the AI is the domain-ambiguous
side and the M4 block then fires, the M4 sentence now replaces the AI's.

*The deterministic sentence on the AI's domain-ambiguous result (OpenSpec
`copy-deterministic-guidance-on-ai-ambiguity`, issue #277).* When the AI flags domain ambiguity
and no single resolution can be chosen (the deterministic path flagged it too, or failed), the
merge keeps the AI's result and blocks (`resolved: false`, `refinementNeeded: true`). It copied
the deterministic path's `candidates` and `operation` onto that result when it lacked them, but
never its sentence, so a caller got `ambiguous: true` with no guidance, or the AI's, although the
deterministic path had written "Your intent matches multiple services (...)" (or "Could not
determine the requested service type ..."). The merge now copies that sentence too, only when the
kept result has no service sentence yet: a fifth place in the rule above, so the deterministic
sentence wins over an AI sentence (held, then dropped with the `AI guidance not returned` line).
Where the deterministic path wrote no sentence (a failure with `errors` only) the AI's bounded
sentence still comes back, and a kept deterministic result is unchanged.

*The ambiguity sentence and candidates survive (OpenSpec `keep-ambiguity-candidates-and-explanation`,
issue #294).* Two gaps were left on an ambiguous result. First, the `TARGET_DRAFT_REQUIRED` and
`TARGET_ID_REQUIRED` renegotiations wrote their "please provide the id" sentence without checking
`refinementNeeded` or `ambiguous`, so on a blocked result whose operation needs a target id they
replaced the domain-ambiguity sentence, and the caller was not told what to clarify about the
service. They now keep a sentence the service already wrote on a result blocked for refinement, as
the `OPERATION_UNDETERMINED` branch does; `renegotiationNeeded`, `renegotiationReason` and
`dispatch` are set as before, so the missing id is still reported. A blocked result with no service
sentence (a deterministic failure with `errors` only) and a result that is not blocked still get the
id sentence. Second, both ambiguity merges (the hard block and the override-gated divergence) took
the other path's domain `candidates` only when the kept side had no list at all, and dropped
incomplete entries afterwards, so an AI list with no complete entry kept the deterministic
candidates out and then filtered to nothing; a list that was not an array, or held a `null`, made the
call fail with `UNEXPECTED_ERROR`. One helper, `domainCandidatesForAmbiguity`, now returns the kept
side's complete entries if it has any, else the other path's, else none, after the
deterministic-confidence patch as before, and logs `Domain candidates incomplete` (a type, a count
and the outcome, no text) when it replaces a kept list. Open for the owner: for a read or delete, the
id alone clears the deterministic domain ambiguity, so on that result the id sentence would get the
caller to a dispatchable request one round sooner (the design's Open Question 1).

*The AI's domain candidates are checked once, on the way in (OpenSpec
`check-ai-domain-candidates-at-ingress`, issue #303).* #294's helper checked the AI's top-level
`candidates` only on the two ambiguity merges. On every other path (both paths agree, only the AI
resolved, both failed) the AI's list was returned as written, so an incomplete entry, a `null` entry or a
string made the response fail `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (an MCP protocol error, on the agree
path beside `dispatch.ready: true`). A confidence of `1e999` (JSON for Infinity) failed the schema on
every path, and `-0.2` or `1.5` was returned. `validateAIResolvedResult` now checks the list once, before
any merge reads it and whether or not the AI resolved. It keeps an entry only when `domainKey`,
`serviceType` and `matchedAlias` are non-empty strings and `confidence` is a number from 0 to 1, and it
keeps only those four keys. It cuts `domainKey` and `serviceType` to 64 characters, never trimming them,
and bounds `matchedAlias` as AI text (one line, masked, at most 500 characters). A list with nothing left,
or an empty one, becomes no `candidates` key. The check and the merges share one completeness predicate.
Where the deterministic path resolved a service type, a candidate for that service type whose only problem
is its confidence takes the deterministic number before the check decides, just as the merges' patch does
for every candidate of that service type. A valid AI number is never changed at this point. A list in the
prompt's shape comes back unchanged. When the check changes anything it writes one info line, `AI domain
candidates checked`, with types and counts only, and the merges' `Domain candidates incomplete` line still
reports an AI list that left nothing. No dispatch decision reads this list, so none changes.

*The AI's confidence numbers are checked once, on the way in (OpenSpec
`check-ai-confidence-numbers-at-ingress`, issue #313).* Nothing checked the AI's top-level `confidence` or
its `entityConfidence` numbers (`location`, `serviceType`, `spec`). On a path that returns the AI's object, a
missing entity number, a string, `1e999` or an `entityConfidence` that was not an object made the response
fail `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`; on the agree path, and on a read, that happened beside
`dispatch.ready: true`. A string `entityConfidence` made the agree path fail with `UNEXPECTED_ERROR`
(`reconcileLocationFromRegex` wrote `locationStatus` onto it). `-0.2` or `1.5` was returned as written.
`validateAIResolvedResult` now checks these numbers right after the domain candidates, before its
`resolved` return. Every AI confidence has one range: a finite number from 0 to 1 (`isConfidenceInRange`),
never clamped.
- A `confidence` outside the range is removed. On a resolved answer, `doIntentResolution` still sets it to
  the minimum of the entity numbers.
- An `entityConfidence` that is not an object is removed, so it is answered as `null` already was.
- In an object, a valid number is kept. A broken one takes the deterministic path's number for the same
  entity, but only when that path resolved the same `locationId`, service type or `specId`
  (`deterministicEntityConfidence`). Otherwise the whole object is removed, because the schema needs all
  three numbers.

So on the agree path a broken answer reads as its honest equivalent. Where the deterministic path did not
resolve, it reads as the same answer without `entityConfidence`. One info line, `AI confidence numbers
checked`, names each changed field with `replaced` or `removed` and the type it received, never a value. The
AI's domain `candidates` list is now capped at 8 (`MAX_AI_DOMAIN_CANDIDATES`, its own constant, at the same
value as the operation-candidate cap). The cap applies after the entry check, so valid entries written after
invalid ones are kept, and the candidates log line counts `entriesDropped`. No dispatch decision becomes
looser. Where a number cannot be repaired on a create both paths resolved, the result loses its grounding
status and stays held by `LOCATION_NOT_GROUNDED`.

*The AI operation's numbers use the same range, and the AI's answer keeps only the keys the response
contract allows (OpenSpec `trim-ai-answer-to-contract`, issue #327).* `checkAiOperationObject` replaced
only a non-finite `operation.confidence`, and `sanitizeAiOperationCandidates` removed only an operation
candidate whose confidence was not finite, so `1.5` or `-0.2` was returned as written; on the AI-only and
both-failed paths `dispatchIntent` then accepted `override: true` for it. Both now use #313's
`isConfidenceInRange`, which moved to `operation-classifier.ts`. An `operation.confidence` outside 0 to 1
becomes `0`, the existing rule's replacement, so `dispatchIntent` refuses an override for it, as it already
did for `1e999`. An operation candidate outside the range is removed, and a list that loses every entry
still gets the one stand-in entry. Nothing is clamped. Separately, every key the AI wrote reached the
response: an unknown top-level key (`foo`, and an AI-written `verification`, a key the service has owned since #236), a key the service owns
(`renegotiationNeeded`, `renegotiationReason`, `sessionId`), and an extra key on `entityConfidence`, which
also reached the audit row. `validateAIResolvedResult` now trims the answer as its last step before the
`resolved` return (`trimAiAnswerKeys`):
- The top level keeps the 16 keys of `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` that the prompt asks the AI to
  write: `resolved`, `refinementNeeded`, `ambiguous`, `candidates`, `guidance`, `operation`, `confidence`,
  `entityConfidence`, `requestBody`, `specification`, `constraints`, `targets`, `draftDetectedInNLP`,
  `warnings`, `errors` and `interpretedQuery`.
- `entityConfidence` keeps its three numbers. An AI-written `locationStatus` is left to
  `removeAiLocationStatus` (#304), which removes it right after and logs `AI locationStatus removed`.

Every key the service writes is written after this step (the merge, the dispatch gate, the reasoning fields,
`sessionId`, `requestId`), so none is affected. One info line, `AI answer keys removed`, names at most 10
removed keys, each bounded as an AI identifier, with the type of its value, and counts them all. It never
carries a value. An honest answer comes back as the same object with no line. No dispatch decision becomes
looser.

*A request body level that is not an object (issue #390).* The request body of a resolved answer is the
AI's own JSON, and the merge writes into its levels assuming each is an object. A truthy primitive
`constraints` under a grounded deterministic location the merge writes over the AI's
(`reconcileLocationValueFromRegex`), a primitive `constraints.location`
(`applyLocationSemanticsCorrection`), or a primitive `context` under a domain with access-technology
aliases and a query naming one (`reconcilePreferencesFromRegex`) made those writes throw, and the handler
answered `INTERNAL_ERROR`. The #374 security audit found the same gap without a throw: a primitive
`targets` passed through into a dispatch-ready body with a confirmation token, and on the AI-only path
every such body was held only by `LOCATION_NOT_GROUNDED`, so `dispatchIntent` with `override: true`
answered `needs_confirmation` with a fresh token for it. `validateAIResolvedResult` now checks, for every
resolved answer (a read or destructive one included) and before the completeness check, that each object
level inside the body's `expression` is a plain object (not `null`, not an array) when present. The levels
are the ones `stripUnknownIntentBodyFields` walks as objects there: `expressionValue`, its `context`, and
the context's `targets`, `constraints`, `constraints.location` and `preferences`. They hold every level
the merge writes into. The body itself, `intentSpecification` and `expression` are not checked: the merge
writes into none of them, and when one is not an object the result is held: on the both-resolved path
by the per-field verification (`VERIFICATION_CONTRADICTED`; `compare-request-body-ids-in-verification`,
scenario "A malformed id copy is held, not an error"), and on the AI-only path, since issue #388, by
`REQUEST_BODY_INCONSISTENT`, which refuses override (`close-contradicted-reading-gaps`, scenario "A
malformed copy is held, not an error"; the #390 probe shapes: a body of `"x"`, `intentSpecification: 42`,
`expression: "x"`), a decision this check leaves as it is. When a body has both, a malformed level and a malformed id copy, the
level wins: the answer is a failed AI path, and the same spec's scenario "No AI reading, no new warning"
applies, as it already did to a malformed id copy in an answer with no service type. The first malformed
level, depth first, makes the answer a failed AI path: `INCOMPLETE_AI_RESPONSE`, the reason a
missing service type already gives, with a message naming the level. The merge then uses the
deterministic result with `AI_PATH_FAILED` when that path resolved, which is what the same query returns
with no AI provider, dispatch-ready when that is, its token and signed verdict binding the deterministic
body. When it did not resolve (the AI-only path), the result is the deterministic failure: not resolved,
not dispatch-ready, no token, and an override is refused (`RESULT_UNRESOLVED`). No part of the AI's
answer is returned, signed or sent, and no such answer ends in `INTERNAL_ERROR`: every deterministic
failure carries an error or `refinementNeeded`, so the both-failed branch returns it in place of the
AI's infrastructure failure. Values below the levels are not checked here: a malformed body copy of the
specification id or service type is still held by the per-field verification (#374), and a target or
location id the downstream schema rejects is left to it. The merge's write sites are unchanged: every AI
body reaches them through this check. One warning line, `AI claimed resolved:true but its request body has
a level that is not an object — treating as failed`, carries the level's path and its JSON type, never a
value. The check, every level and both paths are pinned by
`tests/unit/tools/intent-resolution-malformed-ai-body.test.ts`, and over REST by the twelfth phase of
`tests/integration/tools/ai-stub-resolve-intent.test.ts`.

## Knowledge base's role in resolution

`resolveIntent`'s AI path is KB-dependent (via the `search_knowledge_base`
tool call); regex resolution reads the KB too, but via full-text scan rather
than semantic search — `parseDefaultsFromConfig()` /
`parseLocationAliasesFromKB()` pull structured data out of
`resolution-config.md` and domain chunks by pattern-matching the raw markdown
text (not vector similarity). Both paths depend on the same two KB documents
called out in the file header: `resolution-config.md` (entity aliases,
defaults, field patterns) and `spec-identity-catalogue.md`
(intentSpecification IDs/specKeys/IRIs) — the latter is explicitly flagged in
a comment as "temporary until OAS-driven spec resolution is available,"
i.e. a known, acknowledged stopgap rather than a permanent design choice.

## Confidence semantics: `EntityConfidence.location`

Worth calling out since it's a frequent source of confusion reading the
code: `entityConfidence.location` is a number (0–1) but is **not a
probability** — `0.85` specifically means "a location phrase was extracted
from the NLP text but didn't match any KB alias" (categorical, not
graduated). The `locationStatus` field (`'grounded' | 'unverified' |
'absent'`) exists precisely to make that explicit, since only the regex path
sets it (the AI has no equivalent deterministic KB-alias lookup) —
`applyLocationGate()` deliberately still branches on the raw numeric value
rather than `locationStatus`, because it only runs when *both* AI and regex
failed to resolve, meaning `entityConfidence` there is AI's raw
self-reported data with `locationStatus` never set — switching that check to
the enum would make `undefined !== 'absent'` permanently true and disable
the gate outright (documented defensively in-place at
`applyLocationGate()`, `intent-resolution.ts`).

## Domain-aware location-type disambiguation (PRD #58, fixed 2026-07-22)

`location-registry.md` models some cities as multiple distinct locations by
`Type:` (hospital, region, cbd, data-center, industrial) — today that's
exactly three cities: Sydney, Brisbane, Melbourne. Each domain's own
`resolution-config.md` declares a `defaultLocationType` (`hospital` for
surgical-slice; `region` for load-balancer, fixed-connectivity, ran-energy,
mobile-connectivity), but until this PRD that field was pure prose — never
parsed anywhere in code, so a bare city alias (`"melbourne"`) always
resolved to whichever location Type happened to claim that alias in
`location-registry.md` (previously Hospital only), regardless of which
domain the intent belonged to.

Three new parsers close the gap, all in `intent-resolution.ts`:
- `parseLocationTypesFromKB()` — reads each location's
  `### Metadata` → `Type:` line, building `canonicalId -> lowercase type`.
- `parseDefaultLocationTypeFromDomainConfig()` — reads a single
  domain's own `defaultLocationType: <value>` yaml fence from its
  `## Default Location Type` section.
- `groupAmbiguousLocationAliases()` — re-scans the same
  Format-2 markdown blocks `parseLocationAliasesFromKB()` already walks,
  but instead of collapsing a same-alias collision to one last-write-wins
  value, groups every alias declared on 2+ distinct canonical IDs into
  `alias -> {type -> id}`. Aliases with only one ID anywhere (every city
  except Sydney/Brisbane/Melbourne) never appear in this map — purely
  additive, `parseLocationAliasesFromKB()`'s flat map is unchanged and still
  used everywhere else (e.g. the display-name lookup).

Both are computed once (like `sharedLocationAliases`) and threaded onto
every `DomainResolutionContext` — `defaultLocationType` and
`ambiguousLocationAliases` respectively (not to be confused with the
pre-existing, unrelated `ResolutionDefaults.locationType`, a display-metadata
fallback consumed only by `deriveLocationSemantics()` — see the next section,
PRD #60).

At the location-lookup site ("Location from KB aliases" in
`intentRegexResolution`), after an exact
alias match, if that alias is in the resolved domain's
`ambiguousLocationAliases` AND the domain has a `defaultLocationType`
matching one of the candidates, that candidate's ID overrides the flat
map's value — still `locationStatus: 'grounded'`, confidence 1.0 (still a
deterministic KB match, just domain-disambiguated). If either condition
isn't met, resolution falls through to the flat map's existing value
unchanged — fail-safe, not a crash, for a domain that hasn't declared a
default or whose default doesn't apply to that alias's candidates.

## KB-driven location Type/Geographic Scope derivation (PRD #60, fixed 2026-07-23)

Two bugs found while live-verifying PRD #58, both about the *display*
`locationType`/`geographicScope` metadata (never the `locationId` itself,
which PRD #58 already gets right): (1) the "only AI succeeded" merge branch
(regex fails to match a service type at all) never reconciled these fields —
AI's prompt tells it to copy them from the domain's raw `resolution-config.md`
defaults, not the actual resolved location, so e.g. a Melbourne region
resolution could show `locationType: "datacenter"` (load-balancer's raw
default) instead of `"region"`. (2) The old `inferLocationSemantics()`
function — the only place that derived these fields correctly — hardcoded
`geographicScope: 'regional'` for `-REG-` location IDs, but every real Region
entry in `location-registry.md` says `Geographic Scope: metro`. Neither bug
ever affected `locationId`/actual dispatch targeting.

`inferLocationSemantics()` is deleted entirely, replaced by
`deriveLocationSemantics()` (`intent-resolution.ts`) — a pure KB lookup
against two new parsed maps (`locationTypesById`/`locationGeoScopesById`,
populated via `parseLocationGeographicScopeFromKB()` in
`buildDomainContexts`, alongside PRD #58's existing
`parseLocationTypesFromKB()`), falling back to the domain's own
`resolution-config.md` defaults field by field, for `locationType` when the
resolved `locationId` isn't in the first map and for `geographicScope` when it
isn't in the second (e.g. an unverified/raw-phrase location that never
matched a KB entry falls back for both).

A new out-parameter, `LocationSemanticsContext`/`locationSemanticsRef`,
threads these maps from `intentRegexResolution` to `mergeAIandRegexResults`
(mirroring the existing `accessTechAliasesRef` pattern exactly), where
`applyLocationSemanticsCorrection()` (`intent-resolution.ts`) applies the
same KB-driven correction as a final step in *both* the "AI-only succeeded"
branch and the "both succeeded, already agree" branch — not just the
pre-existing "regex overrides AI" branch (`reconcileLocationFromRegex`),
which already worked correctly via a wholesale nested-object copy.

## KB-driven serviceClass/priority/redundancy detection (PRD #62, fixed 2026-07-23)

Found while auditing for more instances of the hardcoded-vs-KB-driven pattern
PRD #58/#60 already fixed. Three phrase-detection regexes in the regex
fallback path each hardcoded a fixed list that missed real, KB-declared
values: `serviceClass` (`/\b(critical[\s-]*gold|premium|standard|silver|bronze)\b/i`)
listed `"silver"`/`"bronze"`, which appear in zero real domains, and missed
`"critical-iot"` (mobile-connectivity's iot-connectivity profile, a second
`defaults` block in that one domain's own resolution-config.md); `priority`
(`critical`/`emergency`/`high` else default) missed ran-energy's `"low"` and
surgical-slice's `"urgent"`, both explicitly declared in those domains' own
`## Field Patterns` sections; `redundancy` (`redundant`/`backup`/`HA`/`high
availability`) missed fixed-connectivity's `"failover"`/`"diverse path"`,
mobile-connectivity's `"dual SIM"`/`"multi-SIM"`, and surgical-slice's `"fault
tolerance"`/`"no single point of failure"` — all declared, none detectable.

Two new parsers close the gap, zero new KB data needed (all three fields'
values already existed in `resolution-config.md`):
- `parseServiceClassesFromKB()` (`intent-resolution.ts`) — cross-domain
  scope (like `sharedLocationAliases`, not domain-scoped like
  `accessTechAliases`, since a service class concept is universal, not
  domain-specific grammar): collects every distinct `"serviceClass"` value
  across ALL domains' own `"defaults"` JSON blocks into one shared set.
- `parseFieldPatternPhrasesFromKB(domainText, fieldLabel)`
  (`intent-resolution.ts`) — domain-scoped (like `accessTechAliases`):
  parses a single domain's own `- **<fieldLabel>**: "a", "b", ...` Field
  Patterns bullet line into a phrase list. One parameterized function serves
  both `'Priority'` and `'Redundancy'` rather than two near-duplicates.

At the three call sites (all in `intentRegexResolution`):
`serviceClass` builds a regex alternation from the KB-sourced set at
resolution time (hyphens become a flexible `[\s-]*` separator so "critical
gold", typed with a space, still matches the KB's "critical-gold"). `priority`
picks whichever of the domain's own phrases appears **earliest in the intent
text** (not KB declaration order — some domains list phrases in an order that
would otherwise imply an arbitrary, unintended precedence), explicitly
excluding `"premium"` even though a couple of domains' Field Patterns bullets
list it under Priority — cross-checking real `defaults.priority` values
across every domain confirms `"premium"` is never actually a priority
default anywhere, only ever a `serviceClass` value, so its presence there is
almost certainly a KB copy-paste artifact rather than a genuine phrase to
support. `redundancy` is a simple boolean OR across the domain's own phrase
set (any match → `redundancyRequired: true`), matching the field's existing
semantics.

## KB chunk-concatenation and cross-document interleaving (fixed 2026-07-15)

`joinChunksInDocumentOrder()` (`intent-resolution.ts`) fixes a real
cluster bug where regex-based multi-chunk parsers (`parseAccessTechAliasesFromKB`,
`SpecCatalogueResolver`'s authoring-template block, etc.) silently failed
because a document's own chunks weren't contiguous in the concatenated text.

**Root cause**: `resolveIntent`'s regex path issues several independent KB
searches (config/spec/serviceTypes/location), each returning chunks ranked by
its own relevance score. A single source document (e.g.
`resolution-config.md`) can be split into several chunks that don't score
adjacently — a *different* document's chunk (with its own unrelated ` ```json `
fence) can land between two chunks of the *same* document once results are
concatenated in score order. Confirmed via a real cluster bug, 2026-07-15:
the same-document interleaving paired a spec-authoring-template heading with
an unrelated JSON fence from `resolution-config.md`, and the (still-correct)
shape-validation guard rejected it — `SPEC_TEMPLATE_NOT_FOUND` — even though
the real data was present, just chunked and reordered.

**Fix**: group chunks by `uri`, sort each group by `chunkIndex`, then
concatenate groups in first-seen document order (not sorted by URI —
some callers depend on document ordering, e.g. the dedicated location-query
result is intentionally concatenated last so it wins location-alias
last-write conflicts over a generic domain default).

**Used at three call sites**:
- `buildDomainContexts()` (`intent-resolution.ts`) — per-domain text and
  the shared cross-domain `allText` used for location-alias parsing
  (`parseLocationAliasesFromKB`)
- `intentRegexResolution()`'s top-level `allText` (`intent-resolution.ts`)

See PR #26 (`fix(intent-resolution): keep same-document KB chunks contiguous
before parsing`).
