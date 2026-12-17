## Context

See `proposal.md` for why. Every line number is `src/tools/intent-resolution.ts` at `main` `f79cf061` (before this change)
unless another file is named. Every claim below was read from the code, and every outcome was run through the real handler.

### Item 1: who reaches the label-keyed skip with a label that is not the catalogue class

`applyLocationGroundingWarning` (`:2467-2490`) adds `LOCATION_NOT_GROUNDED` to a resolved result with a non-empty `locationId`,
unless the label `operation.operationClass` is `read` or `destructive` (`:2480-2481`) or the status is `grounded` (`:2483`). It has
three callers: the merge wrapper (`:2603`), and the two regex-fallback exits (`:2763`, `:2790`), which pass a deterministic result.
A deterministic operation's label is the catalogue class by construction (`make()`, `src/tools/operation-classifier.ts:145-161`).

So only an AI operation object can carry a different label. It reaches the skip on these merge branches:

| Branch | Where | What else holds the result |
|---|---|---|
| Only the AI resolved | `:2275-2296` | the provenance backstop (`AI_ONLY_UNCORROBORATED`, `:2565-2590`), added when no gating warning is present |
| Both resolved, operations differ | the divergence return, `:2425-2451` | `OPERATION_DIVERGENCE` |
| The deterministic path flagged a domain ambiguity, the AI resolved | `:2105` (`chosen = { ...confidentResult }`) | `DOMAIN_AMBIGUITY_DIVERGENCE`, and the gate's `RESULT_NOT_SETTLED` |
| Both resolved, operations match | `:2405-2425` | not reached: the deterministic operation replaces the AI's |

On every row, the gate also withholds a result whose label differs from the catalogue class (`OPERATION_CLASS_MISMATCH`, `:4370`).

### Item 2: where the AI's `inScope` decides

`evaluateDispatchGate` (`:4359-4378`) returns not dispatchable unless `operation.inScope` (`:4361`). `checkAiOperationObject`
gives a broken `inScope` the catalogue's value (`operation-classifier.ts:642`), but it keeps a boolean. So an AI `inScope: true` is
trusted for an operation the catalogue holds out of scope. All 16 operations in `catalogue/intent-operations.openapi.yaml` have
`x-in-scope: true`, so today the only value an AI can write that differs is `false`, which withholds.

The AI's own operation object reaches the gate with every other check passing on one path only: an AI-only read or destructive
result that the deterministic classification corroborates (`aiOnlyResultIsCorroborated`, `:2523-2541`). The deterministic path
resolves every destructive classification and every read with an id (`:3833-3840`), so in practice this is a `getIntent` with no
id. With the real catalogue, the M4 branch sends it to `TARGET_ID_REQUIRED` (`:4595-4610`). That branch reads the catalogue's
scope (`:4597`). So with an operation the catalogue holds out of scope, M4 is skipped and the gate decides on the label.

### Item 3: where an AI-written `locationStatus` survives

Only the deterministic path sets `entityConfidence.locationStatus` (`:3954-3995`, `:4135`, and its two `CONFIDENCE_TOO_LOW`
failures, `:4144`, `:4151`). No prompt asks the AI for it (`grep locationStatus prompts/ shared-prompts/` is empty). The tool's
output schema limits it to `grounded`, `unverified` and `absent` (`:328`). The MCP SDK checks the structured result against that
schema (`node_modules/@modelcontextprotocol/sdk/dist/cjs/server/mcp.js:242-263`, `validateToolOutput`; the schema is registered at
`src/interfaces/mcp.ts:366`).

The merge writes the deterministic status, or removes the AI's, only when both paths resolved (`reconcileLocationFromRegex`,
`:950-955`, called `:2320`). It returns the AI's own object (or a shallow copy that shares its `entityConfidence`) on four other
branches: the AI's failure when both failed (`:2271`), only the AI resolved (`:2296`), the ambiguity hard block when the AI is the
ambiguous side (`:2159`), and the divergence when the AI is the confident side (`:2105`). `applyLocationGate`'s second merge
(`:4273`) returns the deterministic re-run (the only-the-deterministic-path-resolved branch, `:2300-2310`).

