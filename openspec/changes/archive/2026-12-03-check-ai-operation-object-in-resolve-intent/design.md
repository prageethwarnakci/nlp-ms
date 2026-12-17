## Context

See `proposal.md` for the motivation. Line numbers are at `HEAD de29b4cf` and were re-read for this change.

**Where the AI's `operation` enters.** `validateAIResolvedResult` (`intent-resolution.ts:600`) is the one place the AI's parsed
JSON becomes a result. It checks three types (`:638-645`) and treats an object that fails as absent; #269's block (`:647-664`)
then checks `operation.candidates`; #267's block (`:684-701`) bounds the top-level `guidance`. Nothing else in it reads the
operation object before the `resolved` return (`:703`).

**Who reads each field afterwards.**

| Field | Readers that decide | Sinks |
|---|---|---|
| `operation` | merge: name equality with the deterministic operation (`:2283`, `:2333`), `catalogueClassName` (`:2433`), `aiOnlyResultIsCorroborated` (`:2453-2471`); handler: `createSpecification` / `authorSpecDraft` branches (`:4357-4359`, `:4376`); M4 `unknown` branch (`:4452`); `evaluateDispatchGate` (`:4293`); `dispatchIntent` (`UNKNOWN_OPERATION`) | response, audit `operation_name` (`:4237`), `Operation classified` (`:4397`), `AI and regex disagree` (`:2360`) |
| `operationClass` | equality with the catalogue's class: `evaluateDispatchGate` (`:4300`), `aiOnlyResultIsCorroborated` (`:2461`); `'read'`/`'destructive'` literal: `applyLocationGroundingWarning` (`:2410`), the reasoning summary (`intent-reasoning-summary.ts:302`) | response, audit `operation_class` (`:4238`), `Operation classified` |
| `inScope` | `evaluateDispatchGate` (`:4291`) | response |
| `service` | none | response, audit `operation_service` (`:4236`) |
| `confidence` | `dispatchIntent` override refusal at 0 (`dispatch-intent.ts:343`), `overrideCanLiftDispatch` (`intent-reasoning-summary.ts:437`), both as `confidence ?? 0` | response, two merge log lines |
| `reason` | `=== 'defined'`: `evaluateDispatchGate` (`:4291`), the M4 target renegotiation (`:4493`) | response |
| `confidenceReason` | none (`dispatchIntent` puts a posted one into its refusal message, `dispatch-intent.ts:352`) | response |
| `target.*` | truthiness: the read exemption (`:750-752`), the M4 renegotiations (`:4464`, `:4497-4499`); equality with the deterministic id: `aiOnlyResultIsCorroborated` (`:2467-2470`, `id` included); the request path: `targetIdOf` + `fillPath` (`operation-dispatcher.ts:68-75`, `id` first) | response, the dispatch request path |

**How a target id is validated today.** On the deterministic path, `extractIdAfter` (`operation-classifier.ts:187-198`) takes
only a token of `[a-z0-9][\w.-]{2,}` that looks like an id. The classifier's own AI parser, `normalizeAIOperation`, keeps a
non-empty string `intentId`/`draftId`/`specId` (`cleanTarget`, `:362-370`), but `resolveIntent` does not call it. On the
`resolveIntent` path an AI id is not validated at all: it is only compared with the deterministic id for the AI-only exemption,
and `fillPath` substitutes it into the request path as written (no encoding).

The AI's `operation` is the one the result carries on three paths (#259 and #269 designs): the AI is the only path that resolved;
neither resolved and the AI's answer is returned; both resolved and the two name different operations. When both name the same
operation, the deterministic object replaces the AI's (`:2335-2346`).

## Finding: the issue's items on the unmodified code

