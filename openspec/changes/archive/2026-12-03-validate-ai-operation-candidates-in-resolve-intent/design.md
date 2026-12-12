## Context

See `proposal.md` for the motivation. Line numbers are at `HEAD 3dcbfb70` and were re-read for this change.

**Where the AI's candidate list enters and who reads it.** `validateAIResolvedResult` (`intent-resolution.ts:600`) is the one
place the AI's parsed JSON becomes a result. Its only check on the AI's `operation` object is three types
(`:640-646`: `operation` a string, `operationClass` a string, `inScope` a boolean); then #259's block (`:648-660`) passes an
array `candidates` through `boundOperationCandidates` (`operation-classifier.ts:417-427`), which bounds each `reason` and keeps
at most 8 entries and, by its own comment and #259's D8, leaves `operation`, `confidence`, other keys and non-array values
alone. `normalizeAIOperation` (`operation-classifier.ts:436-462`) does check candidates (catalogue operation, confidence
defaulting to 0.5), but its callers are `classifyOperationAI` and the evaluation harness, not `resolveIntent`.

Readers of `operation.candidates` after the merge:

- The M4 block (`:4397-4410`): guard `!refinementNeeded && operation?.candidates?.length`; sets `dispatch: { ready: false }` and
  `ambiguous: true`; maps `operation`, `reason`, `confidence` into `operationCandidates`; joins `reason ?? operation` into
  `guidance` when it is unset; logs the whole list.
- `dispatchIntent` (`dispatch-intent.ts:342-367`): with `override: true` it refuses when the operation's confidence is 0 or
  when `Array.isArray(operation.candidates) && operation.candidates.length > 0`. Engram #846 records that these two are the only
  refusals before an override bootstraps a signed token, so a non-empty list is a real hold.
- `overrideCanLiftDispatch` (`intent-reasoning-summary.ts:434-439`): the same two conditions, to decide the proceed-or-re-send
  guidance.