### Reproduction (handler level, on `main` before any source edit)

Through `handleResolveIntentTool` with a scripted AI answer and the real deterministic path
(`tests/unit/tools/helpers/reasoning-summary-harness.ts`). `AI_ONLY` is `show me the status of the old gateway`: the deterministic
path classifies a `getIntent` with no id, then fails. Warnings are listed in order. Every row was `dispatch.ready: false` unless
it says otherwise.

| Item | AI answer | Honest control | Before |
|---|---|---|---|
| 1 | AI-only `createIntent` labelled `read` or `destructive`, location `SYDNEY` | labelled `create`: `DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED` | `DETERMINISTIC_PATH_FAILED`, `AI_ONLY_UNCORROBORATED` |
| 1 | AI-only `getIntent int-1`, `listIntents` or `deleteIntent int-1`, labelled `create`, `conditional`, or a broken class (`banana`, `42`, `null`, `['read']`, which become `unknown`) | the catalogue label: `DETERMINISTIC_PATH_FAILED`, `AI_ONLY_UNCORROBORATED` | `DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED` |
| 1 | AI `getIntent` (no id) against a deterministic `delete intent int-7`, label `create` or broken | `read`: `OPERATION_DIVERGENCE`, `TARGET_ID_REQUIRED` | `OPERATION_DIVERGENCE`, `LOCATION_NOT_GROUNDED`, `TARGET_ID_REQUIRED` |
| 1 | AI `deleteIntent int-1` against a deterministic `list all intents`, label `create` or broken | `destructive`: `OPERATION_DIVERGENCE` | `OPERATION_DIVERGENCE`, `LOCATION_NOT_GROUNDED` |
| 1 | AI-only uncatalogued `purgeEverything` (becomes `unknown`), label `read` / `destructive` / `create` / `banana` | (no catalogue class) | `AI_ONLY_UNCORROBORATED` / same / `LOCATION_NOT_GROUNDED` / same |
| 2 | catalogue with `getIntent` out of scope; AI-only `getIntent`, no id, `inScope: true` | `inScope: false`: `ready: false` | **`ready: true`**, warnings `DETERMINISTIC_PATH_FAILED` only |
| 2 | same catalogue; `inScope: "yes"` (the catalogue value replaces it), the deterministic path alone, both paths on `get intent int-7` | | `ready: false` |
| 3 | AI-only, `locationStatus` `grounded` | no status: `DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED` | status `grounded` returned; `DETERMINISTIC_PATH_FAILED`, `AI_ONLY_UNCORROBORATED` |
| 3 | AI-only, `unverified`, `absent`, `banana`, `42` | as above | the value returned (`banana` and `42` fail the output schema); warnings as the control |
| 3 | both failed (AI failure returned) or AI-ambiguous hard block, any status | no status | the value returned |
| 3 | deterministic path ambiguous, AI resolved, `grounded` | `DOMAIN_AMBIGUITY_DIVERGENCE`, `LOCATION_NOT_GROUNDED` | `grounded` returned; `DOMAIN_AMBIGUITY_DIVERGENCE` only |
| 3 | the AI path failed, the deterministic path resolved `create surgical slice in Sydney` | | the deterministic `grounded` (unchanged by this change) |

Reading it: for item 1 and item 3, the label or the claim changes which warning holds the result, and nothing else. Every row was
held before and is held after. Item 2 is the one place where a value the AI writes changes a dispatch decision. It needs an
operation the catalogue holds out of scope, so it cannot happen with today's catalogue.

## Goals / Non-Goals

**Goals**
- Each of the three checks reads the service's value: the catalogue class, the catalogue scope, the deterministic status.
- Every honest result is unchanged. That covers every result whose label equals its catalogue class and whose `inScope` equals
  the catalogue's, and every AI answer with no `locationStatus` (every honest one).
- No dispatch decision becomes looser. A stricter hold is justified below (D2).
- A dishonest answer gets the honest answer's warnings and decision.

