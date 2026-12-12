## Context

Line numbers are on `main` at `aa3a56c2`, before this change.

- `classifyOperation` (`src/tools/operation-classifier.ts:232-374`) reads the operation from verbs and nouns. Its destructive
  branch (`:262-265`) runs first for any text with a delete verb (`DELETE_VERB`, `:177`) and no create verb, and returns
  `deleteIntent` with the id after "draft" or "intent". `IntentOperation` (`:60-88`) names one delete the classifier produces:
  `deleteIntent`. `deleteDraft` and `retireSpecification` are catalogued but reachable only as a hand-posted result (the NOTE at
  `:68-78`). No catalogued operation deletes a report.
- `extractIdAfter` (`:201-211`) matches the noun case-insensitively and returns the token from the text it is given. Every caller
  gives it `cleanedLower` (`:237`), the lowercased text with emoji stripped.
- `intentRegexResolution` (`src/tools/intent-resolution.ts:4289`) classifies first, then returns early for `authorSpecDraft`,
  destructive and read operations; anything else goes to the knowledge-base pipeline. `doIntentResolution` (`:3149-3214`) runs
  the AI for every query except a missing or too-short one, a query with no AI provider (deterministic only), and
  `createSpecification` (`:3211`, deterministic only, because the AI prompt is built around the Intent shape).
- The M4 block in `handleResolveIntentTool` sets `OPERATION_UNDETERMINED` with the guidance "Could not determine what action to
  take. Please specify an explicit action…" for an `unknown` operation unless `refinementNeeded` or `ambiguous` is set
  (`:5217-5222`).
- `aiOnlyResultIsCorroborated` (`:3026-3044`) compares each AI-carried id with the deterministic one by `===`.
- `dispatchIntent` refuses an override of a confidence-0 operation with `OVERRIDE_NOT_ALLOWED` and the operation's
  `confidenceReason` (`src/tools/dispatch-intent.ts:457-472`), and a result whose signed verdict is not ready with
  `DISPATCH_NOT_READY`.

## Goals / Non-Goals

**Goals:** the issue's expected behaviour. A delete that names a report, or anything else with no delete operation, is not
`deleteIntent`; it comes back as a result that cannot be dispatched, with a reason that says what was asked. Ids keep the case
the user typed, pinned by tests. The four texts of the issue and `delete intent int-1` are tested.

**Non-Goals:** classifying `deleteDraft` or `retireSpecification` (a new destructive ID-MS operation from NLP needs its own
design: an `If-Match` read, the prompt, the M4 gates); changing the AI prompt; changing the dispatch gate or `dispatchIntent`;
case-folding ids anywhere else; the create-or-delete ambiguity of a text with both verbs.

## Decisions

### D1. Which deletes are refused: any mention of a report or a specification

The destructive branch extracts its target id as before, removes that id from the text, and then looks for a noun from a fixed
list, `UNDELETABLE_NOUNS`: `report(s)` (also `intent report`, `intentReport`, `intent-report`, `intent_report`) and
`spec(s)`/`specification(s)` (with the same `intent` forms). Any match, anywhere in the rest of the text, refuses the delete.

*Why any mention, not the object of the verb:* the object is not reliably the first noun. "delete intent int-1 report rep-2" and
"remove intent int-1's report rep-2" name the intent first and the report as the thing to delete; reading the first noun would
delete the intent. A destructive operation is the one place a wrong guess costs most, so a text that names both fails closed: the
reason tells the caller to name only the intent to delete it.