- The response itself: `operation` is a result field, so the list is returned as it stands, checked against
  `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (`:277-281`, and `operationCandidates` at `:289-293`) by the MCP SDK, because the tool
  registers it as `outputSchema` (`src/interfaces/mcp.ts:366`). `wrapMcpResponse` (`:1807-1816`) drops `null` values first.
  The REST route does not check the output schema (read, not run: of the files in `src/interfaces/`, only `mcp.ts` uses `outputSchema`).

The AI's `operation` is the one the result carries on three paths (#259 design, Context): the AI is the only path that resolved;
neither resolved and the AI's failure is returned; both resolved and the two name different operations. When both name the
same operation the deterministic one replaces it, and the AI's candidates are gone.

## Finding: the issue's impact items on the unmodified code

The probe is a handler-level test through the real `handleResolveIntentTool` with the shared scripted AI
(`tests/unit/tools/helpers/reasoning-summary-harness.ts`), the three paths above, and every sink: the response fields, every
logger call at all five levels, and every audit write. The response is also parsed with `z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA)`,
the check the MCP SDK makes. The probe was a throwaway file; the committed tests hold the same cases. Each row held on all three
paths unless it says otherwise.

| AI's `operation.candidates` | Response | `guidance` | Log | Output schema |
|---|---|---|---|---|
| `[{operation: 'OPCANARY-' + 5,000 y, confidence: 0.5}, {createIntent, 0.5}]` (no reason) | ambiguous, held; the long string in `operation.candidates` and `operationCandidates` | 5,061 characters, the long string | `Dispatch blocked: ambiguous operation`, 5,183 characters | passes |
| `[{createIntent, 0.5}, {operation: 'Authorization: Bearer sk-live-CREDCANARY123 password=hunter2CREDCANARY', 0.5}]` | ambiguous, held; the credential in both lists | carries the credential, unmasked | carries the credential | passes |
| `[{operation: 'launchMissiles', 0.5}, {createIntent, 0.5}]` | ambiguous, held | `please clarify: launchMissiles; createIntent` | names it | passes |
| an entry with `confidence` missing, `'0.9'` or `null` | ambiguous, held | names the operations | no text | **fails**: `operation.candidates.0.confidence: expected number, received undefined` (or `string`), same for `operationCandidates.0` |
| an entry with `operation` `42`, `{x: <credential>}`, `null` or missing | ambiguous, held | `42`, `[object Object]`, or an empty slot (`please clarify: ; submitExistingDraft`) | the object's credential, for `{x: …}` | **fails**: `operation.candidates.0.operation: expected string` |
| `'createIntent or submitExistingDraft'` (a string), or `{length: 2, 0: {…}}` | `resolved: false`, one error `INTERNAL_ERROR / UNEXPECTED_ERROR: Unexpected error: gatedResult.operation.candidates.map is not a function` | none | `Intent resolution failed` (error) | passes (it is an error result) |
| `{first: …, second: …}` or `42` | not ambiguous, held by the path's own gate | the path's own | no candidate line | **fails**: `operation.candidates: expected array` |
| `[null, {submitExistingDraft, 0.5}]` | `resolved: false`, `UNEXPECTED_ERROR: Cannot read properties of null (reading 'operation')` | none | `Intent resolution failed` | passes (error result) |
| `['createIntent', {submitExistingDraft, 0.5}]` | ambiguous, held; `operationCandidates[0]` is `{}` | an empty slot | no text | **fails** |
| `[{createIntent, 0.5, note: <credential>}, {submitExistingDraft, 0.5}]` | `note` with the credential in `operation.candidates` (not in `operationCandidates`) | names the operations | carries the credential | passes |
| `refinementNeeded: true`, `[{operation: 'createIntent'}]` or a string | no M4 block, no `operationCandidates` | the AI's own | no candidate line | **fails** (`confidence`, or `expected array`) |
| `[{operation: 'launchMissiles', confidence: 0.5}]` (every entry not in the catalogue) | ambiguous, held | `please clarify: launchMissiles` | names it | passes |
| `[]` | not ambiguous, held by the path's own gate (`OPERATION_DIVERGENCE`, `AI_ONLY_UNCORROBORATED`/`LOCATION_NOT_GROUNDED`, or `resolved: false`) | the path's own | no candidate line | passes |

No audit write carried any of the text. Read with the issue:

1. Impact item (a) is real: the `reason ?? operation` fallback is the same exposure #257 closed for `reason`.
2. Impact item (b) is real: each of those shapes turns an answer into an MCP protocol error, also where the M4 block does not run
   (`refinementNeeded`), so a fix in the M4 block alone would not cover it.
3. Impact item (c) is real, in a different form from the issue's guess: the throw does not escape the handler, it is caught and
   the whole resolution is replaced by an internal error. A `null` entry does the same. A non-array without a `length` fails the
   output schema instead.
4. An extra key is the same exposure through a field nobody reads (not in the issue).
5. The last two rows are the design question the issue asks about: a list of only invalid entries holds the result as
   ambiguous today, and an empty list does not.

Also observed, out of scope: an AI `operation` object without `confidence` fails the output schema at `operation.confidence`
on all three paths (the three-key check at `:640-646` does not include it).

## Goals / Non-Goals

**Goals**
- Every entry the response, `operationCandidates`, `guidance` or a log carries from an AI-written `operation.candidates` names
  an operation the service knows, carries a numeric confidence, and has no key but `operation`, `confidence` and `reason`.
- No AI answer's candidate list can make the response fail the output schema or turn the resolution into an internal error.
- No dispatch decision, readiness or warning changes: wherever "is `operation.candidates` a non-empty array" was true, it stays
  true, and wherever it was false, it stays false.
- An honest list (the prompt's shape) and every service-written candidate come back unchanged.

**Non-Goals**
- The AI's top-level `operation` object beyond its candidates: `operation.operation` (checked only for being a string),
  `operation.confidence` (the schema failure above), `operation.reason`, `operation.target.*`. Still open.
- `candidates[].serviceType` (the domain list), and the AI's top-level `guidance` (#239 channel 2, a neighbouring change).
- A range check on `confidence` (0 to 1). The schema asks for a number and nothing decides on a candidate's confidence.
- `normalizeAIOperation`'s own rule (D6).
- Any change to the output schemas, the REST shapes, the M4 block, the merge, or a dispatch decision.

## Decisions

**D1. Keep an entry only if `operation` is one `isValidOperation` accepts and `confidence` is a finite number.**

| Option | (a) text in guidance/log | (b) schema | Honest list | Invented data |
|---|---|---|---|---|
| (a) Keep iff catalogue operation and finite-number confidence; remove others | closed: only catalogue names, which are short identifiers | closed | unchanged | none |
| (b) As (a), but a non-number confidence defaults to 0.5 (`normalizeAIOperation`'s rule) | closed | closed | unchanged | a confidence nobody computed, shown as the model's |
| (c) Bound the `operation` text (`boundAiText`, 64 characters) instead of checking it against the catalogue | narrowed: short hostile text still shown as an operation name | not closed for a non-string or a missing confidence without a second rule | unchanged | none |
| (d) Replace the list with the deterministic classifier's candidates | closed | closed | lost | the deterministic list usually does not exist for this intent; the AI's operation would carry another path's candidates |

(a) is the issue's proposal and what the probes support. `isValidOperation` (`operation-classifier.ts:129-131`) is a lookup in
the catalogue's `Map` (`operation-catalogue.ts:104-106`), so `__proto__`-like strings are not a risk, plus the classifier's own
`unknown` sentinel, which is service text. A kept name is therefore a short identifier the service defines, so the
`reason ?? operation` fallback names something the service vouches for. "Finite number" is what the schema's `z.number()`
needs; JSON cannot carry `NaN` or `Infinity`, but the check costs nothing and holds for an object built in code.

(b) was the strongest alternative: it keeps a real catalogue operation the AI named when only its confidence is wrong, and it is
the rule the classifier's own parser already uses. It is rejected because the candidate's `confidence` is the AI's number as
the response presents it, a caller may rank by it, and a 0.5 the service made up looks exactly like one the model wrote; the
hold the entry stood for is kept by D3 anyway, so the only thing (b) adds is the operation's name in the guidance, for an
answer that broke the shape the prompt asks for (`prompts/intent-resolution.md:108`). (c) still returns AI text where a caller
expects an operation id, and does not close (b) on its own. (d) mixes provenance, which #259's D1 avoided for the same reason.

**D2. A kept entry is rebuilt with `operation`, `confidence` and `reason` only.** Probe row (d): an extra key reaches the
response and the log. The output type is `{ operation, confidence, reason? }` (`OperationCandidate`), and the schema lists those
three; a fourth key has no reader, so removing it cannot change anything a caller relies on. An entry with no other key is
returned as the same object, so an honest list is not copied. The `reason` is kept as it is here (any type) and left to
`boundOperationCandidates`, which already removes a non-string one and bounds a string one: one rule for `reason`, in one place.

**D3. A non-empty list never becomes empty: one stand-in entry takes the place of a list the check emptied.**
Three readers decide on "non-empty array" (Context). An empty list is not ambiguous to any of them, so without this a list of
only invalid entries, which today is ambiguous, held by the M4 block and refused by `dispatchIntent` under `override: true`
(probe rows "every entry not in the catalogue"; and for the shapes that failed the schema, the REST route still returned the
list), would become a result the override can lift: a dispatch decision change, through a change meant only to clean text.

| Option | Ambiguity and override refusal | Invented data | Other effects |
|---|---|---|---|
| (a) Stand-in `{ operation: 'unknown', confidence: 0, reason: 'competing operation not recognised' }` when a non-empty list loses every entry | kept, for every reader | one entry, all service text, with the classifier's own sentinel | guidance `Ambiguous operation — please clarify: competing operation not recognised` |
| (b) Let it become empty | lost: M4 does not run; `override: true` is no longer refused | none | a decision change |
| (c) Keep it empty and set `ambiguous: true` on the result | M4 hold kept by the gate (`ambiguous`), but `dispatchIntent` and `overrideCanLiftDispatch` read the list, not the flag | none | the override refusal is still lost |
| (d) Treat the AI's whole `operation` as absent (the incomplete-operation precedent at `:640-646`) | the merge falls back to the deterministic operation, and on the both-resolved path the `OPERATION_DIVERGENCE` hold disappears | none | can release a hold |

(a) is the only option that keeps every reader's decision. The stand-in is service text throughout: `unknown` is the classifier's
sentinel (`operation-classifier.ts:86`), `isValidOperation` accepts it, the catalogue has no entry for it so nothing can
dispatch it, its confidence 0 says the service has none, and its reason is one short literal in `operation-classifier.ts`, which
#259's pin test already checks against the bound. It is added only when the AI wrote a non-empty list, and only once.
A list that keeps at least one entry gets no stand-in: it stays non-empty on its own.

**D4. A `candidates` value that is not an array is absent; `null` is left alone.** `dispatchIntent` and the reasoning summary
already read a non-array as "no candidates" (`Array.isArray`), and the M4 block's `?.length` was the only reader that took a
string (or an object with a numeric `length`) for a list, and it threw. Removing the key makes every reader agree with the two
that were already right, and the response satisfies the schema. This is the "treat a non-array as absent" of the issue, and the
same treatment `sanitizeResolutionErrors` gives a non-array `warnings` (`:573-581`). `null` is not counted or logged: the prompt's
own example answer writes `"candidates": null` (`prompts/intent-resolution.md:133`), `wrapMcpResponse` drops it, and every reader
treats it as absent already, so touching it would only add a log line to an honest answer.

**D5. Where: one helper, called where #259's helper is called.** `sanitizeAiOperationCandidates(raw)` in
`operation-classifier.ts` (the file that owns `OperationCandidate`, `isValidOperation` and `boundOperationCandidates`) checks
the entries (D1, D2), adds the stand-in (D3), then calls `boundOperationCandidates` on the result, and returns the list plus
counts. It returns the same array when nothing changed, and `undefined` for a non-array. The shape check runs before the cap of
8, so eight valid entries behind invalid ones are kept. `validateAIResolvedResult`'s #259 block calls it instead of
`boundOperationCandidates`; nothing else in `intent-resolution.ts` changes. That is the ingress #259's D2 chose for the same
reasons: every reader, including the response's own `operation` on a `refinementNeeded` answer, sees one checked value, and
the M4 block (which a neighbouring change works near) is not edited. Alternatives: (a) a second pass in the M4 block, rejected
because the schema failure also happens where M4 does not run (probe), and it is the region the neighbouring work reads; (b)
a separate check before #259's call in `intent-resolution.ts`, rejected because it splits one list's cleaning across two
blocks of `intent-resolution.ts` and the issue asks for one pass.

**D6. `normalizeAIOperation` is not changed.** Its rule differs (a non-number confidence becomes 0.5; an emptied list is
dropped), and it has no `resolveIntent` caller. Changing it would change `classifyOperationAI` and the evaluation harness, which
this issue is not about. Stated as an open question.

**D7. Logging.** #259's info line `AI operation candidates bounded` stays the one line for this list, written only when something
changed, with the new counts beside its own: `entriesInvalid` (removed by the check), `entriesTrimmed` (kept, extra keys removed),
`notAList` (a non-array was removed), `standIn` (the stand-in was added), `entriesDropped`, `reasonsChanged`. Counts and booleans
only, never an entry, a key name or a value (the convention of #250 and #259). Level `info`, as #259: the answer is held either
way and a malformed list is not an operator-actionable fault. Keeping the message means the existing documentation of it
(`docs/analysis/intent-resolution-pipeline.md`) is extended, not replaced.

**D8. Tests.**
- Handler-level, `tests/unit/tools/intent-resolution-candidate-shape.test.ts`, through the real handler and the shared harness. The
  handler-call plumbing #259's test defined locally (`aiOperation`, the three paths, the every-sink capture, the AI-path guard) moves
  to `tests/unit/tools/helpers/operation-candidates-harness.ts`, and #259's test imports it, so the two files do not duplicate it.
  Each issue item has its own cases on the paths it applies to; every case reads every sink, checks the output schema the way
  the MCP SDK does, and proves the AI answer was used.
- Helper-level, `tests/unit/tools/operation-candidate-shape.test.ts`: identity for an honest list, each removal kind and its
  count, trimming, the stand-in, the non-array cases (`null` is the caller's, tested at handler level), check-before-cap, the invariant "non-empty array in, non-empty
  array out; anything else in, no list out" over a battery of hostile values, and the service's own candidates unchanged.
- One added phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (CI job `ai-stub`). It cannot run here (no cluster,
  no `OPENAI_API_KEY`, no knowledge-base submodule), so its first real run is CI.

## Risks / Trade-offs

- [A client relied on an AI-written candidate outside the catalogue, a non-numeric confidence, or an extra key] → none in this
  repository reads candidate content beyond the M4 block; the shapes in (b) and (c) produced an error for MCP callers today.
- [A valid operation the AI named is removed because only its confidence is wrong] → accepted (D1); the hold it stood for is
  kept (D3), and the prompt asks for a confidence.
- [The stand-in's guidance text reads oddly to a user] → it says what happened in service words; it appears only for an answer
  that broke the prompt's shape. The wording is one literal.
- [A catalogue operation is renamed or removed and an honest AI list names the old one] → the entry is removed, the stand-in keeps
  the hold; the same rule `normalizeAIOperation` applies already.
- [A future path puts an AI `operation` into a result without `validateAIResolvedResult`] → the handler-level tests read every sink
  on every path, so a bypass shows as a failure.
- [Merge conflict with the neighbouring `guidance` work in `intent-resolution.ts`] → this change edits only the #259 block and the
  import line; the PR names the lines.
- [The integration phase cannot run here] → the unit files hold the behaviour; stated in the PR.

## Failure modes considered

- Backward compatibility: no schema change; a response the service would give for an honest answer is unchanged (tested on all
  three paths and for the deterministic path's own candidates).
- Hostile shape: a non-array, a `null` or primitive entry, an array entry, an object `operation`, an object with a numeric `length`,
  a list of a million entries: none throws (the check reads `typeof` and one `Map` lookup per entry), and the cap still applies.
- Race and data drift: none; the helper builds a value from one request's object, and nothing stored holds the candidates (the
  audit row stores the operation's name, service and class).

## Migration / Rollback

No migration: no schema, REST path, environment variable or database change. Rollback is reverting the helper and the call; the
shapes in the table above then produce the same text, protocol errors and internal errors again.

## Open Questions

1. `normalizeAIOperation` uses a different rule for the same shape (D6). Aligning the two is a small follow-up, and an owner
   decision because it changes `classifyOperationAI`.
2. The AI's top-level `operation.operation` and `operation.confidence` (observed: a missing confidence fails the schema the same
   way). A follow-up issue is recommended; none was opened here.
3. Whether the live model writes `operation.candidates` in any of these shapes. Not determinable here.
