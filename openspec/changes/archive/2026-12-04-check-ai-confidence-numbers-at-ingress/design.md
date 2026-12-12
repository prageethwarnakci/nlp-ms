## Context

See `proposal.md` for the symptom. Line numbers are at `HEAD b2f5d3c0`, re-read for this change, before its own edit. The checks
this change sits beside are #303's (`check-ai-domain-candidates-at-ingress`, Engram
`architecture/ai-domain-candidates-checked-at-ingress`), #271/#275's (`ai-operation-object-shape`, Engram
`architecture/ai-operation-object-shape-check`) and #257/#265's cap and shape check of `operation.candidates`
(`sanitizeAiOperationCandidates`, `src/tools/operation-classifier.ts:487`; `MAX_OPERATION_CANDIDATES`, `:381`).

### Where the AI's numbers go today

`doIntentResolution` parses the AI's answer with `JSON.parse` (`parseAIResponse`, `src/tools/intent-resolution.ts:464`). It
checks the answer once (`validateAIResolvedResult`, `:629`, called at `:2957`, its only production caller), removes an
AI-written `locationStatus` (`removeAiLocationStatus`, `:2958`, #304), and merges. Nothing checks `confidence` or
`entityConfidence`. These are the readers of the AI's numbers:

| Reader | What it does with the AI's numbers |
|---|---|
| `doIntentResolution`, `:2963-2970` | on a resolved answer whose three entity numbers are not `undefined`, sets `confidence = Math.min(location, serviceType, spec)`; a string gives `NaN` |
| `reconcileLocationFromRegex` (both resolved), `:989-1080` | reads `entityConfidence.location ?? 0` to decide whether the deterministic location wins (`:1022-1025`); writes `locationStatus` onto the object when it is truthy (`:1004-1008`); recomputes `confidence` (`:1076-1080`) |
| the boost (both resolved, operations agree or the AI wrote none), `:2521-2526`, `:2571-2576` | `(aiResult.confidence ?? 0) >= 0.95` and the deterministic one too: `confidence = 1.0`, `entityConfidence.spec = 1.0` |
| `applyLocationGroundingWarning`, `:2619-2646` | reads `entityConfidence.locationStatus` (the deterministic one, synced by the reconcile) |
| `applyLocationGate`, `:4403-4433` | on a both-failed AI result with `CONFIDENCE_TOO_LOW`, re-runs the deterministic path only when `entityConfidence.location === 0` (`:4421`) |
| `buildResolutionAuditData`, `:4453-4454` | writes both to the audit row (`confidence NUMERIC`, `entity_confidence JSONB`, `migrations/001_create_resolutions_table.sql:9-10`) |
| `wrapMcpResponse`, `:1918-1925` | JSON writes a non-finite number as `null` and the replacer omits it; the MCP tool validates the result against `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (`:284`, `confidence` `:339`, `entityConfidence` `:340-345`; registered at `src/interfaces/mcp.ts:224-230`); the REST route (`src/interfaces/rest-api.ts:387`) does not validate |

No dispatch gate reads these numbers. `evaluateDispatchGate` (`:4523-4544`) reads the operation, `resolved`, `refinementNeeded`,
`ambiguous` and the warnings; `dispatchIntent`'s override check reads `operation.confidence`
(`src/tools/dispatch-intent.ts:354`), as does the reasoning summary (`src/tools/intent-reasoning-summary.ts:452`). The numbers
reach a dispatch decision only through the two indirect readers above: the location the reconcile keeps, and whether
`entityConfidence` exists for the grounding status.

The merge branches that return the AI's object are: divergence with the AI confident (`:2250-2302`), the hard block keeping
the AI (`:2305-2358`), both failed (`:2361-2423`), only the AI resolved (`:2426-2448`) and both resolved (`:2464-2603`).

### Observed (handler-level probe on `b2f5d3c0`)

The shared scripted-AI harness (`tests/unit/tools/helpers/reasoning-summary-harness.ts`), with the AI's answer given as raw
text so that `1e999` reaches `JSON.parse`. The paths are #303's, with the same knowledge bases:
- F1: both paths agree, AI resolved;
- F2: only the AI resolved (empty KB);
- F3: both failed (empty KB, AI unresolved);
- A1: the hard block (two services, AI ambiguous);
- A2: the divergence with the AI resolved (two services);
- A3: the divergence with the AI flagging the ambiguity (one service).

The resolved answers carry `confidence: 1` and the entity numbers `{1, 1, 1}`, which equal the deterministic ones. The
unresolved answers carry `0.5` and `{1, 0.5, 0}`. "Schema ✗" means the response fails `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`.

**Top-level `confidence`** (`entityConfidence` present):

| Path | `1e999` | `-0.2` | `1.5` | `"high"` | `null` |
|---|---|---|---|---|---|
| F1, F2, A2 | `1` (recomputed from the entity numbers, `:2968`) | `1` | `1` | `1` | `1` |
| F3, A1 | **schema ✗** | **returned** | **returned** | **schema ✗** | omitted |
| A3 | the deterministic result is returned | | | | |

The same answer on F1 or F2 with no `entityConfidence` (nothing recomputes it):
- F1: `1e999` and `1.5` are boosted to `1` (`:2521`), `-0.2` is **returned**, `"high"` **fails the schema**;
- F2: `1e999` and `"high"` **fail the schema**, `-0.2` and `1.5` are **returned**.

**`entityConfidence`**:

| Path | `location` missing | `spec: "high"` | `location: 1.5` | `serviceType: -0.2` | `spec: 1e999` | `null` | `"high"` (a string) |
|---|---|---|---|---|---|---|---|
| F1 (`ready: true`) | ok (the reconcile wrote the deterministic 1) | **schema ✗, `ready: true`** | **returned**, `ready: true` | **returned** (and `confidence: -0.2`), `ready: true` | ok (the boost wrote `spec: 1`) | removed, `LOCATION_NOT_GROUNDED`, held | **`UNEXPECTED_ERROR`** |
| F2 (held) | **schema ✗** | **schema ✗** | **returned** | **returned** | **schema ✗** | removed | **schema ✗** |
| F3, A1 (held) | **schema ✗** | **schema ✗** | **returned** | **returned** | **schema ✗** | removed | **schema ✗** |
| A2 (held) | **schema ✗** | **schema ✗** | **returned** | **returned** | **schema ✗** | removed | **schema ✗** |
| A3 (held) | the deterministic result is returned | | | | | | |

More cases from the same probe:
- On F1, a number or boolean `entityConfidence` throws as the string does: `reconcileLocationFromRegex` assigns
  `locationStatus` onto a primitive (`:1006`). An array `[1, 1, 1]` comes back `dispatch.ready: true` and **fails the schema**.
- A read both paths resolve (`show intent int-12345`) with `entityConfidence.spec: "high"` **fails the schema** beside
  `dispatch.ready: true`.
- F1 with an unverified location (`... in Perth`), where the AI wrote another `locationId`, keeps the AI's location for
  `1.5` and the deterministic one for `-0.2` (`:1024`). Both are held by `LOCATION_DIVERGENCE`.
- F3 with an AI `CONFIDENCE_TOO_LOW` and `location: 0` runs the location-gate rescue (`:4421`) even when `serviceType` is
  `"high"`.

**Domain `candidates`**: 50 complete entries are returned whole on every path (A3 included: the AI's list is the fallback).

No case changes `dispatch.ready` from false to true. `NaN` cannot reach the check through the handler (it is not JSON;
`parseAIResponse` returns `PARSE_FAILURE`), so the unit tests give it to `validateAIResolvedResult` directly. Read from the
code and not run: a string `confidence` would fail the audit insert into the `NUMERIC` column. That write is fail-open
(`auditResolution`, `src/db/audit-repository.ts:147-156`), so the resolution row would be lost and a warning logged.

## Goals / Non-Goals

**Goals**
- Every AI-written `confidence` and entity number that reaches the caller is a finite number from 0 to 1, or is absent.
- No AI answer can make the response fail `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, or make the agree path throw, through these
  fields.
- At most 8 AI domain candidates, keeping the valid entries ahead of the cap.
- The patch's comments say what the code does.
- Every honest answer unchanged (same object, no log line). No dispatch decision becomes looser. No schema or REST change.

**Non-Goals** (owner decisions in #313, recorded only)
- Cross-checking the AI's service type and spec against the deterministic path when both resolve (#296 follow-up).
- Checking an AI candidate's `domainKey` / `serviceType` against the knowledge base's real domains (#303 follow-up).
- Whether a dispatch-ready result may carry a low AI confidence such as 0.7 (#296 open question 2).
- `operation.confidence` and `operation.candidates[].confidence`: #271 and #265 already require a finite number; their range
  is #271's region (`checkAiOperationObject`) and is listed as a follow-up.
- Keys other than the three numbers on `entityConfidence`: `locationStatus` is removed by #304 (`removeAiLocationStatus`);
  any other key is left as written (follow-up).
- Anything after the `resolved` return of `validateAIResolvedResult` (#314's region).

## Decisions

**D1. The check runs in `validateAIResolvedResult`, before the `resolved` return, after #303's.** #303's D1 reasons apply:
it is the one place every AI answer passes, and it runs before any merge branch reads or copies the object. It must sit before
the `resolved` return (`:764`) because the unresolved answers (F3, A1) are returned with their numbers. It must sit before
`removeAiLocationStatus` and the recompute (`:2958-2970`), so those see only checked numbers. One helper,
`checkAiConfidenceNumbers`, sits beside #303's helpers and returns the checked result (the same object when nothing changed)
and what it did, for the log. It needs the deterministic result, which the function already receives (#303's fourth
parameter). Alternatives:
- check each reader (the recompute, the reconcile, the boost, the location gate, the audit row): rejected, five places, and a
  sixth added later would miss it;
- check at the output (`wrapMcpResponse`): rejected, the readers above would still decide on raw numbers.

**D2. One range for every AI confidence: a finite number from 0 to 1.** #303's `isCandidateConfidence` (`:2037`) is renamed
`isConfidenceInRange` and used by the candidate check, the merges' predicate and this check. The type (`:111-115`, "0-1") and
the prompt (`prompts/intent-resolution.md:268-286`, "Confidence Scoring") give that range. A number outside it is replaced or removed, never
clamped: a clamped `1.5` would be a number the AI did not write and the service did not compute (#303 D2).

**D3. Top-level `confidence`: a broken value is removed.** A value that is not in range (`null`, a string, `-0.2`, `1.5`,
`1e999`) is removed. The schema allows absence (`:339`). Where the service owns a value for this field, it already writes it
after ingress: on a resolved answer with entity numbers, `doIntentResolution` sets it to their minimum (`:2963-2970`), and the
reconcile recomputes it (`:1076-1080`). The minimum of checked numbers is in range. Alternatives:
- the deterministic path's overall `confidence`: rejected. It describes the deterministic result, which can name another
  service, spec or operation than the AI result it would be written onto. In the boost (`:2521`), "both paths ≥ 0.95" would
  then count the deterministic number twice;
- the minimum of the entity numbers on every path: rejected. On an unresolved answer the service never computes this
  number, so it would be a number nothing computes today.

Result: on F1, F2 and A2 the response is unchanged, still recomputed. On F3 and A1 a broken number becomes no `confidence`
key. On a resolved answer with no `entityConfidence` it becomes no key, so it is not boosted: on F1, `1e999` and `1.5` no
longer become `1`.

**D4. `entityConfidence`: one rule per shape, and a broken number takes the deterministic number for the same entity, or the
object goes.**
- An `entityConfidence` that is not a plain object (`null`, a string, a number, a boolean, an array) is removed. It is not
  rebuilt from the deterministic numbers. A rebuilt object would get the deterministic grounding status from the reconcile,
  so F1 with `entityConfidence: null`, held today by `LOCATION_NOT_GROUNDED`, would become dispatch-ready, which is looser.
  Removed, it is answered as `null` already is today. That ends F1's `UNEXPECTED_ERROR`, and the array's dispatch-ready
  schema failure becomes the held result of `null`.
- In an object, each of `location`, `serviceType` and `spec` that is in range is kept as written. A valid number is never
  rewritten.
- A field that is missing or not in range takes the deterministic path's number for that field only when the deterministic
  path resolved and resolved the same value for that entity:

  | Field | The same value means |
  |---|---|
  | `location` | the same `constraints.locationId` |
  | `serviceType` | the same `constraints.serviceType` |
  | `spec` | the same `specification.specId` |

  The deterministic number must itself be in range. This is the match rule of #294's patch and #303's repair (a candidate
  takes the deterministic number only for the service type the deterministic path resolved,
  `deterministicCandidateConfidence`, `:2061-2064`). The deterministic number for another value describes another entity.
- If any field is still without a valid number, the whole object is removed. The schema requires all three numbers when the
  object is present (`:340-345`), and no number is invented. Other keys of a kept object are left alone, so #304 still removes
  `locationStatus` and logs it.

What each path gets (the observed table's cells):
- F1, and a create both paths resolved to the same entities: every broken field is repaired, so the response is the one for
  the same answer with the deterministic numbers written: schema-valid, with the same `dispatch` state.
- F2, F3, A1, A2: the deterministic path did not resolve, so a broken field removes the object, and the response is the one
  for the same answer with no `entityConfidence`.
- A read both resolved: the deterministic read result has no entity numbers (`:3994-3999`), so a broken field removes the
  object; reads are exempt from the grounding warning (`:2636-2637`), so the result stays dispatch-ready.

Alternatives:
- (a) remove the object on any broken field: rejected. On F1 an answer with one repairable broken number would lose its
  grounding status and be held. That is stricter than its honest equivalent, and the issue asks for replacement where a
  deterministic value exists.
- (b) take the deterministic number for the same field whatever entity it describes: rejected. When the two paths resolved
  different service types or specs it would report the deterministic entity's number on the AI's entity (#296 shows the two
  can differ on the both-resolved path).
- (c) take the deterministic number from a deterministic result that did not resolve (`CONFIDENCE_TOO_LOW` carries entity
  numbers, `:4304`, `:4311`): rejected. On F3 a broken `location` would become the deterministic `0` and start the
  location-gate rescue, which can turn a `resolved: false` result into a resolved one with gating warnings that an override
  can pass. That is looser.
- (d) clamp: rejected, D2.

**D5. The domain list is capped at `MAX_AI_DOMAIN_CANDIDATES = 8`, a separate constant.** In `checkAiDomainCandidates`, after
the entry check, so a valid entry behind invalid ones is kept (#265's order: "the check runs before the cap"). The first 8
valid entries are kept, in the AI's order. The log line gains `entriesDropped` (valid entries past the cap); it is present on
every line, as on #257's.

The constant is separate because the bounds have different sources. `MAX_OPERATION_CANDIDATES` is set by the operation
catalogue the prompt offers (seven operations, `operation-classifier.ts:376-381`). An honest domain list has at most one entry
per knowledge-base domain the intent names with a high-confidence alias (`selectDomainContext`, `:3643-3749`). The
knowledge base documents five domains (`docs/analysis/intent-resolution-pipeline.md`, "Default Location Type"), and an
ambiguous request names two or three. The value 8 is the same: it leaves room for more domains and bounds the two lists
alike. The deterministic path's list is not capped; it is the service's own, one entry per domain. Alternative: import
`MAX_OPERATION_CANDIDATES`. Rejected: a change to the operation catalogue would then move the domain bound.

**D6. Item 3: the comments change, not the call.** `deterministicCandidateConfidence` returns a number only when the
deterministic path resolved. On the merges that happens only on the divergence where the AI flagged the ambiguity and the
deterministic path resolved (A3). On the hard block the deterministic path never resolved: both paths are ambiguous, or the
other one failed (`:2239-2250`). The divergence with the AI confident has an ambiguous, so unresolved, deterministic path.
The comments of `deterministicCandidateConfidence` and `completeDomainCandidates` now say so, and the spec scenario that says
"on an ambiguity merge" now says "on the divergence merge". Dropping the call on the hard block would need a parameter or a
second helper, because `domainCandidatesForAmbiguity` serves both merges, and it would change no output. The comment is the
smaller honest change.

**D7. Logging: one line, types only.** When the number check changes anything it writes one info line,
`AI confidence numbers checked`, with `requestId` and `fields`. Each entry is keyed by field name (`confidence`,
`entityConfidence`, `entityConfidence.location`, `entityConfidence.serviceType`, `entityConfidence.spec`) and holds an outcome
(`replaced` or `removed`) and the received type (`typeof`, with `null` and `array`). It never carries a value. This is the
shape of #271's `AI operation object checked`. An honest answer, or one with no numbers, logs nothing.

**D8. No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts`.** #303's D7 applies unchanged. The check reads
no knowledge-base content, and the unit tests drive the real handler from the AI's raw text through `parseAIResponse`, the
check, the merge and the response, validated with the schema the MCP SDK uses. The REST route the stub test calls does not
validate the output (`rest-api.ts:387`), so a phase could only repeat the unit assertions. The stub's answers carry valid
numbers and fewer than 8 candidates, so this change leaves them unchanged.

## Risks / Trade-offs

- [Unrepairable entity numbers on a create both paths resolved remove the object, and so the grounding status] → The result
  gets `LOCATION_NOT_GROUNDED` and is held. Mitigation: this is stricter, never looser, and needs the AI to write a broken
  number for an entity it resolved differently from the deterministic path. When the entities match, the number is repaired
  and the dispatch state is the honest one.
- [The location the reconcile keeps can change] → It changes only when the object is removed (the locations differ): the
  AI's location number becomes `0`, so a deterministic location with a higher number wins, where `1.5` or a string used to
  keep the AI's. Both are held by `LOCATION_DIVERGENCE` before and after. Mitigation: the deterministic location is the
  checked one; no gate opens.
- [The location-gate rescue no longer runs for an F3 answer with `location: 0` and another broken field] → The AI's failure is
  returned instead of a deterministic re-run. Mitigation: this is stricter (the rescue can only produce a resolved result), and
  an answer whose three numbers are valid still rescues as before.
- [On F1 with no `entityConfidence`, `confidence: 1.5` or `1e999` is no longer boosted to `1`] → The response has no
  `confidence`. Mitigation: no gate reads it; the boost reads a checked number only.
- [A caller read an out-of-range AI number] → It is now absent or the deterministic number. Mitigation: the documented range
  is 0-1; the changelog and the pipeline doc say so.
- [A real request names more than 8 domains] → The first 8 valid entries are kept. Mitigation: five domains exist; the cap is
  one constant.
- [Data drift between the candidate check and this check] → They share one range predicate.

## Migration Plan

No migration: no stored data, schema or configuration changes. Rollback is reverting the commit; the effects are the
response's and the audit row's `confidence` and `entityConfidence`, the cap, and two log lines.

## Open Questions

(none) No decision here changes a contract: every changed response failed the schema, threw, or carried a number outside the
documented range. The two stricter outcomes (D4, Risks) are the honest equivalents of the AI's answer.