**Non-Goals**
- The MCP tool schemas and the REST paths and shapes.
- Rewriting the label or the `inScope` on the result; they are returned as written. The gate keeps withholding a label that
  disagrees with the catalogue.
- The M4 renegotiation (PR #299 / #295 edits its `TARGET_ID_REQUIRED` condition), `validateAIResolvedResult` and the
  domain-candidate helpers (#303 edits them), and `tests/integration/tools/ai-stub-resolve-intent.test.ts` (#303 owns it).
- The merge's branches, and the both-resolved status sync in `reconcileLocationFromRegex` (kept as is; it still covers a status
  handed to the merge directly).
- `LOCATION_NOT_GROUNDED` on the deterministic-only path (`nlpMs: null`), which `doIntentResolution` returns without the warning
  (`:2686-2692`); not part of #304.

## Decisions

### D1. Item 1: the catalogue class of the named operation, and the label only for an uncatalogued operation
`const opClass = (operation ? getOperationMeta(operation.operation)?.safetyClass : undefined) ?? operation?.operationClass`. This
is #285's rule for the reasoning summary (`intent-reasoning-summary.ts:298-299`, Engram `architecture/reasoning-summary-catalogue-class`).
`getOperationMeta` is a `Map` lookup, so it is safe for any `operation` value (the AI's is a catalogued name or `unknown` since
#273).

Alternatives:
- (a) Keep the label (today). Rejected: it is the issue. #254 D3 kept it for one reason: six handler-level assertions used the
  label as the way to make the provenance backstop the only gate. D4 below keeps that coverage with the other AI-controlled input
  that still turns the warning off, an empty location.
- (b) Skip when the label OR the catalogue says read/destructive. Rejected: a `createIntent` labelled `read` would still skip the
  warning on the label.
- (c) The catalogue only, with no fallback. Rejected: the brief and the issue ask for #285's fallback, and for an uncatalogued
  operation the label is the only information there is. Under (c) an uncatalogued answer labelled `read` would get
  `LOCATION_NOT_GROUNDED` instead of `AI_ONLY_UNCORROBORATED`, so it would be held either way.

Why no dispatch decision changes: the warnings change only for a result whose label differs from its catalogue class. The gate
withholds every such result as `OPERATION_CLASS_MISMATCH` (`:4370`). Every such result also keeps a gating warning. On the AI-only
branch, a result that loses `LOCATION_NOT_GROUNDED` gets `AI_ONLY_UNCORROBORATED`, because a label that differs from the catalogue
is never corroborated (`:2531`). On the other branches, `OPERATION_DIVERGENCE` or `DOMAIN_AMBIGUITY_DIVERGENCE` stays. So the
proceed-or-re-send guidance, which needs a gating warning (`applyInterpretedGuidance`, called after the gate), is unchanged too.
`dispatchIntent` does not read warnings for an override (`src/tools/dispatch-intent.ts:352-401` checks confidence and
candidates), so what an override accepts is unchanged.

### D2. Item 2: the scope must be true twice, on the label and in the catalogue
```ts
if (!operation?.inScope || operation.reason !== 'defined') return { dispatchable: false };   // unchanged
const meta = getOperationMeta(operation.operation);
if (!meta) return { dispatchable: false, withheld: 'OPERATION_NOT_CATALOGUED' };            // same decision and log as before
const catalogueClass = meta.safetyClass;
if (!meta.inScope) return { dispatchable: false, catalogueClass };                          // new
```

Alternatives:
- (a) The catalogue only, ignoring the label. Rejected: an AI `inScope: false` on an in-scope operation would no longer withhold.
  That would loosen the hand-built merge-level case of #280 D3 (an AI-only corroborated read), which the label withholds today.
- (b) Keep the label only (today). Rejected: it is the issue, and the reproduction shows it releases a result.
- (c) A fourth `withheld` reason (`OPERATION_NOT_IN_SCOPE`) with a log line. Rejected: a result labelled out of scope has never
  been logged, because the first check returns no `withheld`. The spec lists exactly three logged reasons. A catalogue that holds
  the operation out of scope is the same decision, so it is treated the same way (Open Question 1).

The check sits after the uncatalogued check. So an uncatalogued operation labelled in scope still logs `OPERATION_NOT_CATALOGUED`
as before. Every existing return is reached under the same conditions as before: `meta` is undefined exactly when
`meta?.safetyClass` was undefined, because `safetyClass` is always set (`operation-catalogue.ts:61`).

The stricter hold, justified: the only result that changes is one whose label says in scope while the catalogue says out of scope.
The reproduction shows it could be dispatch-ready before, and nothing about it is in scope. With the real catalogue no such result
exists, so no deployed behaviour changes. This change makes the gate follow an operator who marks an operation out of scope.

### D3. Item 3: remove the AI's status from its answer before the merge
`removeAiLocationStatus(aiResult, logger, requestId)` runs in `doIntentResolution` right after `validateAIResolvedResult`
(`:2798`). Every AI answer passes there and nowhere else. It deletes `entityConfidence.locationStatus` in place, as the other
strips of the AI's answer do, and logs `AI locationStatus removed` at info with `requestId` and the value's type. An answer with
no status is not touched and logs nothing.

Alternatives:
- (a) Inside `validateAIResolvedResult`, the trust boundary #254 D2 named. Rejected only because #303 edits that function this
  round. The call sits one line below it, runs on the same object, and runs before anything reads the AI's `entityConfidence`.
  (`recordReasoningContext`, the next line, reads the deterministic result.)
- (b) At the top of `mergeAIandRegexResults`. Rejected: `applyLocationGate` (`:4273`) passes it an already-merged result as the
  "AI" side, and that result may be the deterministic one. The wrapper would then remove and log a deterministic status. The
  merge-level tests also hand the merge a grounded AI result on purpose, to exercise the backstop
  (`intent-resolution-ai-only-dispatch-gate.test.ts`, "merge level").
- (c) In each of the four merge branches that return the AI's object. Rejected: four places to keep in step, two of them in the
  ambiguity code #303 edits.
- (d) Replace the AI's status with the deterministic one rather than remove it. Rejected for the branches where the deterministic
  path failed. Its status there (for example `grounded` on a `CONFIDENCE_TOO_LOW` failure, `:4144`) describes its own location,
  not the AI's, so copying it could mark as grounded an AI location that nothing verified. Where both paths resolved, the merge
  already writes the deterministic status (unchanged).

Effect: on the four branches, the result has no `locationStatus`. Where an AI `grounded` had switched `LOCATION_NOT_GROUNDED` off,
the warning is now added. On the AI-only branch it takes the place of `AI_ONLY_UNCORROBORATED`, the honest answer's warnings. On
the divergence branch it is added beside `DOMAIN_AMBIGUITY_DIVERGENCE`. Both results were held before and are held after. A value
outside the enum no longer fails the output schema. #254 D2 deferred this removal because it changes the AI-only tripwire's pinned
warnings (`BYPASS_CASES`). D4 updates that pin.

### D4. Tests (TDD), and the existing assertions that pinned the old behaviour
New tests extend `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` on the shared harnesses (`reasoning-summary-harness.ts`,
and `expectSchemaValid` from `operation-candidates-harness.ts`; nothing copied). In every pair, the AI-written value is the only
difference and the honest answer is the control.
- Item 1: four AI-only operations and two divergences, each with every other label shape, compared with the honest label (decision:
  resolved, warnings, readiness, token, renegotiation). The uncatalogued fallback both ways.
- Item 2: a fixture catalogue, generated in `./tmp` from the real one with only `getIntent` out of scope, loaded through the
  loader's test override (`INTENT_OPERATION_CATALOGUE`, `operation-catalogue.ts:39`) and restored after each test. It covers the
  reproduced case, the honest, broken, deterministic and both-resolved controls, and `evaluateDispatchGate` alone on both
  catalogues (the label still withholds; `OPERATION_NOT_CATALOGUED` unchanged).
- Item 3: four AI paths × six status shapes. Each has no status, the honest decision, and a schema-valid result. Also the
  deterministic status where it belongs, and the log line (type only, never the value).

Existing assertions updated (19 failing assertions in 5 files, all for dishonest answers that are held before and after):
- `intent-resolution-ai-only-dispatch-gate.test.ts`: the `BYPASS_CASES` row "an AI-supplied locationStatus 'grounded'" (four
  tests) is replaced by one handler-level test: no status, the ordinary AI-only warnings, no backstop log. The merge-level rows
  that use the grounded shape are unchanged. The header says what changed.
- `intent-resolution-ai-only-hold-operation-match.test.ts` and `intent-resolution-fail-closed-dispatch-gate.test.ts`: a
  `createIntent` labelled `read`/`destructive` is now held by `LOCATION_NOT_GROUNDED` when it has a location, like the honest
  create. The backstop rows keep their purpose with an empty location, and new rows pin the located case against the honest
  answer.
- `intent-resolution-ai-text-bounds.test.ts` and `intent-resolution-service-owned-warning-reasons.test.ts`: `CLAIMS_GROUNDED`,
  used to make the backstop the only gate, becomes `EMPTY_LOCATION`, which still does that.
- `intent-resolution-ai-field-trust.test.ts`: the #254 "scope pin" of the AI-only claim now expects the honest hold.

No integration test is added. The handler-level unit tests run the real handler with the AI answer the scripted AI stub would
serve. The stub's file (`ai-stub-resolve-intent.test.ts`) belongs to #303 this round, and no local cluster is created.

## Risks / Trade-offs

- [The warning list changes for a dishonest AI answer] → It becomes the honest answer's (pinned pairwise), and every such result
  was held and stays held (D1, D3). A caller that matched on `AI_ONLY_UNCORROBORATED` for these shapes now sees
  `LOCATION_NOT_GROUNDED`. Both are gating, and both tell the caller to confirm.
- [The backstop loses handler-level coverage of the grounded and label shapes] → Those shapes no longer reach it through the
  handler (that is the fix). The backstop is still tested at handler level with an empty location, which is the remaining
  AI-controlled input, and at merge level with the grounded shape.
- [Merge conflict with #303 (`validateAIResolvedResult`) or PR #299 (the M4 condition)] → This change adds one line after the
  `validateAIResolvedResult` call, not inside it. It does not touch the M4 branch, and it edits `evaluateDispatchGate`, which sits
  above the M4 branch.
- [Spec ordering] → The MODIFIED "A write resolved by the AI path alone stays dispatch-gated" starts from
  `audit-accepted-dispatch-overrides`'s version of it, which is not archived. Archive that change first, or this one would bring
  its text back. The added requirement names "The grounding status of a result resolved by both paths belongs to the
  deterministic path", which `own-ai-claimed-fields-in-resolve-intent` adds, so that change is archived first too. It also excludes the label-keyed skip from its requirement "The
  operation class that relaxes a check is the catalogue's" and gives the backstop as the reason. The exclusion is still true, and
  the added requirement here now covers the skip. Its reason is out of date. Not edited here (other changes' folders are not
  touched).
- [`getOperationMeta` throws when the catalogue file is unreadable] → The catalogue loads at startup on every path first, so this
  adds no new failure.

## Failure modes considered

- Backward compatibility: honest answers are pinned unchanged, over the whole both-resolved table of the test file and by the
  controls of every new pair.
- Data drift: if the catalogue reclassifies an operation or changes its scope, all three checks follow it, as the merge, the M4
  branch and `dispatchIntent` already do.
- Hostile input: `entityConfidence` that is not an object (string, array, `null`) is left alone, and a missing key is not logged.
  Any `operation` value is only a `Map` key. Nothing is iterated or thrown.
- Race: none. Each step is synchronous and per-request.

## Migration / Rollback

No migration: no schema, REST path, environment variable or data change. Rollback is a revert. The three checks then read the
label, the result's scope and the AI's status again.

## Open Questions

1. Should the gate log a result it withholds because the catalogue holds its operation out of scope (D2 c)? Default taken: no.
   That matches a result labelled out of scope, which is not logged. No contract, decision or data depends on the answer.
