## Context

See `proposal.md` for why and for the observed table. Line numbers are `src/tools/intent-resolution.ts` at `main`
`84dcbde7` unless another file is named.

### Who writes the body of an `authorSpecDraft` result, and where it is read

| # | Site | What happens to the body |
|---|------|--------------------------|
| 1 | deterministic path `:3660-3666` | returns `buildSpecActivationBody()` (`spec-body-builder.ts:83-85`, `{ lifecycleStatus: 'ACTIVE' }`) before any knowledge-base lookup. Reached for the classifier's `authorSpecDraft` only, which needs a submit verb and a spec or draft reference (`operation-classifier.ts:283-296`), so it is always an activation. |
| 2 | AI answer `:318` | `requestBody: z.record(z.string(), z.unknown()).optional()`. Not validated at parse time, not read by any prompt for this operation. |
| 3 | both-resolved merge `:2178-2290` | starts from `aiResult`. When the operations match, only `aiResult.operation` is replaced by the deterministic one (`:2267-2276`); the AI's `requestBody` stays. |
| 4 | AI-only branch (`mergeAIandRegexResultsInner`, deterministic failed) | returns `aiResult` with its body, plus `DETERMINISTIC_PATH_FAILED` and the grounding or provenance warning. |
| 5 | strip in `handleResolveIntentTool` `:4286-4291` | `createSpecification` and every other operation are stripped to an allowlist; `authorSpecDraft` is skipped, on the premise of site 1. |
| 6 | token `:4465-4469` | `buildConfirmationBody(operation, requestBody)` copies the body as it is; `signConfirmation` signs it. |
| 7 | `dispatchIntent` override `dispatch-intent.ts:477-479` | when the posted result is not ready, rebuilds the confirmation body from the posted `requestBody`. |

The premise of site 5 holds for site 1 only. Sites 3 and 4 hand the AI's body to sites 6 and 7.

### Probe

The handler-level test the issue asked for is the permanent unit file (`tests/unit/tools/intent-resolution-spec-activation-body.test.ts`).
Run against unmodified `main` before any edit, 12 of its 18 tests failed and the 6 controls and pins passed; a throwaway
probe over the same six AI answers recorded `dispatch.ready`, warnings and the token for the table in `proposal.md`.
Reading it:

- **The exposure is real and wider than the issue guessed.** An extra key, a status other than `ACTIVE`, both, an empty
  object and an omitted body were each shown and signed as written, with `dispatch.ready: true`, no warning, and a token
  that verifies over what was shown.
- **Why the gate is open.** The grounding warning fires for a non-empty `constraints.locationId` the deterministic path
  did not ground, and an activation names no location (`own-ai-claimed-fields-in-resolve-intent` probe). A model that
  fills `locationId` is held by `LOCATION_NOT_GROUNDED`; one that leaves it empty (the flow-through value the
  AI-only dispatch-gate tests call a placeholder echo) is not. Nothing in this change relies on that: the body is replaced whether the result is ready or held.
- **What is *not* determined.** Whether ID-MS rejects an extra key or another status on
  `PATCH /intentSpecification/draft/{draftId}`. Not examined: the repository has no ID-MS contract for it
  (`catalogue/intent-operations.openapi.yaml:303-322` says only `type: object`, "Draft partial update / activation").
  `RETIRED` has its own operation and its own safety class in the catalogue (`retireSpecification`, destructive); whether
  a `lifecycleStatus` in an activation PATCH would be honoured as a retirement is exactly the unexamined part.

## Goals / Non-Goals

**Goals**

- The body shown for confirmation, and signed, for an `authorSpecDraft` result is `{ lifecycleStatus: 'ACTIVE' }` on every
  path: both resolved, AI alone, deterministic alone.
- A key or a status the AI wrote can never be signed; neither can an omitted body (a `PATCH` with no body).
- The honest case, and the deterministic-only case, are byte for byte what they were: same body, same token.

**Non-Goals**

- Which operations are dispatch-ready, any warning, any schema (`RESOLVE_INTENT_TOOL_*_SCHEMA`), the REST paths.
- `target.draftId` on an AI-only result (AI-written, uncorroborated; held by `AI_ONLY_UNCORROBORATED`; issue #240's
  list).
- Any warning, including `NL_DRAFT_OVERRIDDEN` on an AI-only activation (D2).
- The body of the other operations. `createIntent` and `createSpecification` bodies are the AI's by design and are
  stripped to an allowlist; they are untouched.
