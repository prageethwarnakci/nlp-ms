## Context

See `proposal.md` for the motivation and `specs/resolution-reasoning-summary/spec.md` for the
requirements. Citations below are `file:line` against commit `bd91b454` (the base of this change).

How `resolveIntent` works today, as far as this change touches it:

- `doIntentResolution` runs the AI tool loop and the deterministic path concurrently
  (`src/tools/intent-resolution.ts:2128`), then calls `mergeAIandRegexResults` (`:2197`). Four other
  exits skip the merge: AI unavailable (`:2082`), a specification-authoring operation (`:2097`), an AI
  rejection (`:2139`) and an AI `status:'failed'` result (`:2168`). The path that ran is recorded in an
  out-parameter, `ResolutionPathRef` (`:2040`), set to `regex`, `regex-fallback` or `both`, and is
  written to the audit row only (`:3908`).
- The merge reaches its operation comparison (`operationsMatch`, `:1875`, warning at `:1908-1913`) only
  when both paths resolved. Before that it returns early for ambiguity (`:1530-1683`), both failed
  (`:1692-1748`), AI only (`:1751-1773`) and deterministic only (`:1776-1786`). So `operationsMatch` is
  not a usable source for a status that must exist on every path.
- The deterministic result always carries the operation, classified from the typed text
  (`classifyOperation`, `:3162`; it is also what `applyAiOnlyProvenanceWarning` reads, `:1963-1993`,
  failing closed when it is absent). It carries `entityConfidence` only on its three terminal returns
  (`:3525`, `:3532`, `:3598`, built at `:3512`). Its earlier failures return the operation but no
  `entityConfidence`: knowledge base empty (`:3267`), domain ambiguity (`:3306`), no location (`:3368`),
  no specification (`:3413`), no service type (`:3417`). A named but unmatched location gets
  `locationStatus: 'unverified'` (`:3376`).
- `AI_SEMANTICALLY_REASONED` is written by the AI, not by code: the prompt tells it to
  (`prompts/intent-resolution.md:245`) and the spec calls it informational and not verified. There is
  no whole-query reasoning anywhere in the AI output format. `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`
  (`:203`) is an explicit object that is registered on the tool at `src/interfaces/mcp.ts:366`.
- `locationStatus` is never in the AI's own JSON (`:1948`); only the deterministic path sets it, and
  `applyLocationGroundingWarning` treats anything but `'grounded'` as not grounded (`:1938-1961`).
- `requestBody.humanExpression` is overwritten with the caller's raw text after resolution
  (`:3709-3717`), deliberately, because the model was seen paraphrasing it.
- The dispatch decision is made in the handler (`:3855-3900`): `hasGatingWarning` reads
  `DISPATCH_GATING_WARNING_REASONS` (`:911`). `guidance` is already written in several places and is
  only written when unset in the ambiguity case (`:3773`), as the `operation-ambiguity-candidates` spec
  requires ("Domain-ambiguity guidance is not overwritten").
- `dispatchIntent` rejects `override:true` when the operation confidence is 0 or the operation has
  candidates (`src/tools/dispatch-intent.ts:233-259`).
- `applyLocationGate` can replace the whole result after the merge, by re-running the deterministic
  path when the AI result is unresolved on confidence with location 0 and the text names a location
  (`:3620-3647`).

## Goals / Non-Goals

**Goals:**
- Give the caller, in one place, the AI's whole-query reading, whether it resolves deterministically,
  and which paths succeeded, using only data the service already has plus one extra deterministic pass.
