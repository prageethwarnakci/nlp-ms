## Why

GitHub issue #240 asked whether `resolveIntent` still trusts AI-written fields and labels over the catalogue or the
deterministic value. It has three items. PR #254 (`own-ai-claimed-fields-in-resolve-intent`, merged as `52d87dce`,
`Refs #240`) fixed items 1 and 3 and left item 2 open. PR #273 and PR #280 (`checkAiOperationObject`) then changed what
a kept AI operation object looks like. This change settles each item **on evidence, on `main` at `6739867b`**:

- **Item 1** (`entityConfidence.locationStatus`, `operation.operationClass`, both-resolved path). Re-tested through the
  real handler, with the issue's exact cases and the in-vocabulary and out-of-vocabulary wrong labels. **Nothing is
  still exposed.** No source change; the tests become the permanent pins.
- **Item 3** (`TARGET_ID_REQUIRED` keys on the label). Already decided by the catalogue since #254. Re-tested against
  the shapes #280 now produces (`operationClass` and `inScope` of any type). **Nothing is still exposed.** No source
  change; pins only.
- **Item 2** (the submit-override warning's "forcing Acknowledged"). **The text is untrue in one case that can be
  shown:** an AI-only result whose AI kept `requestBody.submit: false` against the caller's explicit `submit: true`.
  The body is a Draft, and the warning says the service is forcing Acknowledged. The text is fixed for that case.
  Whether the service should instead impose the caller's `submit` on that body is the owner's decision and stays open.

## What Changes

- `buildSubmitOverrideWarning(intent, submit, bodySubmit = true)` takes the `submit` of the body the warning is
  attached to. With `bodySubmit` true (every deterministic or both-resolved body, and an AI body that followed the
  explicit `submit: true`) the message is the one the service has always used. With false it says the body keeps
  `submit:false`, creates a Draft and did not get `submit:true`. `applySubmitOverrideWarning` passes the body's value.
  Code `SUBMIT_OVERRIDE`, reason `NL_DRAFT_OVERRIDDEN`, `httpStatus` 200, when the warning is due, where it is added,
  that it is added once, and that it never gates dispatch are all unchanged.
- **No request body is changed.** The body of an AI-only result is still the AI's. `dispatch.ready`, the confirmation
  token, `guidance`, `draftDetectedInNLP` and every other warning are unchanged.
- **Tests.** Items 1 and 3: 96 new handler-level tests in `intent-resolution-ai-field-trust.test.ts` (all pass on
  unchanged source; five mutations of the existing fixes each fail them). Item 2: 8 new tests and one assertion changed
  in `intent-resolution-submit-override-warning.test.ts` (red before the text fix, green after).
- The user guide (`docs/nlp-natural-language-guide.md`) says what the warning means on that path.

## Capabilities

### Modified Capabilities
- `resolution-reasoning-summary`: the requirement "The service reports an explicit submit override on every path that
  returns a request body" now says the message depends on the `submit` of the body it describes.

## Impact

- `src/tools/intent-resolution.ts`: `buildSubmitOverrideWarning` and `applySubmitOverrideWarning` (one wording, one
  argument). No other function changes; the other units of this round edit other regions of the file.
- No contract change: the `RESOLVE_INTENT_TOOL_*_SCHEMA` schemas, the REST paths, the warning's `code`, `reason`,
  `httpStatus` and shape, and every dispatch decision are unchanged. A caller that matches the warning by `reason`
  sees no difference; one that matches the message text sees a different sentence in the one case above.
- Not closed by this change (the PR says `Refs #240`): the owner's decision on imposing the caller's `submit` on an
  AI-only body (design, Open Question 1).