- The body a caller posts back to `dispatchIntent` with `override: true`: it is re-signed from what the caller sends, by
  design, and the caller is the one party who may edit it.
- Editing a draft's fields by natural language. `spec-body-builder.ts:70-80` calls it "a different, deferred capability";
  nothing here adds it or removes it.

## Decisions

### D1. Take the service's constant, not a new allowlist (the owner decision of the issue)

The issue offered two options. Compared on what each does with each AI answer in the table, not on size alone:

| AI `requestBody` | Option 1: set `requestBody` to `buildSpecActivationBody()` | Option 2: strip to an allowlist that pins key and value |
|---|---|---|
| `{ lifecycleStatus: 'ACTIVE' }` | unchanged | unchanged |
| `{ lifecycleStatus: 'ACTIVE', extra: 'x' }` | `{ lifecycleStatus: 'ACTIVE' }` | `extra` deleted: same |
| `{ lifecycleStatus: 'RETIRED' }` | `{ lifecycleStatus: 'ACTIVE' }` | undecided: **rewrite** to `ACTIVE` (this *is* option 1 for the value), **delete** the key (signs `{}`, a merge patch that changes nothing: a "confirmed" activation that does not activate, with `dispatch.ready: true`), or **withhold** (a new gating warning and a new reason in `DISPATCH_GATING_WARNING_REASONS`, which changes which results are dispatch-ready) |
| `{}` or no body | `{ lifecycleStatus: 'ACTIVE' }` | nothing to strip; the key must be *added*, which a strip never does (`stripUnknownKeys` only deletes). Signs `{}` or no body unless an add is written too |

*Why option 1.* Every row where option 2 is not identical to option 1 is a row where option 2 needs a rule the issue
rules out (a changed warning or gate) or a rule that is option 1 again (write `ACTIVE`). An allowlist cannot, by what it
is, repair a missing or a wrong value; it can only delete keys. So option 2 is option 1 plus a filter that never
changes the outcome. It also adds a second place that spells the key and the value (the allowlist beside the builder),
which can drift from `buildSpecActivationBody`, and the existing strippers' log line carries the key the model wrote
(`stripUnknownKeys`: `path: requestBody.<key>`), model-written text in a log.

*What option 1 costs, and why it is accepted.* (a) It discards what the model wrote without a trace in the result; the
log line of D4 is the trace. (b) It is a constant, so it must be revisited if drafts become editable by natural
language: then the body would be derived from the request, and a value check (not a key filter) would be what is needed,
so option 2's allowlist would not have been the right shape either.

*Alternative inside option 1: do it in the merge* (when the operations match and the deterministic body exists, take
`regexResult.requestBody`). Rejected: it covers only the both-resolved path, leaves the AI-only result carrying the AI's
body, and puts a special case into the merge, which the parallel work in this file touches.

### D2. Where: right after `applySubmitOverrideWarning`, in `handleResolveIntentTool`, before the token