- Keep the trust boundary in code: statuses and the verified flag are computed by the service, not
  reported by the AI (the principle recorded in Engram #2751 for AI-only writes).
- Stay additive: no existing field, warning or gate changes.

**Non-Goals:**
- Lifting or loosening the dispatch gate when a rewrite verifies. That is a separate decision.
- Exposing the AI's chain of thought or any free-text rationale.
- Removing or merging the per-term `AI_SEMANTICALLY_REASONED` warnings.
- Persisting the new fields in the audit trail (follow-up, see Decision 8).
- Any change to `dispatchIntent`, confirmation tokens, or the IC-MS/ID-MS boundary.

## Decisions

### 1. Three optional top-level fields, mirrored in the type and the output schema
`interpretedQuery`, `interpretedQueryVerified` and `reasoning` are added to `IntentResolutionResult`
(`:115`) and to `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (`:203`), all optional, camelCase keys with
UPPER_SNAKE values (owner's choice, 2026-11-29, over keys such as `SEMANTICAL_AI_REASONING`, which
would be the only UPPER_SNAKE keys in a camelCase response).
*Why:* the schema is explicit and its own comment warns that over-tightening it is the most likely way
to break `resolveIntent` (`:170-180`), so the fields must be declared there, and optional.
*Alternative:* put the data in `warnings` as a new reason. Rejected: warnings are an array of
`{code, reason, message, httpStatus}` for conditions, and a status summary and a rewrite do not fit
that shape.

### 2. `reasoning` is built in the handler from a snapshot taken where the paths are known
The merge is not the single exit (see Context), so the status cannot be assembled inside it. Extend the
existing out-parameter pattern: a small context object, written by `doIntentResolution` next to
`ResolutionPathRef`, records the AI outcome (not run, rejected or failed, unresolved, resolved), the
AI's raw `interpretedQuery`, and a snapshot **D** of the deterministic result: `resolved`,
`operation.operation`, `entityConfidence.serviceType` and `entityConfidence.locationStatus` (each
possibly absent). The handler builds `reasoning` from it after `applyLocationGate`, using the final
returned result only for the `operation` comparison.

Rules (the spec states them as requirements):

- `semanticAi`: not run -> `SKIPPED`; rejected, failed or unresolved -> `FAILED`; resolved -> `SUCCESS`.
- `operation`: omitted if the final result has no operation; else `MATCHED` iff it equals D's operation
  and D's operation is a determined one, `DIVERGED` otherwise. That includes D having none (fail closed,
  as `:1989-1995` does) and D being `unknown`: `classifyOperation` returns `operation: "unknown"` when it
  finds no verb, and task 1.1 observed the deterministic path return it with `resolved: true` for
  `crat lb in melb`. Comparing the strings alone would call `unknown` against `unknown` a match when
  the AI path is skipped.
- `serviceType`: `MATCHED` iff D's `entityConfidence.serviceType` is above 0; `UNMATCHED` otherwise,
  including when D has no `entityConfidence` (the deterministic path stopped first). The "above 0"
  threshold counts a partial alias match as matched; task 1.1 observed it: an exact alias gives 1 and
  `create lbs in sydney` (a partial alias, `scoreAliasMatch` `:2733`) gives 0.7.
- `location`: D's `locationStatus` maps `grounded` to `GROUNDED`, `unverified` to `NOT_GROUNDED`, `absent`
  to `ABSENT`. If D has no status, it is `ABSENT` when the typed text names no location
  (`extractLocationPhrase`, `:3006`) and `NOT_GROUNDED` when it names one, which is the same
  fail-closed reading `applyLocationGroundingWarning` applies to a missing status.
- `deterministic`: `SUCCESS` iff D is resolved and `operation`, `serviceType` and `location` are
  `MATCHED`, `MATCHED` and `GROUNDED`; otherwise `FAILED`. An absent location therefore fails it, which
  matches the deterministic path itself, whose `CONFIDENCE_TOO_LOW` and no-location returns are
  unresolved (`:3368`, `:3532`).

Truth table (`CR-001`): every row is a unit-test case in task 2.2.

| AI path | Deterministic result D | `semanticAi` | `operation` | `serviceType` | `location` | `deterministic` |
|---|---|---|---|---|---|---|
| not run (no provider) | resolved, grounded, same operation | `SKIPPED` | `MATCHED` | `MATCHED` | `GROUNDED` | `SUCCESS` |
| rejected or failed (fallback) | resolved, grounded, same operation | `FAILED` | `MATCHED` | `MATCHED` | `GROUNDED` | `SUCCESS` |
| ran, unresolved | resolved, grounded, same operation | `FAILED` | `MATCHED` | `MATCHED` | `GROUNDED` | `SUCCESS` |
| resolved | resolved, grounded, same operation | `SUCCESS` | `MATCHED` | `MATCHED` | `GROUNDED` | `SUCCESS` |
| resolved | resolved, location `unverified`, operation `unknown` so it differs (`crat lb in melb`) | `SUCCESS` | `DIVERGED` | `MATCHED` | `NOT_GROUNDED` | `FAILED` |
| not run or failed | resolved, location `unverified`, operation `unknown` (`crat lb in melb`), final result is D | `SKIPPED` or `FAILED` | `DIVERGED` | `MATCHED` | `NOT_GROUNDED` | `FAILED` |
| resolved | unresolved, has `entityConfidence` (confidence too low) | `SUCCESS` | compared | per D | per D | `FAILED` |
| resolved | unresolved, no `entityConfidence` (no location, no spec, empty KB, no service type) | `SUCCESS` | compared | `UNMATCHED` | `ABSENT` or `NOT_GROUNDED` by the text | `FAILED` |
| ran, unresolved | unresolved, either shape | `FAILED` | compared | as the two rows above | as the two rows above | `FAILED` |
| any | final result has no operation | any | omitted | per D | per D | `FAILED` |
| any (rescued location) | final result is a re-run deterministic result | `FAILED` | compared to final | per D | per D | per D |

"Compared" means compared with the final returned operation, never defaulted. "Per D" means read from
the snapshot by the rules above; the `crat lb in melb` service type is `MATCHED` (live value 1, see
"Pinned mapping").

The rescued-location row: `applyLocationGate` can replace the whole result with a fresh deterministic one
(`:3646`). The statuses describe the result the caller gets, so the handler re-takes the snapshot D from
the replacing result after the gate. It is the same function on the same text, so the first run's D and
the re-taken one agree while the knowledge base is stable, and only the re-taken one is right when it is
not. The AI result was unresolved to reach that branch, so `semanticAi` stays `FAILED`. A unit test
drives that branch with a first pass that resolves nothing and a second that resolves.

The logic lives in pure functions in `src/tools/intent-reasoning-summary.ts`, with the deterministic
resolver injected so it is tested without a knowledge base; `intent-resolution.ts` carries only the
wiring (the snapshot, the handler calls and the schema).

`reasoning` is present exactly when the final result went through entity resolution: it is omitted for
read and destructive operations (which have no request body, `:1951-1952`), specification operations
(`createSpecification` and `authorSpecDraft`),
and the missing or too-short input exits (`:2050-2078`).
*Why this and not a return-type change:* `doIntentResolution` has many early returns, and the file
already chose out-parameters for exactly this reason (comment at `:2029-2040`).
*Alternative:* derive everything from `warnings[]` after the fact. Rejected: it would couple a status
field to warning text and miss cases where no warning is raised.

### 3. `interpretedQuery` is an optional AI field, kept only as safe display text
The prompt output format gains an optional single-line `interpretedQuery`. Code reads it in
`parseAIResponse` (`:371`) and `validateAIResolvedResult` (`:474`) and keeps it only if it is safe
display text (non-empty, one line, at most 200 characters, letters, digits, spaces and `. , % ' ’ - / ( ) & + : _ #`
only) and differs from the input after trimming, whitespace collapsing and case folding. Anything else
is omitted, not truncated or cleaned, because a shortened or edited rewrite could read as a different
instruction. It never feeds `requestBody` (which the AI also builds), and `humanExpression` stays the
verbatim input (`:3709-3717`).
*Why this strict:* the text is echoed into `guidance`, which an agentic caller may treat as trusted
service instruction, so a hostile query that steers the model into instruction-like text is a real
route. The existing AI-warning sanitiser checks shape only (`sanitizeResolutionErrors`, `:453-472`),
which is not enough for text that reaches `guidance`. With no quotation mark allowed in the text, the
double quotes around it in `guidance` cannot be closed early, so no escaping is needed.
*Alternative:* have the service build a normalised query itself from the matched aliases. Rejected: the
deterministic path cannot rewrite what it could not match, which is the case that matters.

