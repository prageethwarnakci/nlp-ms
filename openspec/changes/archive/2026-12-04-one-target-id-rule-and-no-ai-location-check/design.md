## Context

See `proposal.md` for why. Every line number is `src/tools/intent-resolution.ts` at `main` `b2f5d3c0` (before this change)
unless another file is named. Every claim below was read from the code, and every outcome was run through the real handler.
Engram: `architecture/dispatch-target-id-gaps` (#937, the #284/#295 id rule) and
`architecture/catalogue-decides-remaining-label-checks` (#948, #304).

### The one id rule

`targetIdOf(target)` is `target.id || draftId || intentId || specId` (`src/tools/operation-dispatcher.ts:70-72`). It decides
which id fills a catalogue path's `{id}` or `{draftId}`: in the signed confirmation body (`buildConfirmationBody`, `:52`, through
`fillPath`, `:177-183`), in the dispatcher, in `targetIdMissing` and in the audit row. #295 made the M4 `TARGET_ID_REQUIRED`
condition use it (`:4768`). Two other "is there a target id" checks in resolveIntent still list keys of their own:

- **The draft-id renegotiation** (`:4729-4741`): `submitExistingDraft` or `authorSpecDraft` with `!target?.draftId` (`:4731`).
  `submitExistingDraft` is `PATCH /intent/{id}` and `authorSpecDraft` is `PATCH /intentSpecification/draft/{draftId}`
  (`catalogue/intent-operations.openapi.yaml:94-102`, `:302-311`); `fillPath` fills either from `targetIdOf`.
- **The read exemption** (`:810-817`): an AI answer of catalogue class `read` is exempt from needing `constraints.serviceType` and
  `specification.specId` only if `aiHasTargetId` (`intentId || draftId || specId`, `:810-814`) or it is `listIntents`. Without
  the exemption the answer becomes `INCOMPLETE_AI_RESPONSE` (`:827-831`), and the merge treats the AI as failed.

Which keys can reach them: `checkAiOperationObject` keeps `id`, `intentId`, `draftId` and `specId` (`TARGET_ID_KEYS`,
`src/tools/operation-classifier.ts:534`), each a well-shaped string. The deterministic classifier writes `draftId` for both draft
operations (`operation-classifier.ts:299-301`, `:313-314`) and `intentId` for `getIntent`/`deleteIntent` (`:253`, `:282-284`), and
never `id`. So a key other than `draftId` on a draft operation, and `id` anywhere, come only from an AI answer. The prompt shows
only `draftId` (`prompts/intent-resolution.md:132`, `:146`), but nothing stops an AI writing `intentId` for `submitExistingDraft`,
whose path is an intent id.

Where the AI's operation object survives the merge (so its target reaches M4): only the AI resolved (`:2426-2449`), the paths
disagree (`OPERATION_DIVERGENCE`, `:2580-2603`), and the domain-ambiguity branches. When the operations match, or are reads or
deletes of the same catalogue class, the deterministic object replaces the AI's (`:2555-2569`).

What holds such a result besides M4: on the AI-only branch, the provenance backstop (`applyAiOnlyProvenanceWarning`,
`:2724-2750`) adds `AI_ONLY_UNCORROBORATED` unless a gating warning is already there or the deterministic classification
corroborates the result, which needs a catalogue class of `read` or `destructive` on both sides (`aiOnlyResultIsCorroborated`,
`:2679-2697`) and every carried id equal to the one extracted under the same key. A draft operation is `conditional`, so it is
never corroborated. `OPERATION_DIVERGENCE`, `LOCATION_NOT_GROUNDED` and `AI_ONLY_UNCORROBORATED` are dispatch-gating
(`DISPATCH_GATING_WARNING_REASONS`, `:1397-1414`), and `evaluateDispatchGate` (`:4523-4545`) withholds a result with any of them.

### The location-grounding check

`applyLocationGroundingWarning` (`:2619-2648`) adds `LOCATION_NOT_GROUNDED` to a resolved result with a non-empty
`constraints.locationId` whose `entityConfidence.locationStatus` is not `grounded`, unless the operation's catalogue class is
`read` or `destructive`. It has three callers: the merge wrapper (`:2762`) and the two AI-failure fallbacks (`:2922`, `:2949`).
`doIntentResolution` has two other exits that return a deterministic result without it:

- **No AI provider** (`:2846-2851`), which this change fixes.
- **Spec authoring** with an AI configured (`:2863-2865`). Its success result has no `constraints` (`buildSpecCreationResult`,
  `:3897-3903`), so the check would be a no-op there. Not changed.

The deterministic path sets `locationStatus: 'unverified'` for a location phrase it extracted that is not a knowledge-base alias,
and resolves anyway ("unknown locations flow through to II MS", `:4150-4156`). So it can return a resolved `createIntent` whose
location is not grounded.

### Reproduction (handler level, on `main` before any source edit)

Through `handleResolveIntentTool` with the shared harness (`tests/unit/tools/helpers/reasoning-summary-harness.ts`): a scripted AI
answer, the harness knowledge base (it aliases only `Sydney`) and the real deterministic path. `AI_ONLY` is `show me the status of
the old gateway`: the deterministic path classifies a `getIntent` with no id, then fails. "Full" is a complete AI answer with the
harness location; "op only" is `{ resolved: true, confidence: 1, operation }`. Readiness is `dispatch.ready`.

**Item 1** (`submitExistingDraft` and `authorSpecDraft`, the same results for both):

| Branch | Target | Before |
|---|---|---|
| AI only, full | `draftId` | `DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED`; held |
| AI only, full | `intentId`, `id`, `specId` | the same warnings, plus `TARGET_DRAFT_REQUIRED`; held |
| AI only, empty location | `draftId` | `DETERMINISTIC_PATH_FAILED`, `AI_ONLY_UNCORROBORATED`; held |
| AI only, empty location | `intentId`, `id`, `specId` | the same, plus `TARGET_DRAFT_REQUIRED`; held |
| diverges from `delete intent int-7` or `list all intents` | `draftId` | `OPERATION_DIVERGENCE` (and `LOCATION_NOT_GROUNDED` with a location); held |
| the same | `intentId`, `id`, `specId` | the same, plus `TARGET_DRAFT_REQUIRED`; held |
| both resolve `authorSpecDraft` (`submit the draft intent specification ispec-edge-001`) | any key | the deterministic object (`draftId`) replaces the AI's; no change possible |
| no AI, `submit existing draft` | none | `TARGET_DRAFT_REQUIRED`; held |

**Item 2** (an AI read, op only, so the exemption decides; `getIntent` with `intentId`, `getDraft` with `draftId`):

| Deterministic side | Target | Before |
|---|---|---|
| fails (`AI_ONLY`) | `intentId`/`draftId` | AI-only `getIntent`: `DETERMINISTIC_PATH_FAILED`, `AI_ONLY_UNCORROBORATED`; held |
| fails | `id` | `INCOMPLETE_AI_RESPONSE`, both failed: the deterministic `getIntent`, `TARGET_ID_REQUIRED`, `refinementNeeded`; held |
| `delete intent int-7` | `intentId`/`draftId` | `OPERATION_DIVERGENCE`; held |
| `delete intent int-7` | `id` | AI dropped: the deterministic delete with `AI_PATH_FAILED`; **ready, with a token** |
| `get intent int-7` or `list all intents` | `intentId`/`draftId` | the deterministic read, no warnings; ready |
| the same | `id` | the deterministic read with `AI_PATH_FAILED`; ready |

**Item 3** (no AI provider against the AI-failure fallbacks; the fallbacks give the same result whether the provider rejects, returns
a failed loop or an unparseable answer):

| Request | No AI provider | AI failed |
|---|---|---|
| `create surgical slice in Atlantis` (also `... at Atlantis Hospital`, `... in western sydney`, `create a draft surgical slice in Atlantis`) | `DETERMINISTIC_PATH_PARTIAL`, status `unverified`; **ready, with a token** | `AI_PATH_FAILED`, `LOCATION_NOT_GROUNDED`, `DETERMINISTIC_PATH_PARTIAL`; held |
| `surgical slice in Atlantis` (no verb) | `DETERMINISTIC_PATH_PARTIAL`, `OPERATION_UNDETERMINED`; held | the same plus `AI_PATH_FAILED`, `LOCATION_NOT_GROUNDED`; held |
| `create surgical slice in Sydney` (grounded) | no warnings; ready, token | `AI_PATH_FAILED`; ready, token |
| `show me intent int-1 in Atlantis`, `delete intent int-7 in Atlantis` | no warnings; ready | `AI_PATH_FAILED`; ready |
| `submit the draft intent specification ispec-edge-001` | no warnings; ready, token | `AI_PATH_FAILED`; ready, token |

**Item 4** (an AI-written `constraints.locationId` of `''`, `null`, `0` or `false`; the last three come back as `''`):

| Branch | Before |
|---|---|
| AI only, `createIntent` | `DETERMINISTIC_PATH_FAILED`, `AI_ONLY_UNCORROBORATED`; held |
| both resolve `createIntent`, deterministic location grounded (`Sydney`) or unverified (`Atlantis`) | `LOCATION_DIVERGENCE` (the grounded deterministic location replaces the empty one); held |
| diverges from `delete intent int-7` | `OPERATION_DIVERGENCE`; held |
| the deterministic path flags a domain ambiguity | `DOMAIN_AMBIGUITY_DIVERGENCE`, `ambiguous`; held |
| both resolve `authorSpecDraft` (the deterministic result names no location) | no warnings; ready, token, the same confirmation body (method, path, `{ lifecycleStatus: 'ACTIVE' }`, `draftId` target) as the deterministic path alone and as an AI answer with no `constraints` |

Reading it: item 1 changes only which hold a caller sees. Item 2 has one row that was ready and becomes held, and is otherwise
the `intentId` answer's result. Item 3 is a real gap: the same request is ready with no AI and held when the AI fails. Item 4
holds everywhere, except the `authorSpecDraft` row, where the result is the one the deterministic path gives on its own.

## Goals / Non-Goals

**Goals**
- One id rule, `targetIdOf`, wherever resolveIntent asks "does this target name an id".
- The no-AI path gets the location check the AI-failure fallbacks get.
- Item 4 is pinned: every result it reaches is held, or is the deterministic path's own.
- Every honest result is unchanged; no held result becomes dispatch-ready.

**Non-Goals**
- No MCP schema or REST path change. `dispatchIntent`'s MCP input schema strips `operation.target.id` (#295 Open Question); that
  is the owner's decision.
- No change to `targetIdOf`, `fillPath`, the dispatcher, the shape check's keys, `applyLocationGroundingWarning`, the provenance
  backstop or `evaluateDispatchGate`.
- `validateAIResolvedResult` before its `resolved` return (the number checks) and the domain-candidate helpers belong to #313 this
  round, as does `tests/integration/tools/ai-stub-resolve-intent.test.ts`. This change edits only `aiHasTargetId`, after the
  `resolved` return.
- The spec-authoring exit of `doIntentResolution` (`:2863-2865`): its result has no location (Context).

## Decisions

### D1. Item 1: the draft-id renegotiation asks `!targetIdOf(target)`

The condition `!gatedResult.operation?.target?.draftId` (`:4731`) becomes `!targetIdOf(gatedResult.operation?.target)`. Only the
condition changes; the guidance, the log line and the operations it applies to are the same.

Effect: a draft operation that names its id under `intentId`, `id` or `specId` goes on to `evaluateDispatchGate`, where it gets
what the same id under `draftId` gets. In the reproduction every such result is held by another gating warning
(`LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED` or `OPERATION_DIVERGENCE`), and that is structural, not a property of the test
inputs: the deterministic classifier writes only `draftId` for these operations, so any other key comes from an AI object that
survived the merge, which is the AI-only branch (never corroborated for a `conditional` operation, so always held) or a
divergence/ambiguity branch (always held). When both paths resolve the same operation the deterministic object, with its
`draftId`, replaces the AI's. A target with no id under any key is still `TARGET_DRAFT_REQUIRED`.

Alternatives:
- (a) Check `draftId || intentId || id || specId` inline. Same behaviour, but a second statement of the key order `targetIdOf`
  owns (#295 D3 rejected the same for `TARGET_ID_REQUIRED`).
- (b) Accept only the key the catalogue path names (`id`/`intentId` for `submitExistingDraft`, `draftId` for `authorSpecDraft`).
  Rejected: the dispatcher does not do that (`fillPath` fills either placeholder from `targetIdOf`), so the result would say "no
  id" while the confirmation body names one.
- (c) Leave it. The result would keep asking for an id it carries, which the issue and #295's follow-up name as the defect.

### D2. Item 2: `aiHasTargetId` is `!!targetIdOf(target)`

The three-key expression (`:810-814`) becomes `!!targetIdOf(aiResult.operation?.target)`, with the same truthiness plus `id`.
The class test around it (catalogue class `read`, or `listIntents`) is unchanged.

Effect: an AI read whose id is under `id` is no longer turned into `INCOMPLETE_AI_RESPONSE`. It is the AI answer that the same
id under `intentId` is, and the merge treats it the same way: AI-only, held by `AI_ONLY_UNCORROBORATED` (the classifier never
writes `id`, so it is never corroborated); a different operation, held by `OPERATION_DIVERGENCE`; the same read, or reads of the
same class, the deterministic object, ready as before but without the `AI_PATH_FAILED` that said the AI failed when it did not.

**The stricter hold, justified.** One row in the reproduction was ready and becomes held: the AI answers `getIntent` (or another
read) with its id under `id` and nothing else, and the deterministic path resolves a different, non-read operation (for example
`delete intent int-7`). Before, the AI answer was discarded on the key it used, and the deterministic delete was dispatch-ready
with a token, labelled "AI failed". After, the two paths disagree about the operation, so `OPERATION_DIVERGENCE` holds it, which
is exactly what the same answer with `intentId` already got (PRD #57: a divergence needs an override). The AI did not fail; it
read the request differently, and the caller should see that. Affected inputs: an AI-provider answer with an operation of
catalogue class `read` other than `listIntents`, a target whose only id is under `id`, no `constraints.serviceType` or no
`specification.specId`, and a deterministic result that resolves an operation that is not a read. With the prompt as written an AI
does not write `id` (it shows `draftId`), so this needs an AI that departs from the prompt.

Alternatives: (a) add `target.id` as a fourth check (same as D1 a); (b) leave it, so an AI's key choice decides whether its answer
is heard at all.

### D3. Item 3: the no-AI branch calls `applyLocationGroundingWarning`

`doIntentResolution`'s no-AI branch calls `applyLocationGroundingWarning(deterministicResult)` after `recordReasoningContext` and
before returning, the order the fallbacks use (`:2911-2922`). The function is unchanged, so the warning, its message, the
read/destructive skip by catalogue class and the `grounded` skip are those of every other path.

**The stricter hold, justified.** The deterministic path deliberately resolves a location it cannot ground and lets IC-MS
validate it (`:4150-4156`). PRD #64 added `LOCATION_NOT_GROUNDED` so that such a write is not dispatched without a human
confirming the location, and the requirement "Existing dispatch gating for unverified locations is unchanged" says a resolved
result whose location is not verified SHALL carry it and SHALL be withheld until an override. The no-AI exit was the one path
where that did not happen, and whether a write was held depended on whether an AI provider was configured, not on what was
verified. With an AI provider configured and failing, the same request is held today. Affected inputs: no AI provider configured
(`nlpMs.ai` absent or not initialised), a deterministic result that resolves with a non-empty location whose status is not
`grounded`, for an operation whose catalogue class is not `read` or `destructive`. In practice that is `createIntent` with a
location phrase that is not a knowledge-base alias (`create surgical slice in Atlantis`, `... at Atlantis Hospital`, `... in
western sydney`, the draft wording too). They were dispatch-ready with a confirmation token; now they carry
`LOCATION_NOT_GROUNDED`, are not ready, have no token, and can be dispatched with `override: true` after the caller confirms the
location, as on every other path. A grounded location, reads and deletes, `authorSpecDraft` (no location) and unresolved results
are unchanged. A verbless request with such a location (`surgical slice in Atlantis`) also gains the warning; it was already held
(`OPERATION_UNDETERMINED`).

Alternatives:
- (a) Apply the check once in `handleResolveIntentTool`, after `doIntentResolution`. Rejected: it would run a second time on every
  merged result and every fallback, and the function pushes its warning unconditionally, so those results would carry it twice.
  Making it idempotent and moving it changes code on paths that are correct today.
- (b) Make the deterministic path itself add the warning. Rejected: the merge reads the deterministic result's warnings, and
  `LOCATION_NOT_GROUNDED` on the deterministic half would be carried into results where the merge already decides it.
- (c) Keep the no-AI path ungated, as a "regex-only mode" that trusts IC-MS validation. Rejected: no requirement or document
  describes such a mode, the AI-failure fallback (the same deterministic result) is gated, and an unverified location on a write
  is the case #64 exists for.
- (d) Also call it on the spec-authoring exit. Not needed: that result has no location (Context). Left alone so this change stays
  in its region.

### D4. Item 4: pinned, not changed

An empty AI location turns the check off (`:2621`), and the reproduction shows nothing it reaches is released: every branch that
keeps the AI's location is held by another gating warning, and where both paths resolve a `createIntent` the deterministic path
always names a location (with no location phrase it returns `LOCATION_NOT_PROVIDED`, unresolved, `:4146-4148`), so an empty AI location always diverges
(`LOCATION_DIVERGENCE`). The one ready row is `authorSpecDraft` resolved by both paths: the deterministic result names no location,
the operation and target are the deterministic ones, and the body is the service's constant (requirement "The request body of a
spec-draft activation is the service's constant"), so the confirmation body equals the deterministic path's own. Tests pin each
row. Changing the check (for example treating an empty AI location as ungrounded) would hold that `authorSpecDraft`, which the
deterministic path alone dispatches, and is not asked for.

### D5. Tests (TDD)

New tests extend `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` on the shared harness (`reasoning-summary-harness.ts`;
nothing copied). In every pair the key or the AI's presence is the only difference, and the control is the answer the service
already handles:
- Item 1: two draft operations × four branches × three other keys, each against the `draftId` answer (the whole decision, and no
  `TARGET_DRAFT_REQUIRED`); the premise rows; the deterministic `submit existing draft` still renegotiates.
- Item 2: two reads × four deterministic sides, each `id` against the `intentId`/`draftId` answer; the stricter hold spelled out;
  a read with no id under any key is still incomplete.
- Item 3: the unverified requests with no AI against the AI-failure fallback (the same decision, the same warnings but
  `AI_PATH_FAILED`, the same message); the unchanged controls.
- Item 4: each branch of its table, held, and the `authorSpecDraft` row equal to the deterministic path's own confirmation body.

No integration test is added. The no-AI path is not reachable in CI, where the server always has an AI provider (the live one or
the scripted stub); the stub's file belongs to #313 this round. The handler-level unit tests run the real handler with the AI
answer the stub would serve. No local cluster is created.

## Risks / Trade-offs

- [A no-AI deployment that relied on dispatching unverified locations without an override] → It now needs `override: true`, as
  every AI-configured deployment already does for the same request. The warning says what to confirm. Listed in the changelog.
- [A caller that matched on `TARGET_DRAFT_REQUIRED` or `TARGET_ID_REQUIRED` for an AI answer with the id under another key] → It
  sees the hold the `draftId`/`intentId` answer gets. Both withhold.
- [An AI-written `target.id` and the MCP round trip] → Unchanged from #295 D4: over MCP `dispatchIntent` strips `id` and refuses
  an override with `MISSING_TARGET_ID`, before any token. `intentId` and `specId` survive the MCP schema, and fill the path as the
  result shows.
- [Merge conflict with #313 in `validateAIResolvedResult`] → This change edits only `aiHasTargetId`, after the `resolved` return.
  #313 edits the checks before it.

## Failure modes considered

- Backward compatibility: every honest answer (`draftId` on a draft operation, `intentId` on a read, an AI provider configured)
  is a control in the tests and unchanged.
- Hostile input: a target value is a well-shaped string or removed by the shape check before either reader runs
  (`checkAiOperationObject`, called at `:680-686`); `targetIdOf` only reads it.
- Data drift: if the catalogue reclassifies an operation, the read exemption and the grounding skip follow the catalogue as
  before.
- Race: none; each step is synchronous and per request.

## Migration / Rollback

No migration: no schema, REST path, environment variable or data change. Rollback is a revert: the two checks list their own keys
again, and the no-AI path returns an unverified location ungated.

## Open Questions

None that change a contract. The MCP schema's `target.id` (#295) stays the owner's.

## Follow-ups (found, not fixed here)

- `MISSING_TARGET_ID_MESSAGE` and the conditional dispatch error (`src/tools/operation-dispatcher.ts:147-149`, `:437`) name
  `target.intentId, target.draftId or target.specId`, and "target.id or target.draftId", not the four keys `targetIdOf` reads.
  Wording only.