The strip keeps skipping `authorSpecDraft` (`:4310-4318`, its comment now says the body is replaced instead). The
replacement is a separate call, `applySpecActivationBody`, placed immediately **after** `applySubmitOverrideWarning`
(`:4339`) and before `applyReasoningFields`, the M4 block, the gate and the token. It runs on the final result, after every
merge and gate (`applyLocationGate` included), so one place covers all three paths, and nothing that signs or gates reads
an AI body. The helper sits next to `stripUnknownRequestFields` (`:1728`) and the call is a few lines below the strip,
far from the M4 block (`:4346-4354` before this edit) that the parallel change (issue #257) edits.

*Why after the warning, not at the strip (found by the Cross-Agent Review of the first version of this change, which put it
at the strip).* `applySubmitOverrideWarning` (`:795-809`) returns unless `requestBody.submit` is a boolean. On the
both-resolved path `reconcileDraftFromRegex` (`:830-835`) has already overwritten the AI body's `submit` with the
deterministic one, which for this operation is `undefined`, so no warning depends on the AI there. On the AI-only path it
does: an AI that writes a boolean `submit` into an activation body, with the caller's `submit: true` and draft wording in the
text (`submit the draft intent specification ...` is), gets `NL_DRAFT_OVERRIDDEN`; replacing the body first would silently
drop it. The task says no warning changes, so the replacement waits until the warning has been computed, and a test pins
the warning (`the submit-override warning is as it was`). The cost is that this one warning still reads a value only the AI
can have written for an operation whose body has no `submit`. That is a pre-existing oddity and is **left open** (Open
Questions): dropping it is a warning change, which is the owner's decision, not this change's.

*The later readers of the body* are the reasoning step (`buildReasoningSummary` returns none for `authorSpecDraft`;
`verifyInterpretedQuery` reads only an Intent body's `expression...preferences`, which an activation body does not have,
for the display flag `interpretedQueryVerified`), the dispatch gate (no body) and the token. They now see the constant.

### D3. An unresolved result with no body is left alone

`applySpecActivationBody` returns without writing when the result carries no body and is not `resolved`. Setting a body on
a refinement or error response would add a field to responses this change was not asked about. When there is a body, or
the result is resolved, the constant is written: a resolved `authorSpecDraft` must have one (the deterministic path
always gives one), and an unresolved result's AI body is replaced rather than left as a body the service never built.

### D4. One `info` line, counts and booleans only

`'Replaced the request body of an authorSpecDraft result with the service activation body'` with `requestId`, `hadBody`
(a boolean) and `bodyKeyCount` (a number, or null when the body was not an object). Logged only when the body written
differs from the constant (compared by `JSON.stringify`, the form that is signed), so the honest path and the
deterministic path add no line. Never a key, a value or the body: AI-written text stays out of logs (the policy of
`bound-ai-text-in-resolve-intent`). A unit test seeds a canary key and value and asserts neither reaches any `info` or
`warn` call.

### D5. The AI-only result: the same constant, held as before

An AI-only `authorSpecDraft` is held (`AI_ONLY_UNCORROBORATED`, or `LOCATION_NOT_GROUNDED` with a location), so no token is
signed at resolve time. It still returns a `requestBody`, and `dispatchIntent` with `override: true` rebuilds the
confirmation body from it (site 7). With the constant in the result, the request that override previews is the constant.
The hold, the warnings and `dispatch` of the AI-only result are identical to the honest answer's (a differential test
compares the whole result).

## Risks / Trade-offs

- **[The position after the warning is order-sensitive]** Someone may move the call up to the strip and lose
  `NL_DRAFT_OVERRIDDEN` on an AI-only activation. → Mitigation: the comment at the call says why, and a characterisation test
  fails if the warning goes.
- **[An AI-only "edit" of a draft shows the activation body]** The AI prompt describes `authorSpecDraft` as "submit/edit
  an EXISTING spec draft" (`prompts/intent-resolution.md:90`), but the service only builds the activation body. Before,
  an AI-only edit answer showed the AI's own body; now it shows `{ lifecycleStatus: 'ACTIVE' }`. → Mitigation: the
  confirmation body is what is sent, so the user is shown exactly what they confirm; the result is held and needs
  `override: true`; the deterministic path has always given this body for the same operation; edit is a deferred
  capability. Narrowing the prompt wording is left to the owner (Open Questions).
- **[A legitimate caller read the AI's body]** → Nothing in this repository does; the only AI body that could have been
  legitimate is the constant itself.
- **[The comparison for logging uses `JSON.stringify`]** A body with a non-JSON value cannot occur: it was parsed from JSON.
  → Mitigation: the log only gates one line; the write does not depend on it.
- **[Merge conflict with issue #257]** → Mitigation: this change edits `:1747` (a new function after
  `stripUnknownRequestFields`), the comment at the strip's skip (`:4310`) and one call at `:4339`; the other change is at
  `:4346-4354` (lines before this edit).

## Migration Plan

No migration. Rollback is reverting the commit: the only data written is the response and the log line.

## Open Questions

1. Does ID-MS reject an extra key, or a `lifecycleStatus` other than `ACTIVE`, on `PATCH /intentSpecification/draft/{draftId}`?
   **Not examined**: nothing in this repository answers it, and this change does not need the answer.
2. Should `prompts/intent-resolution.md:90` and `prompts/operation-classification.md:17` say "submit/activate" instead of
   "submit/edit" for `authorSpecDraft`, since the service builds no edit body? Prompt text is outside this change.
3. Should `NL_DRAFT_OVERRIDDEN` fire at all for an `authorSpecDraft` result? Its body has no `submit`, the deterministic
   result for the same operation never carries the warning, and on an AI-only result it depends on the AI having written
   `submit` into the body (D2). Left as it was, because dropping it is a warning change.
4. Should a `target.draftId` the AI writes on an AI-only result be checked against the draft id in the query? Same family
   as this issue (an AI-written value the service signs into the path), but it changes the path, not the body, and is held
   by the provenance backstop today.