*Trust boundary, in two layers:* the AI's parsed JSON is the result object on every AI-resolved path (the
merge returns and mutates it), so the AI can write any key, including `reasoning` and
`interpretedQueryVerified`. `validateAIResolvedResult` therefore deletes the three keys in place first
(`doIntentResolution` reads the raw `interpretedQuery` from the parsed JSON just before, to sanitise it),
and `applyReasoningFields` clears them again before writing the computed values. A rewrite is only
considered when the AI path resolved: an unresolved AI answer counts as "AI failed" and its rewrite is
dropped. If computing the fields throws, they are omitted and the request goes on.

### 4. Verification is one extra deterministic pass over the rewrite, and compares the whole request
When `interpretedQuery` survives Decision 3, the handler calls `intentRegexResolution` once on that
text with the same `submit` value (`:3127`), and sets `interpretedQueryVerified` to `true` only if that
result is resolved, has `locationStatus: 'grounded'`, and equals the final result on `operation.operation`,
`specification.specId`, `constraints.locationId`, **and the targets, constraints and preferences**. Those
last three are compared on the same fields the existing divergence checks use (`reconcileTargetsFromRegex`
`:839`, `reconcileConstraintsFromRegex` `:933`, `reconcilePreferencesFromRegex` `:1105`); task 3.5 reads
those field lists and shares them, so the verified flag and the gating warnings cannot drift apart. The
comparison is strict: a value present on one side only is a difference, and a determined operation is
required on both sides (`unknown` or absent is not verified), so it can only turn "proceed" into
"re-send". The pass runs on the trimmed rewrite. A throw is caught and gives `false`.
*Why compare all of that:* the guidance says "proceed with it" for a verified rewrite, and a gate may be
withholding dispatch for a targets, constraints or preference divergence that the rewrite's location and
operation say nothing about. A rewrite that verifies on location alone would invite an override over an
unrelated divergence.
*Trade-off:* a stricter comparison gives `false` more often (for example when the AI's rewrite drops a
target the caller typed), which only means "re-send" is offered instead of "proceed". That is the safe
direction.
*Cost, stated plainly:* no LLM call, but this pass does knowledge-base retrieval (the fixed KB queries
with limit 40, `:3226` onward), so it is one more pass of the work the deterministic path already does.
It runs only when a rewrite exists, never for a correctly typed query. A task measures the added
latency. `applyLocationGate` already re-runs the same function (`:3646`), so a second pass is an
existing pattern, not a new one.
*Alternative:* trust the AI's rewrite and skip the check. Rejected: the proceed offer would then rest on
AI self-report, which this session showed to be selective (it flagged "crat" but not "melb").

