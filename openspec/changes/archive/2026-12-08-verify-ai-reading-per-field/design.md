## Context

See `proposal.md` for why. Line numbers are at `main` `c6ca6fd0`, before this change's edit: `src/tools/intent-resolution.ts`
unless another file is named; `summary.ts` is `src/tools/intent-reasoning-summary.ts`.

### Where the reasoning summary is computed today

- `applyReasoningFields` (`summary.ts:480-533`) runs once per request, in `handleResolveIntentTool` (call at `:4796-4803`),
  after the merge, after the post-resolution location gate (`:4738-4743`, which refreshes the deterministic snapshot when it
  replaces the result), after the body strips, the submit-override warning and the specification-activation body, and before
  the M4 block and the dispatch decision (`evaluateDispatchGate`, called at `:4940`).
- It first strips the service-owned keys from the final result (`stripAiServiceFields(result, POST_MERGE_WARNING_REASONS)`,
  `summary.ts:488`), returns when no AI outcome was recorded (`:491`, the exits with no entity resolution), builds `reasoning`
  (`:496-497`) and wraps the rest in a `try` whose `catch` strips the keys again and logs (`:526-532`): a failure omits the
  fields and never fails the request.
- `buildReasoningSummary` (`summary.ts:308-336`) returns nothing without a snapshot (`:313`) and for a read, a destructive
  operation (by the catalogue class, #285) or the authoring of a specification (`:317`).
- `stripAiServiceFields` (`summary.ts:209-218`) deletes `interpretedQuery`, `originalQuery`, `interpretedQueryVerified`,
  `reasoning` and `operationCandidates`, and drops AI warnings under service-owned reasons. `validateAIResolvedResult` calls it
  on the AI's parsed JSON first (`:653`), before anything reads that object; the AI's object is the result object on every path
  that returns it.

### What the deterministic snapshot holds

`DeterministicSnapshot` (`summary.ts:74-81`) is taken by `recordReasoningContext` (`:2934-2943`) from the deterministic result
for the query as received, before the merge can change it, on every exit that went through entity resolution: no AI provider
(`:2990`), the AI rejected (`:3055`), the AI returned a failure (`:3086`), the AI parsed and validated (`:3103`, `resolved` or
`unresolved`). It holds `resolved`, the classified `operation`, the service-type confidence, the location status and whether the
text names a location (`snapshotDeterministic`, `summary.ts:260-269`). It holds none of the deterministic values this change
compares: service type, specification id, location id.

### What the deterministic result carries

- The operation is classified on every call, resolved or not (`:4081-4085`, "always classify, even on resolution failure"). The
  classifier's `unknown` means it found no verb; `reasoning.operation` already treats it as not determined (`summary.ts:321-327`).
- A resolved result carries `constraints.locationId`, `constraints.serviceType` and `specification.specId` (`:4516-4527`). The
  location id is the knowledge base's canonical id when the phrase matched an alias exactly (`locationStatus = 'grounded'`,
  `:4266`); otherwise it is the phrase itself, kept so the downstream service can validate it (`locationStatus = 'unverified'`,
  `:4296-4300`).
- An unresolved result carries none of the three: no location (`:4291`), no specification (`:4336`), no service type (`:4340`),
  confidence too low (`:4448`, `:4455`), the domain ambiguity (`:4229-4238`).

### What the merge compares, and what it returns

