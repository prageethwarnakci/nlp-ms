## Context

See `proposal.md` for the symptom. Line numbers are at `HEAD c6ca6fd0`, before this change's own edit. The checks this change
extends or sits beside:
- #271/#275's operation object check (`checkAiOperationObject`, `src/tools/operation-classifier.ts:615`; Engram
  `architecture/ai-operation-object-shape-check`);
- #265/#257's operation candidate check and cap (`shapeCandidate`, `:464`; `sanitizeAiOperationCandidates`, `:487`);
- #303's domain candidate check (`checkAiDomainCandidates`, `src/tools/intent-resolution.ts:2173`; Engram
  `architecture/ai-domain-candidates-checked-at-ingress`);
- #313's confidence number check (`checkAiConfidenceNumbers`, `:2286`; `isConfidenceInRange`, `:2052`; Engram
  `architecture/ai-confidence-numbers-checked-at-ingress`). #313's change is still active
  (`openspec/changes/check-ai-confidence-numbers-at-ingress`), so its `ai-confidence-numbers` capability is not yet in
  `openspec/specs/`.

### Where the AI's answer goes

`doIntentResolution` parses the AI's text with `JSON.parse` (`parseAIResponse`, `intent-resolution.ts:464`), reads the raw
`interpretedQuery` (`:3100`), then calls `validateAIResolvedResult` (`:3101`, its only production caller). That function:
1. drops the service-owned keys `interpretedQuery`, `originalQuery`, `interpretedQueryVerified`, `reasoning` and
   `operationCandidates`, in place, with no log (`stripAiServiceFields`, `src/tools/intent-reasoning-summary.ts:209-218`,
   called at `intent-resolution.ts:653`);
2. checks the operation object (`:681`), its candidates (`:697`), the warnings and errors (`:718`), the guidance (`:730`),
   the domain candidates (`:752`) and the confidence numbers (`:771`);
3. returns an unresolved answer as it stands (`:777`); a resolved one gets the checks after that line.