### 5. Guidance is written after the dispatch decision, once, and never over existing text
The "proceed or re-send" text is set after the dispatch gate (`:3855-3900`) so it sees the final
`dispatch.ready`. It applies only when dispatch is withheld and `override:true` could lift it, using
the same two conditions `dispatchIntent` rejects on (confidence 0, or candidates present,
`dispatch-intent.ts:233-259`), and only when `guidance` is unset, matching `:3773` and the
`operation-ambiguity-candidates` spec. When the rewrite is not verified the text does not contain it and
does not mention `override:true`. The received query is echoed only when it is itself safe display text;
otherwise the text says `Your query` without quoting it. Wording is fixed in the spec so tests can
assert it exactly.
*Alternative:* a new dedicated field for the prompt text. Rejected: `guidance` already exists in the
type and the schema (`:142`, `:244`) for exactly this kind of caller-facing instruction, and a caller
that shows `guidance` gets the behaviour with no change.

### 6. No gate change
`dispatch.ready`, the confirmation token and `DISPATCH_GATING_WARNING_REASONS` are untouched. A verified
rewrite still needs `override:true`. The owner can turn "verified" into a lifted gate later as its own
change; doing it here would also change the AI-only provenance gate decided in Engram #2751.

### 7. Keep the per-term `AI_SEMANTICALLY_REASONED` warnings
The `ai-fuzzy-match-confidence-gate` spec requires them, and removing them is a breaking change to
callers that read them. They overlap with `interpretedQuery` for misspelled terms; that redundancy is
accepted.

### 8. Response only; audit persistence is a follow-up
The audit row has fixed columns (`src/db/audit-types.ts`), including `resolution_path` and `warnings`
but nothing for the new data, so persisting needs a Postgres migration and its own rollback plan.
Owner's choice on 2026-11-29: keep this change migration-free.