- Operation (`:2692`; the AI's object is replaced by the deterministic one when the names match, `:2698`). An AI answer with no
  operation takes the deterministic one (`:2652`).
- Location (`reconcileLocationFromRegex`, `:997`): the deterministic grounded id replaces the AI's when they differ
  (`:1037-1040`, `:1071`), with a gating `LOCATION_DIVERGENCE` either way.
- Targets, preferences, and three constraints: `serviceClass`, `priority`, `redundancyRequired` (`CONSTRAINTS_COMPARED_FIELDS`,
  `summary.ts:47`, used at `:1448`).
- **Never `constraints.serviceType` or `specification.specId`.** `validateAIResolvedResult` only requires them to be present on a
  resolved AI answer that is not an exempt read or destructive one (`:833-836`).

### Reproduction (handler level, on `main` before any source edit)

A throwaway probe on the shared harness (`tests/unit/tools/helpers/reasoning-summary-harness.ts`, one-domain knowledge base,
`submit: true`), deleted afterwards. "Both" = both paths resolved.

| Path | Query / AI answer | Returned op, service type, spec, location (status) | Warnings | `dispatch.ready` |
|---|---|---|---|---|
| agree | `create a surgical slice in Sydney`, honest answer | createIntent, surgical-connectivity, ispec-hss-001, AU-NSW-SYD-HOSP-001 (grounded) | none | true, token |
| both, AI spec differs | AI `specId: ispec-other-001` | ... ispec-other-001 ... | none | **true, token** |
| both, AI service type differs | AI `serviceType: load-balancing` | ... load-balancing ... | none | **true, token** |
| both, AI location differs | AI `locationId: AU-VIC-MEL-001` | location replaced by AU-NSW-SYD-HOSP-001 (grounded) | `LOCATION_DIVERGENCE` | false |
| both, verb typo + unknown location | `crat surgical slice in Sydni`, honest answer | createIntent (det. `unknown`), AU-NSW-SYD-HOSP-001 (unverified: det. `Sydni`) | `LOCATION_DIVERGENCE`, `OPERATION_DIVERGENCE`, `LOCATION_NOT_GROUNDED`, `DETERMINISTIC_PATH_PARTIAL` | false |
| both, unknown location echoed by both | `create surgical slice in Sydni`, AI `locationId: Sydni` | Sydni (unverified) | `LOCATION_NOT_GROUNDED`, `DETERMINISTIC_PATH_PARTIAL` | false |
| divergence | AI `submitExistingDraft` | submitExistingDraft | `OPERATION_DIVERGENCE`, `DETERMINISTIC_PATH_PARTIAL` | false |
| AI-only | empty knowledge base | createIntent (det. classified createIntent, unresolved) | `DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED` | false |
| ambiguity, AI resolved | two services named, det. ambiguous | the AI's | `DOMAIN_AMBIGUITY_DIVERGENCE`, `LOCATION_NOT_GROUNDED` | false |
| ambiguity, AI flagged it | AI `ambiguous: true, resolved: false` | the deterministic result (`semanticAi: FAILED`) | `DOMAIN_AMBIGUITY_DIVERGENCE` | false |
| hard block | both ambiguous | unresolved | none | false |
| both failed | empty knowledge base, AI unresolved | unresolved | none | false |
| no AI | provider unavailable | the deterministic result | none | true, token |
| no AI, unknown location | `create surgical slice in Sydni` | Sydni (unverified) | `LOCATION_NOT_GROUNDED`, `DETERMINISTIC_PATH_PARTIAL` | false |
| AI failed | rejected, or unresolved answer | the deterministic result | `AI_PATH_FAILED` | true, token |

The two rows in bold are the gap: the AI's specification or service type differs from the deterministic one, and nothing in the
response says so.

## Goals / Non-Goals

**Goals:**
- A caller reads, per field, whether the deterministic path confirms the reading the response returns: `verified`,
  `contradicted` or `unverified`, plus one overall state.
- The states are the service's: computed from facts the service has, never taken from the AI.
- Nothing that exists today changes: `dispatch.ready`, the token, warnings, errors, `guidance`, `reasoning`,
  `interpretedQueryVerified` (its exact meaning), `requestBody`.

**Non-Goals:**
- Gating on `contradicted` (issue #236, definition 5: a later change may).
- Comparing more fields (targets, constraints, preferences: the merge already compares them and gates on them), or reads,
  destructive operations and specification authoring (D5).
- A verification of the AI's pre-merge reading where the merge replaced it (D2).
- An audit column or migration: the audit row stores named fields (`buildResolutionAuditData`, `:4584-4620`), not `reasoning`,
  and does not store `verification` either.
- Any change under `prompts/`: the AI is not asked for, and not told about, the field.
- Any change to `dispatchIntent`, `evaluateDispatchGate`, the M4 block or the merge.

## Decisions

### D1. One step after the merge, inside `applyReasoningFields`

`buildVerification(reasoning, snapshot, result)` is a pure function in `summary.ts`, called in `applyReasoningFields` right after
`reasoning` is built, inside the same `try`. Why there:
- It is after everything that sets the four fields: the merge, the location gate (whose replacement result refreshes the
  snapshot, `:4741-4743`), the body strips and the activation body. Nothing after it changes them: the M4 block writes
  `dispatch`, `ambiguous`, `operationCandidates`, `renegotiation*` and `guidance`; the dispatch decision writes `dispatch`.
- It is before the response is built (`wrapMcpResponse`, `:1932`) and before the audit row.
- It reuses the snapshot, the AI outcome, the strip of the final result and the fail-safe `catch` (a failure strips the key: the
  field is omitted and the request goes on).

Alternative: compute it in `mergeAIandRegexResults`. Rejected: the merge has many returns, is not reached by the no-AI and
AI-failure exits, and runs before the location gate can replace the result.

### D2. What is compared: the returned result against the deterministic result for the query as received

The left side is the result the response returns, after the merge. The right side is the deterministic snapshot. Why:
- The definition is about the result: computed "after the merge", the overall state ranges over "every field the result uses",
  and "when the AI path failed, the result is the deterministic one, so the same rule applies".
- A caller acts on the returned values; a state about a value the response does not carry cannot be checked against it.
- The AI's pre-merge value differs from the returned one in two places only, and in both the returned value is the
  deterministic path's own: the location the merge replaced with the deterministic grounded id (`:1071`), and the operation of
  an AI answer that wrote none (`:2652`). `verified` is then a true statement about the returned value. The disagreement between
  the paths is still reported, by `LOCATION_DIVERGENCE`, which gates.

Alternative: compare the AI's own reading before the merge. Rejected: it describes a value the response no longer carries, and
it would need a second snapshot of the AI's object before the merge mutates it in place.

### D3. The field map: what each field is compared with, and what counts as the same

| Field | Returned value | Deterministic value (from the snapshot) | The same when |
|---|---|---|---|
| `operation` | `operation.operation` | The classifier's `operation.operation`, whether or not the deterministic result resolved (it is classified on every call, `:4081-4085`). None when absent or `unknown` (no verb). | The catalogue names are equal strings. |
| `serviceType` | `constraints.serviceType` | `constraints.serviceType` of a resolved deterministic result, when a non-empty string. | Equal strings (the canonical service type). |
| `location` | `constraints.locationId` | `constraints.locationId` of a resolved deterministic result whose `entityConfidence.locationStatus` is `grounded`, when a non-empty string. | Equal strings (the canonical location id). |
| `specification` | `specification.specId` | `specification.specId` of a resolved deterministic result, when a non-empty string. | Equal strings. |

Each field's state: no deterministic value → `unverified`; otherwise the returned value equals it → `verified`; otherwise
`contradicted`. Rules and why:
- **Exact string equality.** The values are identifiers from the knowledge base and the catalogue, and the dispatched body carries
  them as they are, so a different string is a different identifier downstream. `interpretedQueryVerified` compares the same
  four values the same way (`compareForVerification`, `summary.ts:383-401`).
- **An ungrounded deterministic location is no value.** It is the phrase the user typed, kept for the downstream service to
  validate (`:4296-4300`), not a location the deterministic path established. Two paths agreeing on it is not verification (the
  reason `applyLocationGroundingWarning` gates an ungrounded location even when both paths agree, PRD #64); and calling the AI's
  canonical id `contradicted` by an echoed typo (`Sydni`) would claim evidence the deterministic path does not have. The
  existing verification of the rewrite requires a grounded location for the same reason (`summary.ts:385`).
- **The operation `unknown` is no value**, as for `reasoning.operation`: two `unknown`s must not count as agreeing.
- **The three entity values only from a resolved deterministic result.** No unresolved return carries them today, so this
  changes no outcome; it pins that a value from a pass that did not complete is never used as evidence.
- **Strict on the returned side.** A returned value that is missing, empty or not a string, against a deterministic value, is
  `contradicted`: the result does not carry what the deterministic path resolved. It only ever turns `verified` into
  `contradicted`, the cautious direction, and it is the same strictness as `compareForVerification`. A returned `unknown` against
  a deterministic `createIntent` is `contradicted` for the same reason; `OPERATION_DIVERGENCE` already reports it.

### D4. The overall state

`contradicted` when any field is; `verified` when all four are; otherwise `unverified`. "Every field the result uses" is all four:
the object is present only beside `reasoning` (D5), that is, for an operation that goes through entity resolution
(`createIntent`, `submitExistingDraft`, `replaceIntent`, `replaceDraft`, and an operation the catalogue does not hold), and a
resolved one carries all four: `validateAIResolvedResult` requires the service type and the specification (`:833-836`), the
merge always leaves an operation, and the location is required by the deterministic path (`:4291`).

### D5. When the object is present, and the no-AI decision

Present exactly when all three hold: the result carries `reasoning`; `reasoning.semanticAi` is `SUCCESS` (the AI path ran and
resolved); the result is resolved (`resolved === true`). Omitted otherwise:

| Path | `verification` |
|---|---|
| agree | present; all four `verified` for an honest answer |
| AI-only (deterministic unresolved) | present; `operation` from the classifier, the other three `unverified` |
| divergence | present; `operation` `contradicted` (or `unverified` for a deterministic `unknown`) |
| ambiguity, the AI resolved and the deterministic path flagged it | present; the deterministic result is unresolved, so the three entity fields are `unverified` |
| ambiguity, the AI flagged it | omitted: the AI path did not resolve (`semanticAi: FAILED`), the result is the deterministic one |
| ambiguity, hard block | omitted: the result is not resolved |
| both failed | omitted: the AI path did not resolve and the result is not resolved |
| no AI | **omitted** |
| AI failed (rejected, a failure result, an unresolved answer, a location-gate rescue) | omitted: the result is the deterministic one |
| read, destructive, specification authoring, missing or too-short query | omitted: no `reasoning` |

**No AI: omitted, not "all verified".** The issue left the choice to this design. Why omitted:
1. There is no AI reading to verify. The object is "verification of the AI's reading", and the other AI-reading field,
   `interpretedQuery`, is omitted on the same paths.
2. "Every field `verified` against itself" would be false for a field the deterministic path did not establish. The probe's
   `create surgical slice in Sydni` with no AI returns the location `Sydni` unverified, held by `LOCATION_NOT_GROUNDED`, with
   `reasoning.location: NOT_GROUNDED`; `verification.location: verified` beside them would say the opposite. The same holds for
   a query with no verb.
3. A caller reads the no-AI case from `reasoning.semanticAi: SKIPPED` (and `FAILED` for the AI-failure paths).
4. For a later gate on `contradicted`, absent means nothing is contradicted, which is true: one path cannot contradict itself.

When the AI path failed the result is the deterministic one, so the same rule applies (issue #236, definition 4): omitted.
An unresolved result is omitted too: it asks for refinement, is never dispatched (`evaluateDispatchGate`, `RESULT_NOT_SETTLED`,
`:4678`), and its fields are not a reading to act on.

Alternatives considered:
- All four `verified` with no AI (the issue's other option). Rejected for reason 2.
- The same rule run against the deterministic result itself (`verified` where it has a value, `unverified` elsewhere). Honest,
  but it reports a "verification of the AI's reading" with no AI reading behind it, and the issue offered two options, not this.
- Reads and destructive operations with an `operation` state only. Rejected for this change: their operation and target are
  already checked by the AI-only corroboration (`aiOnlyResultIsCorroborated`), the other three fields do not exist for them,
  and `reasoning` is scoped the same way, so the two fields describe the same set of results.

### D6. The service owns the key: an AI-written `verification` is removed at ingress

`stripAiServiceFields` deletes `verification` with the other service-owned keys. It runs on the AI's JSON in
`validateAIResolvedResult` (`:653`) before anything reads it, on the final result at the top of `applyReasoningFields`, and in its
`catch`. So an AI-written value cannot reach the result on any path, including the paths where the object is omitted and the
result is the AI's own (both failed). Coordination with #327, which trims unknown AI keys in `validateAIResolvedResult`:
`verification` is removed by the strip above, before that trim, and must stay a removed key, not a kept one.

After #327 (PR #332) merged, `trimAiAnswerKeys` keeps only `AI_ANSWER_KEYS`, which does not hold `verification`. So the
trim removes an AI-written one at ingress too, and logs its name and type in `AI answer keys removed`; the strip is a second
layer there. The merge with that change moved `verification` in #332's test
(`tests/unit/tools/intent-resolution-answer-keys-ingress.test.ts`) from its unknown keys to its service keys:
- its schema-key list counts it as the service's;
- its owned-key table checks that an AI-written one leaves the response unchanged on every path;
- one test checks that the service's computed value replaces a forged one;
- the object-valued unknown-key case moved to another name (`verifiedBy`).

Mutation, on the merged code:
- With the strip's `delete` reverted, the trim still removes the key at ingress. One test in the new file still fails: the throw
  case, where the `catch` strip must remove the service's value.
- With the `delete` reverted and `verification` added to `AI_ANSWER_KEYS`, 9 tests fail in the new file and 3 in #332's.

### D7. No gating

Nothing reads `verification`: not `evaluateDispatchGate` (`:4667-4687`: the operation, `resolved`, `refinementNeeded`,
`ambiguous`, the warnings), not the M4 block, not `applyInterpretedGuidance`, not `dispatchIntent`. It adds no warning. Pinned by
tests: a `contradicted` specification or service type on an otherwise agreeing answer (the bold probe rows) is still
dispatch-ready with a token, and `evaluateDispatchGate` returns the same decision with and without the object. This is stated
honestly in the docs: such an answer is dispatch-ready today with no signal; after this change it is still dispatch-ready, now
with a visible `contradicted`.

### D8. The contract: one optional field

`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` gains, after `reasoning`:
`verification: z.object({ overall, operation, serviceType, location, specification }).optional()`, each
`z.enum(['verified', 'contradicted', 'unverified'])`. `IntentResolutionResult` gains `verification?`. Other call sites:
- MCP: the SDK checks `structuredContent` against the schema; the new field is optional, so every existing result stays valid.
- REST: `POST /api/v1/nlp/resolutions` returns the parsed text of the tool result (`src/interfaces/rest-api.ts:744`), so the wire
  shape is the handler's JSON; no REST path or envelope changes.
- `dispatchIntent`: its `resolveResult` input is `z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA).partial().passthrough()`
  (`src/tools/dispatch-intent.ts:81-84`). A result passed back as returned is accepted. A `verification` value outside the enums
  is now rejected at input validation, where before it passed through as an unknown key; a malformed `reasoning` is rejected the
  same way today. No dispatch code reads it.
- #237 (`dispatch.verdict`) and #328 (`operation.target`) add other keys to the same schema; this one is a separate top-level
  key, so the merges are additive.

### D9. "The reasoning summary shows the states"

Read as: the states belong to the reasoning summary capability. They are computed in its module (`summary.ts`), recorded in its
"Reasoning summary recorded" log line (states only, never a value), specified in `resolution-reasoning-summary`, and documented
in the user guide's reasoning-summary section. They are not copied into `reasoning`: that would duplicate them, and
`reasoning`'s five keys are fixed by its schema and pinned by tests.

### D10. Tests (TDD)

A new unit file, `tests/unit/tools/intent-resolution-verification.test.ts`, written first and run red:
- `buildVerification` as a pure function: each field's three states, the rules of D3, the overall state, the omissions of D5.
- Through the real handler (the shared harness and `ai-answer-paths.ts`): a table over the paths of D5 and the four fields, with
  honest-answer controls whose `dispatch.ready` and warnings are the probe's (so they also pin "nothing else changed").
- An AI-written `verification` on every path that returns the AI's object, and on paths where the object is omitted.
- No gating: the bold rows stay dispatch-ready with a token; `evaluateDispatchGate` is unchanged by the object.
- The schema accepts the field, rejects a value outside the enums, and a result without it stays valid; `dispatchIntent`'s input
  accepts a round-tripped result.
- The log line carries the states and no value.
- A throw inside the step after the object is computed leaves the result with none (the `catch` strip), and the call resolves.
One existing test changes: `intent-resolution-deterministic-partial.test.ts` pinned that `applyReasoningFields` changes only
`warnings` and `reasoning`; the step now also writes `verification`, so that key is excluded beside `reasoning`. No other
existing test changes.
The integration file gets one phase: the agreeing scripted answer plus a forged `verification`, over REST against the real
knowledge base, asserting the service's states and readiness unchanged.

## Risks / Trade-offs

- [Risk] A caller reads `verification.overall: verified` as "safe to dispatch". → Mitigation: the guide says it never changes
  `dispatch.ready`, which stays the one readiness signal, and that `verified` does not mean the AI understood the request.
- [Risk] A case or format difference in an identifier is reported `contradicted`. → Mitigation: the values are canonical ids
  from the knowledge base, and the body that would be dispatched carries the returned string, so a different string is a
  different identifier downstream. The state is non-gating: the cost is a visible state, not a hold.
- [Risk] `location: verified` beside `LOCATION_DIVERGENCE`, when the merge replaced the AI's location with the deterministic
  one. → Mitigation: documented (D2): the state describes the returned value, the warning describes the paths, and the warning
  still gates.
- [Risk] A `contradicted` result is dispatch-ready. → Accepted by the definition (no gating in this change). It was
  dispatch-ready before with no signal at all.
- [Risk] Merge conflicts with #237, #326, #327 and #328 in `intent-resolution.ts`. → Mitigation: this change edits only the
  result type and the schema there (one property each), the import list from `summary.ts`, and the comment above the
  `applyReasoningFields` call; the logic is in `summary.ts`.

## Failure modes considered

- **A throw while computing** (an AI value of an unexpected type): the comparison reads properties with optional chaining and
  compares with `===`, so it does not throw on any JSON value; if anything in `applyReasoningFields` throws, its `catch` strips
  the key and the request goes on with the field omitted.
- **Data drift between the snapshot and the result:** the snapshot copies plain strings before the merge mutates the
  deterministic result in place (the merge pushes warnings into it and shares its operation object), so later changes do not
  reach it. The location gate's replacement refreshes it (`:4741-4743`).
- **Backward compatibility:** the field is optional and additive. A caller that ignores it sees no change.

## Migration / Rollback

No migration: nothing is stored. Rollback removes the field; a caller then sees it absent, which is already what it sees with no
AI, on the AI-failure paths and for reads.

## Open Questions

None. The one question the issue left open (no AI: all `verified`, or omitted) is decided in D5.

## Follow-ups (found, not fixed here)

- A gate on `contradicted` (issue #236, definition 5), in particular for the specification and service type, which no gate
  compares today.