*Why these two nouns:* they are the IC-MS/ID-MS resources besides intents that the request vocabulary already uses (the report
reads of #328, the spec branch's `SPEC_SIGNAL`), and no operation the classifier names deletes them. Other words ("delete the
Sydney slice") describe an intent by its service, which `deleteIntent` already covers.

*Matching:* a noun counts wherever the characters on both sides of it are not letters or digits. Any punctuation therefore
joins a compound that names it (`intent-report`, `intent.report`, `weekly_report`, `q3-report`), and so does a report or
specification id written onto the noun (`report-7`, `spec.v1`). A longer word does not (`reporting`, `special`, `ispec`,
`respec`, `report2go`), and a full stop after the noun ("delete the report.") is the end of the sentence. This is the third
version of the rule. Review CR-001 found that the first, which treated `.` and `-` around the noun as part of an id, let "delete
intent-report rep-2 of intent int-1" through as `deleteIntent` of `int-1`; CR-003 found the second still did so for
`intent.report`, and it let "delete report-7 of intent int-1" through as well. Each exception for punctuation was there to keep an
id that contains a noun from being read as the noun; taking the target id out first (below) does that without one, so the rule
needs none.

*Why the target id is removed first:* an id can start or end with a noun (`report-7`, `spec-001`, `q3-report`, `int-7-spec`),
and the rule above would read it as the noun. The id the delete would target is the one token the user meant as an id, so
taking it out keeps "delete intent report-7" a delete of that intent, and leaves every other mention to the noun check. Only the one
occurrence the extractor read is taken out, at its position (`extractIdMatchAfter`), never every copy of its text: an id can be
`intent-report` (the `intent-` prefix makes it id-like), and review CR-002 found that removing every copy let "delete intent
intent-report and delete its intent-report rep-2" through as `deleteIntent`. Any other id stays in the text: one that is not
a noun ("rep-2") does not matter, and one written onto a noun ("delete intent int-1 report-7") is refused, which is fail-closed.

`REPORT_NOUN` (#328) is not reused: its `\b` counts `_` as a letter, so it misses `weekly_report` and `intent_report`. For a read
that only loses a hint; for a delete it would fail open.

Alternatives: (a) refuse only when the report noun comes before "intent" — fails open on the two phrasings above; (b) map a
specification delete to `deleteDraft`/`retireSpecification` — out of scope (Non-Goals); (c) a hold or candidates on
`deleteIntent` — the result would still name `deleteIntent` and the intent id, which the issue says it must not.

### D2. The refused result: `unknown`, reason `unsupported`, no target

`make('unknown', { confidence: 0, reason: 'unsupported', confidenceReason })`. `unknown` is the classifier's existing sentinel:
not catalogued, so not in scope, never dispatch-ready (`evaluateDispatchGate`), and confidence 0 makes `dispatchIntent` refuse an
override. A new `reason` value, `unsupported` (`UNSUPPORTED_REQUEST_REASON`), tells it apart from `unresolvable` (no verb found):
the classifier understood the request, and no operation performs it. `reason` is a free string in the MCP output schema, so no
schema changes. The predicate `isUnsupportedRequest` is how `resolveIntent` recognises it.

No target: an id would only invite a later step (an AI-only merge's `pickTarget`, a caller posting it back) to aim it at
`deleteIntent`. The reason is service text: "Asked to delete a {noun}, which cannot be dispatched: no operation this service
resolves deletes a {noun}. To delete an intent, name only the intent, for example "delete intent int-1234"." The noun comes from
the fixed list; nothing the user typed is repeated, so the text is safe for the override refusal message and the logs.

### D3. resolveIntent asks the caller to rephrase, deterministically, without the AI

`doIntentResolution` classifies once up front and sends an unsupported request to `intentRegexResolution` before the no-AI
branch and the AI call; `intentRegexResolution` returns `{ ...buildRefinementResult(undefined, confidenceReason), operation }`
right after its too-short check.

*Why skip the AI:* every other request runs the AI because it can catch a deterministic misreading of a dispatchable request.
Here no operation the AI can name is the one asked for. An AI that answered `deleteIntent` of the mentioned intent would win the
AI-only merge; `AI_ONLY_UNCORROBORATED` would hold it (the deterministic `unknown` corroborates nothing), but the response would
name `deleteIntent` and the intent id and say "re-send with an explicit operation" instead of what was asked. `createSpecification`
already skips the AI for a similar reason (`:3211`).

*Why a refinement:* `refinementNeeded` makes the M4 block keep the guidance instead of writing `OPERATION_UNDETERMINED`'s
"specify an explicit action" (the caller did name one), and the result skips the knowledge-base pipeline, whose service and
location questions do not apply.

*Why before the no-AI branch:* that branch records a reasoning context, so without an AI the result would carry a `reasoning`
block (`operation: DIVERGED`, `deterministic: FAILED`) for a request that never went through entity resolution. Returning first
gives the same response with and without an AI provider, and no `reasoning`, as for a missing or too-short query.

### D4. Ids are read from the text as typed

Every `extractIdAfter` call in `classifyOperation` gets `cleanedIntent` (the text as received, emoji stripped) instead of
`cleanedLower`; `classifyReportRead` gets it too, with its "intent report" rewrite made case-insensitive. `hasExistingDraftRef`
keeps the lowercased text: it only asks whether an id exists.

*Why:* the issue asks either to keep case or to show from the IC-MS/ID-MS contract that ids are always lowercase. The contract
says the opposite of the second: every path id is `{ type: string }` with no pattern, and the stub IC-MS issues `IR-<uuid>-001`.
The AI path already keeps case (`TARGET_ID_SHAPE` accepts `A-Z`), so the two paths now agree on a mixed-case id, and
`aiOnlyResultIsCorroborated`'s `===` no longer fails a verbatim AI copy against a lowercased deterministic one.

The id rules are otherwise unchanged (#284): at least three characters, no trailing `.`, id-like (a digit, a known prefix or a
UUID head, each tested case-insensitively). Capitals do not make a token an id: "show intent ABC" still names none.

## Risks / Trade-offs

- [A text that names a report or a specification only in passing ("delete intent int-1 created from spec ispec-1") is refused]
  → Fails closed: nothing is dispatched, and the reason says to name only the intent. No test, eval row or prompt example uses
  such a phrasing.
- [A caller relied on lowercased ids from the classifier] → Ids now come back as typed. Nothing in the repository compares a
  deterministic id case-insensitively; the dispatcher, the verdict and the audit row take the id as given.
- [An IC-MS deployment that matches ids case-insensitively] → Unaffected: an id the user typed in lowercase is still lowercase.
- [The AI is not asked about such a request] → It could only name an operation the request did not ask for. A misread (a word
  from the list used another way) fails closed with the reason, and the caller rephrases.

## Migration Plan

No data migration. Rollback: revert the commit; a delete that names a report is `deleteIntent` of the mentioned intent again,
and ids are lowercased again. Confirmation tokens are unaffected either way: a token signs the path it was issued for.

## Open Questions

(none)