The probe is a handler-level test through the real `handleResolveIntentTool` with the shared scripted AI, on the three paths
above plus the both-resolved same-operation path, reading the response, every logger call at all five levels and every audit
write, parsing the response with `z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA)` (the MCP SDK's check), and posting the response to
`dispatchIntent` with `override: true, dryRun: true`. The probe was a throwaway file; the committed tests hold the same cases.
"Held" means `dispatch.ready: false` with no token, as for the honest answer on the same path. Each row held on all three paths
unless it says otherwise. The canaries are `OPCANARY-` + 5,000 `y` and `Authorization: Bearer sk-live-CREDCANARY123
password=hunter2CREDCANARY`.

| AI's `operation` field | Output schema | Text reaches | Dispatch |
|---|---|---|---|
| `service` missing, `7`, `'evil-ms'` | **fails** `operation.service: Invalid option` | the 5,000-character value: response and audit `operation_service` | held, as honest |
| `confidence` missing or `null` | **fails** `operation.confidence: expected number, received undefined` | - | held; `dispatchIntent` refuses `override: true` (`confidence ?? 0`) |
| `confidence` `'0.9'` | **fails** (`received string`) | - | held; override accepted, as honest |
| `operation` 5,000 characters or the credential | passes | response, audit `operation_name`, `Operation classified`; on both-resolved also `AI and regex disagree` | held; `dispatchIntent` `UNKNOWN_OPERATION` |
| `operation` `'updateIntent'` (not catalogued) | passes | the name, as above | held; `UNKNOWN_OPERATION` |
| `operation` `'unknown'`, `reason` `'defined'` | passes | - | held; M4 `OPERATION_UNDETERMINED`; `UNKNOWN_OPERATION` |
| `operationClass` 5,000 characters or the credential (not in the issue) | passes | response, audit `operation_class`, `Operation classified` | held, as honest |
| `reason` `42` | **fails** (`expected string`) | - | held |
| `reason` 5,000 characters or the credential | passes | response | held |
| `reason` `null` (the prompt's own value) | passes (`wrapMcpResponse` drops it) | - | held, as honest |
| `confidenceReason` `42` | **fails** | - | held |
| `confidenceReason` 5,000 characters or the credential | passes | response | held |
| `target` `'int-1234'` | **fails** (`expected object`) | - | held |
| `target.intentId` `1234` | **fails** (`expected string`) | - | held; override dry run builds `/intent/1234` |
| `target.draftId`, `specId` or `id`: 5,000 characters or the credential; `intentId` `'../../admin/x?y=1'` | passes | response; under `override: true` the request path (`/intentManagement/v5/intent/../../admin/x?y=1`, `/intent/Authorization: Bearer sk-live-…`) | held; override accepted, dry run builds that path |
| `target` `{draftId: 'draft-77', note: <credential>}` (not in the issue) | passes | `note` in the response | held |
| extra key `note: <credential>` on the operation (not in the issue) | passes | response | held |
| `inScope` missing, `reason` the credential (the existing fallback) | passes | the credential, in the `AI produced an incomplete operation object` warning (`:644`) | **both resolved: the deterministic `createIntent` replaces the AI's `submitExistingDraft`, dispatch-ready with a signed token** (with `inScope` present the same answer is held by `OPERATION_DIVERGENCE`); AI only: held; neither: held |
| any of the above, both resolved with the same operation | passes | none: the deterministic object replaces the AI's | ready with a token, as honest (a changed name diverges instead, and is held) |

No audit write carried `reason`, `confidenceReason` or a target id. Read with the issue:

1. Every schema item is real on all three paths, including the two the issue only read from the code (an unknown `service`, a
   non-string optional field), plus a non-object `target`.
2. The text items are real: `operation.operation` reaches the response, the audit row and two log lines; `reason`,
   `confidenceReason` and `target.*` reach the response; `operationClass` (not in the issue) reaches the response, the audit row
   and a log line.
3. A target id is not only text: it becomes part of the request path when a caller overrides.
4. The precedent the issue proposes to extend (treat the object as absent) can turn a held divergence into a dispatch-ready result.

## Goals / Non-Goals

**Goals**
- No AI answer's top-level `operation` object can make the response fail the output schema.
- The response, the audit row and every log line carry, from the AI's operation object, only: a catalogued operation name or
  `unknown`; a class from the vocabulary; `ic-ms`/`id-ms`; a finite number; a `reason` the identifier bound leaves unchanged; a
  bounded `confidenceReason`; target ids of a fixed shape; and no other key.
- No AI-written target id that could change the shape of a request path reaches it.
- No dispatch decision, readiness, token or warning changes for an honest answer, and no hold is released for any answer.
- An honest answer (the prompt's shape) comes back as the same object, with no log line.

**Non-Goals**
- The existing three-field fallback (treat as absent). The probe shows it can release a hold; changing it changes the confirmed-live
  `operation.operation: null` recovery (the comment at `:625-637`). Reported as a follow-up.
- An AI `service` or `operationClass` that is a valid value but disagrees with the catalogue (`own-ai-claimed-fields-in-resolve-intent`
  already makes every decision on the catalogue's class; `service` has no decision reader).
- A range check on `confidence` (the schema asks for a number; #269 made the same choice for candidates).
- `operation.candidates` (#269), the top-level `guidance` (#267, #270), `normalizeAIOperation`.
- Any change to the output schemas, the REST shapes, the merge, the M4 block, the dispatch gate or `dispatchIntent`.

## Decisions

**D1. Where: one helper, called right after the existing three-field check.** `checkAiOperationObject(operation)` in
`operation-classifier.ts` (which owns `OperationClassification`, `isValidOperation`, `make` and the candidate helpers, and already
imports the catalogue and `boundAiText`) returns the object as the service may return it (the same object when nothing changed) and
what it changed. `validateAIResolvedResult` calls it once, between the three-field check and #269's block, so #269's block, the
merge, the gates and every sink see one checked object, on resolved and unresolved answers alike (the `resolved` return is later).
This is the ingress #259, #267 and #269 chose for the same reasons. Alternatives: checking each field where it is read (the merge,
the M4 block, the audit mapper) was rejected because the schema failure is in the response itself, on every path, and the M4 block
and the merge paths are where the neighbouring #270 works; folding the three-field check into the helper was rejected to keep the
edit to the existing block to its log line.

**D2. A broken required field gets the service's own value; the AI's operation is not treated as absent.** The issue proposes the
existing fallback for `service` and `confidence`. The probe shows the fallback releases a hold on the both-resolved path (last rows of
the table): the merge reads an absent AI operation as "no disagreement" and uses the deterministic one. Extending it would turn an AI
answer that names `submitExistingDraft` with a missing `confidence` (today: held, override refused, and an MCP protocol error) into a
dispatch-ready `createIntent` with a signed token.

| Option for `confidence` / `service` | Schema | Hold on both-resolved divergence | Override refusal (missing confidence) | Invented data |
|---|---|---|---|---|
| (a) Treat the operation as absent (the precedent, the issue's proposal) | closed | **released** (probe) | lost (the deterministic confidence) | none |
| (b) Write the service's own value: `confidence` → `0`; `service` → the catalogue's service of the named operation | closed | kept | kept | the value readers already assume (`?? 0`), and the catalogue's own mapping |
| (c) Remove the field | **not closed** (both are required by the schema) | kept | kept | none |
| (d) `confidence` → `0.5` (`normalizeAIOperation`'s default) | closed | kept | **lifted** (0.5 is not 0) | a confidence shown as the model's |

(b) is chosen. `0` is what `dispatchIntent` (`dispatch-intent.ts:343`) and `overrideCanLiftDispatch` (`intent-reasoning-summary.ts:437`)
already read a missing confidence as, and the classifier's own value for "no confidence" (`operation-classifier.ts:226`, `:357`), so
every reader decides as it did on the REST route; a string confidence (`'0.9'`) becomes stricter (override refused), never looser.
`Number.isFinite` decides "a finite number": JSON cannot carry `NaN` or `Infinity`, but an object built in code can, and the check
costs nothing. For `service`, `getOperationMeta(name)?.service ?? 'ic-ms'` is exactly what `make()` writes for the same name
(`operation-classifier.ts:151`); `service` has no decision reader, so it can change nothing but the response and the audit row.

**D3. A name outside the catalogue becomes `unknown`; a class outside the vocabulary becomes `unknown`.**
For `operation` the brief asked whether a non-catalogued verb is the legitimate out-of-scope signal. It is not: the prompt lists the
seven names the model may write (`prompts/intent-resolution.md:140`) and expresses "out of scope" with `inScope` on a catalogued name
(`:115`, `:145`); `normalizeAIOperation` already refuses a free-text operation ("we never trust a free-text operation",
`operation-classifier.ts:506-512`); and #269 keeps a candidate only if `isValidOperation` accepts it.

| Option for a non-catalogued `operation` | Text in sinks | Decisions | Visible change |
|---|---|---|---|
| (a) Treat the operation as absent | closed | **releases** the divergence hold (D2) | the deterministic operation |
| (b) Replace it with `unknown` | closed: only catalogue names or the sentinel | unchanged (below) | the M4 block asks for an explicit action (`OPERATION_UNDETERMINED`) where it ran |
| (c) Keep it, cut to `MAX_AI_IDENTIFIER_LENGTH` (`boundAiText(..., {normalize: false})`) | narrowed: a 64-character credential is kept, unmasked (the probe's credential survives the cut) | unchanged | none |
| (d) Keep an identifier-shaped name (`[A-Za-z][A-Za-z0-9]*`, at most 64), replace anything else with `unknown` | narrowed: a bare token of letters and digits is kept | unchanged | for garbage only |

(b) is chosen. Every reader decides the same for `unknown` as for any other name the catalogue does not hold: `catalogueClassName`
is `absent` for both; neither is corroborated; neither is exempt from the create-body check; the handler's `createSpecification`
and `authorSpecDraft` branches match neither; `evaluateDispatchGate` returns `OPERATION_NOT_CATALOGUED` for both; `dispatchIntent`
answers `UNKNOWN_OPERATION` for both (probe). The differences: the M4 `unknown` branch (`:4452`) sets `renegotiationNeeded` with
`OPERATION_UNDETERMINED` and its guidance, and dispatch is withheld there as it was by the gate; and if the deterministic operation is
itself `unknown` on a both-resolved result, the names now match, so `OPERATION_DIVERGENCE` is not added, while the M4 `unknown`
branch (or the gate, for an ambiguous or refinement result) still withholds dispatch, because no result whose operation is `unknown`
can be dispatch-ready (`getOperationMeta('unknown')` is undefined). (c) leaves short credential-shaped text in the audit row's indexed
`operation_name` column; (d) is a second rule for the same field for little gain.

For `operationClass`, the same argument with the class vocabulary (`OperationClass`: `create`, `conditional`, `read`, `destructive`,
`unknown`): every reader compares the label with the catalogue's class or with `'read'`/`'destructive'`, and the catalogue never
assigns `unknown`, so `unknown` decides exactly as any text outside the vocabulary. Replacing it with the catalogue's class instead
was rejected: it would pass the `OPERATION_CLASS_MISMATCH` check (`:4300`) that a wrong label fails today, which can release a hold.

**D4. `reason` is an identifier: kept only if the identifier bound leaves it unchanged.** `reason` is a machine reason (`defined`,
`inferred`, `AMBIGUOUS_OPERATION`, ...: `operation-classifier.ts:118-120`, the prompt `:107`, `:142`) and two gates compare it with
`'defined'` by exact equality (`:4291`, `:4493`). The issue proposes `boundAiText(..., MAX_AI_TEXT_LENGTH)`, but that trims and
collapses whitespace, so `' defined '` would become `'defined'` and make a held answer dispatchable: the forging risk #250 named for
warning reasons. Options: (a) the issue's bound, rejected for that reason; (b) a length-only cut to 64 (#250's rule for a warning's
`reason`, `normalize: false`), rejected because the probe's 70-character credential keeps 64 readable characters, and #250 could not
remove a warning's reason (the schema requires it) where this one is optional; (c) keep the value only if
`boundAiText(reason, MAX_AI_IDENTIFIER_LENGTH)` returns it unchanged, otherwise remove it. (c) is chosen: `'defined'` is unchanged
by the bound, so a value that was `'defined'` stays it, and a value that was not cannot become it, so neither gate changes; every
reason the service or the prompt writes is unchanged; long, multi-line and credential-shaped values are removed.

**D5. `confidenceReason` is prose: bounded like the top-level `guidance`.** `boundAiText(value, MAX_AI_TEXT_LENGTH)` (one line,
best-effort masking, at most 500 characters); a value that is not a string, or that is empty once bounded, is removed. Nothing
decides on it. This is #267's rule for `guidance`.

**D6. `target` ids are validated, not bounded.** Bounding an id (cutting or masking it) produces another id, which could name
another resource. An id is kept only if it is a string of 1 to 64 characters matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`; otherwise
it is removed. The character set is the deterministic extractor's (`[a-z0-9][\w.-]`, `operation-classifier.ts:188`) with case kept,
without its minimum length or its "looks like an id" test (the model may legitimately read `intent 42`); every character is
unreserved in a URL path segment (RFC 3986), and the first one cannot be `.`, so an id fills the path template as one segment and
can be neither `.` nor `..`. 64 is `MAX_AI_IDENTIFIER_LENGTH`; a UUID is 36. The keys checked are `OPERATION_TARGET_ID_FIELDS`
(`id`, `intentId`, `draftId`, `specId`, `:2430`): `id` is not in the schema, but `targetIdOf` reads it first, so it is validated,
not dropped, to keep the AI-only corroboration (`:2467-2470`) deciding as today for a well-shaped one. Any other key is removed; a
`null` id is left (it is absent to every reader); a `target` that is not an object is removed, and so is one the check empties.

| Option | Schema | Path shape | Honest id | Effect of a removed id |
|---|---|---|---|---|
| (a) Validate the shape, remove the id otherwise | closed | closed | unchanged | the M4 renegotiation asks for the id (`TARGET_DRAFT_REQUIRED`, `TARGET_ID_REQUIRED`): fails closed |
| (b) Type only (`cleanTarget`'s rule) | closed | **open** (`../../admin/x?y=1` kept) | unchanged | - |
| (c) `boundAiText` | closed | narrowed but a cut or masked id is another id | unchanged | a request to a different id |
| (d) `encodeURIComponent` in `fillPath` | not closed | closed | unchanged | changes `dispatchIntent` and the signed body; outside this issue |

An honest id (what the user typed, of the extractor's shape) is unchanged, so the request path an honest answer produces is
unchanged. Removing a malformed id can only lead to a renegotiation (the id is required) or, on the AI-only path, to an id the
deterministic path extracted itself; it never leads to a request to an id nobody wrote.

**D7. Any other key on the operation object is removed.** The object's keys are the nine of `OperationClassification`
(`service`, `operation`, `operationClass`, `inScope`, `confidence`, `confidenceReason`, `target`, `candidates`, `reason`). An extra
key has no reader and reached the response (probe). #269's D2 removes extra keys on a candidate for the same reason. `candidates` is
passed through untouched for #269's block.

**D8. Logging.** The three-field check's warning keeps its message and level and logs `receivedTypes` for the object and for
`operation`, `operationClass` and `inScope` (`null`, `array` or `typeof`), never a value. The new check writes one info line,
`AI operation object checked`, only when it changed something: `fields` maps each changed field to `{ outcome, receivedType }`
(`outcome` one of `replaced`, `bounded`, `removed`, `trimmed` for a target that kept some ids), and `keysRemoved` counts removed keys
(the object's and the target's). Level `info`, as #259, #267 and #269: the answer is still used and nothing is for an operator to fix.

**D9. Tests.**
- Handler-level, `tests/unit/tools/intent-resolution-operation-object-shape.test.ts`, through the real handler on the shared harness
  (`operation-candidates-harness.ts`: `M4_PATHS`, `aiOperation`, `runCapturing`, `expectAiPathRan`). Each schema item on the three
  paths; each text item against every sink (response, all five log levels, audit); the target path under `override: true, dryRun:
  true`; the hold on both-resolved divergence for a missing `confidence` and for a non-catalogued name; the `:644` warning; and the
  honest answer (prompt's shape, `reason: null`, the prompt's own `target`) unchanged with no log line. `expectSchemaValid` and a
  sink check move from the #269 test file into the harness so the two files do not duplicate them.
- Helper-level, `tests/unit/tools/operation-object-check.test.ts`: identity, each rule and its outcome, the id shape at its edges,
  `'defined'` neither forged nor lost, the deterministic classifier's own objects unchanged, and totality over hostile values.
- One added phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (CI job `ai-stub`). It cannot run here (no cluster),
  so its first real run is CI.

## Risks / Trade-offs

- [A client relied on a non-catalogued operation name, a non-vocabulary class, an extra key, or a malformed target id] → none of
  them could be dispatched (probe); a caller now sees `unknown`, the class `unknown`, or no id, and is asked to clarify.
- [A real IC-MS/ID-MS id outside the shape (longer than 64, or with another character) is removed] → the result asks for the id
  (fails closed); every id format in this repository's fixtures and tests (`int-…`, `ispec-…`, UUIDs) fits, and the deterministic
  extractor already rejects anything outside its character set.
- [`OPERATION_UNDETERMINED` guidance for an AI answer that named a real but uncatalogued verb reads oddly] → it says what the service
  can act on; such an answer was never dispatchable.
- [The M4 `unknown` branch writes `guidance`, which #270 is changing] → this change does not edit that branch; its tests assert
  `operation`, `renegotiationReason` and readiness, not the guidance text.
- [Confidence 0 shown for an answer whose confidence was malformed] → it is the service's "no confidence", which is true; the only
  reader that acts on it refuses an override, which only makes the result stricter.
- [Merge conflict with #270 in `intent-resolution.ts`] → this change edits only the import line, the `:644` log payload and one new
  block between `:645` and `:647`; the PR names the lines.
- [The integration phase cannot run here] → the unit files hold the behaviour; stated in the PR.

## Failure modes considered

- Backward compatibility: no schema change; an honest answer comes back as the same object on every path (tested), so its response,
  decision, token and warnings are unchanged.
- Hostile shape: an operation object with a `__proto__` key, a getter-free object of any depth, a 1 MiB string, an array `target`, an
  object id: none throws (the helper reads `typeof`, one `Map` lookup and one regular expression per field, and `boundAiText`'s
  1 MiB pre-cut).
- Race and data drift: none; the helper builds a value from one request's object, and the audit row stores only the checked name,
  service and class.

## Migration / Rollback

No migration: no schema, REST path, environment variable or database change. Rollback is reverting the helper and its call; the shapes
in the table then produce the same protocol errors, text and request paths again.

## Open Questions

1. The existing three-field fallback can turn a held divergence into a dispatch-ready result (table, last rows). A follow-up issue is
   recommended: the same "service's own value" rule could replace it for `operationClass` and `inScope`, but `operation.operation:
   null` is the confirmed-live case it was written for, and what it should become (`unknown`?) is an owner decision.
2. Whether the live model writes any of these shapes. Not determinable here; the new log line records each changed field's received
   type, which will show it.