### Other call sites of the shared type
`IntentResolutionResult` is passed through the merge and reconcile helpers (`:599` onward). The new
fields are optional and written only in the handler, so those helpers are unaffected.
`stripUnknownRequestFields` acts on `requestBody` only (`:1365-1370`), so the new top-level fields are
not stripped. `dispatchIntent` takes the whole result as `resolveResult`; its tool schema leaves extra
properties open, which a task confirms with a test. A grep of `src/interfaces` found the output schema
only at `mcp.ts:366`; a task re-checks whether any REST response schema mirrors it.

## Risks / Trade-offs

- [The AI's rewrite is wrong, or shaped by hostile input] -> Decision 3 keeps only short safe display
  text and never repairs it; Decision 4 marks it verified only when a deterministic pass agrees on the
  whole request; Decision 5 does not echo an unverified rewrite into `guidance`. The docs say "verified"
  means deterministic agreement, nothing more.
- [A verified rewrite invites an override over an unrelated divergence] -> Decision 4 compares targets,
  constraints and preferences as well as operation, specification and location.
- [The verification pass adds latency to every typo case] -> It runs only when a rewrite exists; a task
  measures the added time; if it is too slow the follow-up is to reuse the knowledge-base chunks already
  fetched for the original query where the rewrite does not change the searched terms.
- [The status mapping misreads a deterministic result that stopped early] -> The truth table in
  Decision 2 covers every deterministic return shape and fails closed; task 2.2 tests each row; task 1.1
  records the live values, including the "above 0" service-type threshold, before any code is written.
- [Output schema is stricter than expected and rejects the new fields] -> Fields are optional and
  declared in the schema; a schema test covers a result with and without them.
- [A caller reads `SUCCESS` for `semanticAi` as "trusted"] -> The spec and docs define `SUCCESS` as
  "usable result"; the gate is unchanged, so an AI-only write is still withheld.
- [The verification pass throws or the knowledge base is down] -> Caught; `interpretedQueryVerified` is
  `false`, the proceed offer is not made, and the request is unaffected.
- [Rewrite equals input, or the AI path did not run] -> `interpretedQuery` is omitted and no extra pass
  runs; `reasoning` still reports the paths.
- [A stricter comparison rarely yields `true`] -> Only "proceed" is lost, never safety; the integration
  test for `crat lb in melb` records whether it verifies on live data, and the owner can relax the
  comparison later as its own decision.

## Migration Plan

Additive response fields only, no data migration and no new dependency. Deploy with the normal chart
release. Rollback is reverting the change; callers that ignore unknown fields, including `dispatchIntent`
by its open `resolveResult` schema, are unaffected before and after.

## Open Questions

- Whether a later change should lift the gate for a verified rewrite. It does not alter this change's
  specs or tasks, and it needs its own decision against Engram #2751.
- The shape of the audit column for the follow-up (one JSON column or separate columns).

## Pinned mapping

Task 1.1, measured 2026-11-29 by running `intentRegexResolution` alone (no AI call) inside the live dev
pod (`nlp-ms-dev-local:latest`, built code dated 2026-11-28; dev KB has five domains, the integration KB
three, and the load-balancer domain is in both). Values are as returned; "-" means the key was absent.

| Query | `resolved` | `entityConfidence` | `operation.operation` | `serviceType` | `location` | `locationStatus` | `errors[0].reason` |
|---|---|---|---|---|---|---|---|
| `create lb in sydney` | true | yes | `createIntent` | 1 | 1 | `grounded` | - |
| `create lb in sydni` | true | yes | `createIntent` | 1 | 0.85 | `unverified` | - |
| `crat lb in melb` | true | yes | `unknown` | 1 | 0.85 | `unverified` | - |
| `create lb in melbourne` | true | yes | `createIntent` | 1 | 1 | `grounded` | - |
| `create lb` | false | no | `createIntent` | - | - | - | `LOCATION_NOT_PROVIDED` |
| `create balancer in sydney` | false | no | `createIntent` | - | - | - | `SPEC_NOT_FOUND` |
| `create lbs in sydney` | true | yes | `createIntent` | 0.7 | 1 | `grounded` | - |
| `create load balancers in sydney` | true | yes | `createIntent` | 0.7 | 1 | `grounded` | - |
| `create quantum widget in london` | false | no | `createIntent` | - | - | - | `SPEC_NOT_FOUND` |

What it shows, against the rules in Decision 2:

- `operation` was present on every result, resolved or not, as the code says (`:3162` and every return).
  For `crat lb in melb` it is the string `unknown` (`operationClass` `unknown`, `inScope` false) while the
  result is `resolved: true`, which is why the rule above fails closed on `unknown`. `classifyOperation`
  returns the identical object.
- `create lb` returns no `entityConfidence`, only `resolved`, `refinementNeeded`, `operation` and
  `errors`, so `serviceType` is `UNMATCHED` and `location` is `ABSENT` there, as the table says.
- A service type that matched has confidence above 0: 1 for an exact alias and 0.7 for a partial one.
  `create balancer in sydney` is not a partial match: it stops at `SPEC_NOT_FOUND` with no
  `entityConfidence`, so it reads `UNMATCHED`, which is the "stopped before establishing" row.
- Not observed live: an unresolved result that does carry `entityConfidence` (`CONFIDENCE_TOO_LOW`,
  `:3525`). Neither `create quantum widget in london` nor any other query reached it, and the check at
  `:3531` for an `absent` location status looks unreachable because `:3366` returns first when no location
  is named. The "unresolved, has `entityConfidence`" row is therefore covered by a constructed D in the
  unit test (task 2.2), not by live data.
- The AI path was not run in this task, so no live row shows `semanticAi`; those rows are covered by the
  unit and integration tests.

Task 1.2 (baseline latency), measured 2026-11-29 on the integration test cluster `nlp-ms-test` (the one the
new tests run on), serving the code at `21d7b73a` plus the docs commit, before any feature code was
deployed to it; AI provider copilot / gpt-6-luna; three-domain integration KB; `POST
/api/v1/nlp/resolutions`, 5 sequential calls per input. The dev cluster is not used, so the "after"
numbers in task 4.4 share a cluster and a knowledge base with these.

| Call | `create lb in sydney` (s) | `crat lb in melb` (s) |
|---|---:|---:|
| 1 | 8.29 | 12.69 |
| 2 | 8.11 | 12.62 |
| 3 | 8.49 | 12.01 |
| 4 | 8.68 | 10.23 |
| 5 | 13.57 | 11.86 |
| **median** | **8.49** | **12.01** |

The `crat lb in melb` call is slower than `create lb in sydney` by about 3.5 s at the median before any
change, which is the AI path taking longer on the misspelled input, not the deterministic path. The
verification pass in Decision 4 adds one deterministic pass on top of the typo case only.

After the change (task 4.4), measured the same way on the same cluster with the new code and prompt
deployed (commit `612565e9`), 5 sequential calls per input:

| Call | `create lb in sydney` before (s) | after (s) | `crat lb in melb` before (s) | after (s) |
|---|---:|---:|---:|---:|
| 1 | 8.29 | 9.03 | 12.69 | 13.35 |
| 2 | 8.11 | 8.78 | 12.62 | 10.34 |
| 3 | 8.49 | 8.28 | 12.01 | 11.75 |
| 4 | 8.68 | 9.01 | 10.23 | 9.96 |
| 5 | 13.57 | 11.00 | 11.86 | 11.54 |
| **median** | **8.49** | **9.01** | **12.01** | **11.54** |

Medians: `create lb in sydney` +0.51 s (+6.0%), `crat lb in melb` -0.47 s (-3.9%). The spread inside one
column is larger than either difference (one sydney call took 13.6 s before and 11.0 s after), so five
calls show no added cost from the verification pass but cannot rule out a small one. Every
`crat lb in melb` call had a rewrite, so the verification pass ran on all five. On this evidence the
chunk-reuse follow-up named in Risks is not needed.

First live data on the new fields (same cluster, new code, 2026-11-29): `crat lb in melb` gave the same
result on 5 of 5 calls: `reasoning` {`semanticAi` SUCCESS, `deterministic` FAILED, `operation` DIVERGED,
`serviceType` MATCHED, `location` NOT_GROUNDED}, `interpretedQuery` "create load balancer in Melbourne",
`interpretedQueryVerified` true, the exact verified `guidance` sentence, `dispatch.ready` false with no
token, and the same four warnings as before the change. `create lb in sydney` gave all SUCCESS, MATCHED
and GROUNDED, dispatch ready, no rewrite and no guidance.