Then `removeAiLocationStatus` removes an AI-written `entityConfidence.locationStatus` and logs it (`:978-984`, called at
`:3102`), and the merge reads the object. On every path but one, the merge returns the AI's object or a copy of it; on the
divergence where the AI flagged the ambiguity, it returns the deterministic result. The handler then writes its own keys:
`dispatch` on every branch of the gate (`:4832-4984`), `operationCandidates`, `renegotiationNeeded` and
`renegotiationReason` on the M4 and renegotiation branches (`:4836`, `:4865-4919`), the reasoning fields
(`applyReasoningFields`), `sessionId` when the caller gave one, and `requestId` (`:4997-4998`).
`wrapMcpResponse` serialises every own key (`:1932-1940`). The output schema is a non-strict `z.object`
(`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, `:284`), so a key it does not name passes the MCP SDK's check. The audit row writes
`entityConfidence` whole (`entity_confidence`, `:4598`).

### Readers of the AI operation's confidence numbers

| Reader | What it does |
|---|---|
| `dispatchIntent`'s override check, `src/tools/dispatch-intent.ts:354-367` | `confidence ?? 0`; refuses `override: true` when it is `0.0` |
| `overrideCanLiftDispatch`, `src/tools/intent-reasoning-summary.ts:449-454` | the same test, to decide whether to write the "re-send with override" sentence |
| the `Operation classified` log line, `intent-resolution.ts:4808-4814` | logs the number |
| the M4 block, `:4831-4844` | copies each candidate's number into `operationCandidates`; decides on "is `operation.candidates` a non-empty array" |

No merge branch reads the AI operation's number. On the agree path the merge writes the deterministic one (`:2557`, `:2571`).
`reconcileOperation` (`operation-classifier.ts:739-781`), which does read it, has no production caller (only
`src/evaluation/`).

### Observed (handler-level probe on `c6ca6fd0`)

The shared answer paths (`tests/unit/tools/helpers/ai-answer-paths.ts`, #313) and #271's operation paths
(`tests/unit/tools/helpers/operation-candidates-harness.ts`, `M4_PATHS`), the AI's answer as raw text so `1e999` reaches
`JSON.parse`. "Override" is `dispatchIntent` with `override: true, dryRun: true` on the response.

**`operation.confidence`**:

| Path | `1.5` | `-0.2` | `1e999` | `0.5` (control) |
|---|---|---|---|---|
| both resolved, different operations | **returned**, held; override passes the confidence check (then `needs_renegotiation`) | same | `0`, override **refused** | `0.5`, as `1.5` |
| only the AI resolved | **returned**, held; override **accepted** (`dry_run`) | same | `0`, override refused | `0.5`, override accepted |
| neither resolved | **returned**, held; override **accepted** (`dry_run`) | same | `0`, override refused | `0.5`, override accepted |
| both agree | `1` (the merge writes the deterministic number), ready | same | same | same |

Every response passed the output schema (`z.number()` accepts `1.5`).

**`operation.candidates[].confidence`** (beside a valid `0.5` entry), on the three paths above: `1.5` and `-0.2` are
**returned** in `operation.candidates` and in `operationCandidates`; `1e999` is removed. Held in every case.

**An extra key on `entityConfidence`** (`{ location: 1, serviceType: 1, spec: 1, note: "…" }`): on F1-F3, A1 and A2 (#303's
paths) the key is **in the response and in the audit row** (`entity_confidence`). On F1 the result is dispatch-ready beside
it. On A3 the deterministic result is returned.

**Unknown top-level keys** (`foo`, `verification`, `renegotiationNeeded: false`, `renegotiationReason`, `sessionId`, a forged
`dispatch`): on the same five paths `foo`, `verification`, `renegotiationNeeded`, `renegotiationReason` and `sessionId` are
**in the response as written**. `dispatch` is overwritten by the gate. The audit row does not carry `foo`. On A3 none of them
is returned.

No case is dispatch-ready because of these values. `NaN` is not JSON (the AI cannot write it), so the unit tests give it to the
helpers directly.

## Goals / Non-Goals

**Goals**
- Every AI-written operation confidence and operation candidate confidence that reaches a caller is a number from 0 to 1, by
  the same predicate as #313's.
- The AI's answer keeps only the keys the response contract allows, at the top level and on `entityConfidence`, before any
  path reads it.
- Every key the service writes after ingress is unaffected.
- Every honest answer unchanged (same object, no log line). No dispatch decision becomes looser. No schema or REST change.

**Non-Goals**
- Extra keys inside `specification`, `constraints`, `targets` or a `warnings[]`/`errors[]` entry: not named by #327
  (follow-up).
- `normalizeAIOperation` (`operation-classifier.ts:685`), which keeps any number as a candidate confidence: it has no
  production caller (`classifyOperationAI`, used by `src/evaluation/` only).
- An AI answer that is JSON but not an object (an array or a primitive in a fenced block): the trim leaves it as it is.
- Anything after the `resolved` return of `validateAIResolvedResult`, and the regions of #326, #236, #237 and #328.

## Decisions

**D1. One range for every AI confidence: `isConfidenceInRange`, moved to `operation-classifier.ts`.** #313 defines it in
`intent-resolution.ts:2052` (not exported). `operation-classifier.ts` cannot import from `intent-resolution.ts`:
`intent-resolution.ts` imports the classifier (`:28`), so that import would be circular. The function moves unchanged to
`operation-classifier.ts`, exported, and `intent-resolution.ts` imports it on its existing classifier import. It is not
redefined. Alternatives:
- export it from `intent-resolution.ts` and import it in the classifier: rejected, a circular import;
- a second definition in the classifier: rejected by the brief, and two definitions can drift;
- a new module for one predicate: rejected, the classifier already holds the AI ingress checks that use it.

**D2. `operation.confidence` outside 0 to 1 becomes `0`, the existing rule's replacement value.** #271 replaces a
non-finite confidence with `0` (`:649`); the range now decides what "broken" means, and the replacement stays. The field is
required by the output schema (`operation.confidence`, `:299`), so #313's "remove" rule for the top-level `confidence`
cannot apply. `0` is what both readers already read a missing number as (the table above). Never clamped (#303 D2: a clamped
`1.5` is a number nobody wrote). Effect: `dispatchIntent` refuses `override: true` for an out-of-range number, as it does for
`1e999` today; that is stricter on the AI-only and both-failed paths, and changes nothing else. Alternatives:
- `0.5`, `normalizeAIOperation`'s default: rejected, it would let an override through for a number the AI did not write;
- the deterministic operation's number: rejected, it describes another classification, possibly another operation;
- remove the field: rejected, the schema requires it.

**D3. An operation candidate whose confidence is outside 0 to 1 is removed.** The same predicate in `shapeCandidate`
(`:469`). A non-empty list that loses every entry gets #265's stand-in entry (`unrecognisedCandidate`, `:454`), so it stays
non-empty. Every reader decides on "is it a non-empty array", so nothing changes but the entries. The log is #265's existing
`AI operation candidates bounded` line (`entriesInvalid`).

**D4. The top level keeps the keys of `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` that the prompt asks the AI to write.**
`prompts/intent-resolution.md` asks for 16 of the schema's 25 keys:

| From the prompt | Keys |
|---|---|
| "Ambiguity Between Multiple Domains", "On Refinement Needed" | `resolved`, `refinementNeeded`, `ambiguous`, `candidates`, `guidance` |
| Step 2.5, "Output in Result" | `operation` |
| "Output Format": "On Success", "On Draft", "On Semantic Reasoning" | `confidence`, `entityConfidence`, `requestBody`, `specification`, `constraints`, `targets`, `draftDetectedInNLP`, `warnings`, `interpretedQuery` |
| "On Location Not Provided", "On Confidence Too Low" | `errors` |

Every other key is removed:
- the schema's keys the service writes (`dispatch`, `operationCandidates`, `renegotiationNeeded`, `renegotiationReason`,
  `originalQuery`, `interpretedQueryVerified`, `reasoning`, `sessionId`, `requestId`);
- any key the schema does not name, including an AI-written `verification`. #236 adds a `verification` field to the schema
  this round and writes it after the merge, so an AI-written one is removed and the service's survives (the coordination
  the brief asks for).

`interpretedQuery` is on the list because the prompt asks for it. `stripAiServiceFields` has removed it before this step, after
`doIntentResolution` read the raw value; that is unchanged.

The trim runs in `validateAIResolvedResult`, before its `resolved` return and after #313's number check (the last check before
that return). Every service-written key is written after it: the merge, the gate, the reasoning step and the correlation ids.
#303's and #270's symbol slots (`AI_DOMAIN_CANDIDATES_REMOVED`, `HELD_AI_GUIDANCE`) survive, because `Object.keys` lists only
string keys and the copy is a spread. The trim returns a copy, so the input is never written. An answer with only allowed
keys is the same object. Alternatives:
- trim at the output (`wrapMcpResponse`, or a strict schema): rejected, it would also remove keys the service writes, and the
  merge would still read the AI's keys;
- remove only the keys the schema does not name: rejected, the decision names the prompt, and an AI-written
  `renegotiationNeeded` or `sessionId` reaches the caller today as if the service wrote it;
- trim before the other checks: equivalent output, but the checks above already copy or replace the fields they own, and the
  decision places the trim beside #303's and #313's.

None of the removed keys is read between ingress and the gate (the readers of `renegotiationNeeded`, `renegotiationReason`
and `sessionId` in `src/` are writers only; `dispatch` is written on every gate branch, `:4832-4984`), so no decision changes.

**D5. `entityConfidence` keeps its three numbers.** `location`, `serviceType` and `spec` are kept as #313 left them.
`locationStatus` is passed on: #304's `removeAiLocationStatus` removes it right after this function and logs
`AI locationStatus removed` (`:978-984`). Removing it here would end that line and change #304's behaviour; leaving it to
#304 gives the same result (the three numbers) with one owner per key, as #271's `candidates` is passed on to #265's check.
Every other key is removed. The trim reads the object #313 returned: by then it is absent or a plain object. The
deterministic `locationStatus` the reconcile writes later is a service key and survives.

**D6. Logging: one line, key names and types, never values.** When the trim removes anything it writes one info line,
`AI answer keys removed`, with `requestId`, `keys` and `keysRemoved`. `keys` lists at most 10 entries
(`MAX_LOGGED_REMOVED_KEYS`), each `{ key, receivedType }`; a key on `entityConfidence` is named `entityConfidence.<key>`.
`keysRemoved` counts every removed key. A key name is AI-written text, so the whole logged name, the `entityConfidence.`
prefix included, is bounded as an AI identifier (`boundAiText(name, MAX_AI_IDENTIFIER_LENGTH)`: one line, best-effort
credential masking, at most 64 characters; review finding CR-001), and it is a
value in an array, never a property name in the log payload (a `__proto__` key would otherwise set the payload's prototype).
The bound and the cap are what the decision's "by key name, never by value" needs for text the AI controls: a key can be
5,000 characters or `Authorization: Bearer …`, and an answer can carry thousands of keys. Item 1's changes are logged on #271's
line (`fields.confidence`, now also for an out-of-range number) and #265's line (`entriesInvalid`).

**D7. The same object for an honest answer.** Each step returns its input when it has nothing to do, so an answer in the
prompt's shape reaches the merge as the object the parser made, and logs nothing new.

**D8. No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts`.** #236 owns that file this round. #303's D7
and #313's D8 apply: the check reads no knowledge-base content, and the unit tests drive the real handler from the AI's raw
text through the parser, the check, the merge, the gate and the response, validated with the schema the MCP SDK uses. The
stub's agreeing answers carry only allowed keys, plus a deterministic `entityConfidence.locationStatus`, which #304 removes as
before; so this change leaves that file's answers and assertions unchanged.

## Risks / Trade-offs

- [An honest model writes an extra top-level key (for example `reason` or `message`, which the prompt forbids)] → It is
  removed and logged; nothing reads it. Mitigation: the line names the key, so a prompt drift is visible in the logs.
- [`dispatchIntent` now refuses `override: true` for an AI operation number outside 0 to 1] → Stricter, as for `1e999` today.
  Mitigation: the number was outside the documented range; the caller can re-resolve.
- [A future prompt change asks the AI for a new key] → The trim removes it until the list follows. Mitigation: a unit test
  pins the list against the schema and the prompt text, so the change shows there.
- [A service key added later at ingress, before the trim] → It would be removed. Mitigation: the trim is the last step before
  the `resolved` return, and a test pins that service-written keys and the symbol slots survive.
- [#236 merges first and adds `verification` to the schema] → An AI-written `verification` is still removed, and #236's is
  written after the merge. Mitigation: a test pins the AI-written one removed; after #236 merges, its own tests pin the
  service's.
- [Log volume from a hostile answer] → One line, at most 10 bounded names and a count.

## Migration Plan

No migration: no stored data, schema or configuration changes. Rollback is reverting the commit; the effects are the
response's and the audit row's AI operation numbers, operation candidates, keys and `entity_confidence`, and one new log line.

## Open Questions

(none) No decision here changes a contract: every removed key is one the schema does not name or one the service owns, and
every changed number was outside the documented range.
