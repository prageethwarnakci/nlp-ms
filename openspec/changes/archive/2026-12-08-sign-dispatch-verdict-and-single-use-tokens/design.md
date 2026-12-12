## Context

See `proposal.md` for why. Line numbers are `main` at `c6ca6fd0`, before this change, unless a file is named.

Current state:

- **Input.** `dispatchIntent`'s MCP input is `z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA).partial().passthrough()`
  (`src/tools/dispatch-intent.ts:81-87`). The top level passes unknown keys through. The nested objects (`dispatch` at
  `src/tools/intent-resolution.ts:313-317`, `operation`, `operation.target`) strip them. A new `dispatch` field therefore has to
  be in the schema, or an MCP caller cannot post it back. The REST route posts the body without that schema.
- **Override.** The override checks (`dispatch-intent.ts:353-400`) reject only confidence `0` or missing (`:357`) and a
  non-empty `operation.candidates` (`:369`). Then `trail.overrideAccepted = true` and one warn line are written (`:388-399`).
- **Readiness.** The readiness check is `!resolveResult.dispatch?.ready && !dryRun && !override` (`:403`). It reads the posted
  flag.
- **Bootstrap.** A missing token on a confirmable write returns `needs_confirmation`. A bootstrap token is signed only when the
  posted `ready` is falsy (`:539-550`). So a posted `ready: true` without a confirmation body dead-ends (issue comment 2).
- **Tokens.** A token is `hex(HMAC-SHA256(secret, JSON(body)))` with nulls dropped (`confirmation-tokens.ts:22-28`), verified at
  `dispatch-intent.ts:569-587`. The body is `buildConfirmationBody` (`operation-dispatcher.ts:40-58`), the one place it is
  built.
- **Resolve side.** The gate (`intent-resolution.ts:4831-4986`) sets `dispatch` in every branch: ambiguous operation,
  undetermined operation, `TARGET_DRAFT_REQUIRED`, `TARGET_ID_REQUIRED`, and the final `evaluateDispatchGate` (`:4667-4697`).
  Only a dispatchable write gets a token (`:4959-4972`).
- **Gating warnings.** They are `DISPATCH_GATING_WARNING_REASONS` (`:1411-1429`). Since #249 their closing sentence is one of:
  - `dispatchWithheldSentence(thing)` (`:1248-1250`), which offers `override:true`;
  - `dispatchWithheldResendSentence()` (`:1266-1268`), which asks for a re-send.

  The re-send sentence is used for `AI_ONLY_UNCORROBORATED` (`:2878`) and for `OPERATION_DIVERGENCE` when the deterministic
  operation is concrete (`:2729`). The choice for `OPERATION_DIVERGENCE` depends on the deterministic operation, which is known
  only at the warning's construction, in `mergeAIandRegexResults`. The gate sees the warning only.
- **Interpreted-query guidance.** `applyInterpretedGuidance` (`src/tools/intent-reasoning-summary.ts:462-466`) offers
  "dispatch with override:true" for any gating warning whose operation passes the two posted-field checks
  (`overrideCanLiftDispatch`, `:449-454`).
- **Deployment.** The chart runs one replica (`charts/templates/deployment.yaml:13`). `DISPATCH_TOKEN_SECRET` comes from the
  chart secret (`:200-205`). Operators add other variables through `extraEnv` (`charts/values.yaml:256`).

### Reproduction (before any source edit)

`tests/unit/tools/dispatch-intent-verdict-tokens.test.ts`, section 1, ran on the unmodified source. It uses the shared dispatch
harness, `fetch` stubbed, and the resolve harness. Five tests, five failures, each because the request was sent:

| Gap | What was posted | Before |
|---|---|---|
| forged ready | hand-built `deleteIntent victim-123`, `ready: true`, a token minted over its own body | `dispatched`, `GET` + `DELETE` sent |
| edited warnings | an `AI_ONLY_UNCORROBORATED` result with `warnings: []` and `ready: true` | plain call: `needs_confirmation`; with override: a bootstrap token, then `dispatched` |
| replay | an honest `delete intent int-777` token, three times, sessions A/B/C | `dispatched` three times |
| expiry | an honest token 15 minutes after issue | `dispatched` |
| old token, fresh verdict | the first token beside a second resolve's result, 15 minutes after the first | `dispatched` |

A probe of the resolve side (deleted afterwards) found one honest flow that needs override with no gating warning.
`submit surgical slice in Sydney` resolves (`resolved: true`), but `operation.reason` is `inferred`. The gate requires
`defined` (`:4669`), so the result is not ready. Override is how such a result is dispatched today. The `override` description
says so (`dispatch-intent.ts:100-105`).

## Goals / Non-Goals

**Goals:**
- Readiness and holds come only from data `resolveIntent` signed, bound to the posted operation, target and body.
- One rule decides both whether a warning offers override and whether override is accepted.
- Tokens expire, are single-use, and say why they are refused.
- Every honest `resolve → (confirm) → dispatch` flow keeps working.

**Non-Goals:**
- Override limited to an elevated identity (issue decision 6; needs per-caller auth).
- A cross-replica or restart-proof nonce store (see D5).
- New audit columns (D7).
- Changing the target-id checks, the confirmation body's parts, or what an honest confirmed write sends.

## Decisions

### D1. The verdict: fields, encoding, lifetime

`dispatch.verdict` is a string, `v1.<payload>.<mac>`:

- `<payload>` is base64url of the JSON object below.
- `<mac>` is `hex(HMAC-SHA256(DISPATCH_TOKEN_SECRET, "nlp-ms.dispatch-verdict.v1\n" + <payload>))`.
- The prefix separates the domain. A verdict MAC can never equal a confirmation-token MAC, because the signed texts differ.

| Field | Value |
|---|---|
| `ready` | `dispatch.ready` as the gate set it |
| `withheld` | every hold of a not-ready result (D3), sorted, unique; `[]` when ready |
| `noOverride` | the subset of `withheld` the override rule refuses (D3) |
| `operation` | the operation name, or `null` |
| `service`, `operationClass` | the catalogue's service and safety class for that name, or `null` |
| `target` | the target's `id`, `draftId`, `intentId` and `specId` members that are present (any value) |
| `body` | hex SHA-256 of the canonical JSON of `requestBody` (object keys sorted, `null` members dropped), or `null` |
| `iat` | issue time, milliseconds since the epoch |

**Why a self-carried payload.** `dispatchIntent` must take `ready` and the reasons from the verdict, not from the posted result,
so the verdict has to carry them. A server-side record keyed by `requestId` was the other option. It needs state that survives
until dispatch, which is the same replica and restart problem as D5, for every resolve. A signed payload needs no state.

**Why digests.** The canonical body digest ignores key order and `null` members, as the confirmation-body comparison does
(`differingConfirmationParts`). So a result that went through JSON, MCP or a key reorder still matches. The service and class
are the catalogue's at both ends, so a catalogue change across a deploy invalidates verdicts issued before it.

**Lifetime.** A verdict expires `DISPATCH_TOKEN_TTL_SECONDS` after `iat`, the same lifetime as a token (D4). One setting bounds
the whole resolve-to-dispatch window. A second knob would only let a verdict outlive the tokens it guards.

**How it travels.** The verdict travels as `resolveIntent`'s `dispatch.verdict`. It is added to `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`
as `z.string().optional()`, so the MCP input of `dispatchIntent`, which reuses that schema, keeps it. It is optional so that the
SDK does not reject a result without one: `dispatchIntent` answers that case with a controlled refusal. Every result that
reaches the gate carries one. A result that returns earlier (an internal error) has no `dispatch` at all, as before. When
`DISPATCH_TOKEN_SECRET` is unset, no verdict can be signed. The result then carries none, one warn line says so, and no class
can be dispatched, reads included. Before this change a read needed no secret. The chart always wires the secret, so a deployment
without it already could not confirm a write.

*Alternatives.* Sign the whole result: it would break on every display field `resolveIntent` adds later, and on MCP's stripping
of unknown nested keys. Make the verdict an object in the schema: that is more schema surface for no gain, since callers do not
read it.

### D2. dispatchIntent reads the verdict

`readDispatchVerdict(result, secret, now)` (`src/tools/dispatch-verdict.ts`) returns one of five states:

- `valid`, with `ready`, `withheld` and `noOverride`;
- `missing`: no `dispatch.verdict` string;
- `invalid`: wrong shape or a MAC that does not verify;
- `expired`;
- `mismatch`, with the differing parts out of `operation`, `target` and `requestBody`. A part differs when the posted value does
  not match the one the verdict signed.

The order inside `handleDispatchIntentToolInner`:

1. `INVALID_INPUT` and `NO_OPERATION`, unchanged.
2. The two existing override refusals (confidence 0, candidates), unchanged, with their messages. Two integration tests check
   those messages.
3. The verdict's override check, when `override` is set (D3). Any state but `valid` gives `OVERRIDE_NOT_ALLOWED`, `reason` set
   to `VERDICT_MISSING`, `VERDICT_INVALID`, `VERDICT_EXPIRED` or `VERDICT_MISMATCH`. A `valid` verdict that is not ready and has
   a non-empty `noOverride` gives `OVERRIDE_NOT_ALLOWED` naming those holds, with `reason: HOLD_NOT_OVERRIDABLE`. Only after this
   check is `trail.overrideAccepted` set and the Phase 1 warn line written.
4. Readiness: `ready` is the valid verdict's `ready`, `false` otherwise. Not ready, not a dry run and no override:
   - a `mismatch` is `CONFIRMATION_MISMATCH`, through the existing `refuseUnconfirmedRequest`, naming the parts. This is the
     same answer an edited body with a valid token gets today, and the integration test at
     `tests/integration/tools/intent-resolution-6.test.ts:338` relies on it;
   - every other state is `DISPATCH_NOT_READY` with a `reason` (`VERDICT_*`, or `HOLDS` for a valid verdict that is not ready).
     The message names the verdict problem or the holds.
5. The target-id checks, the confirmation body, the token (D4) and the send, as before.

A dry run still skips the readiness check and the token, and still previews the posted request. It sends nothing, so it needs no
proof. The posted `dispatch.ready` is no longer read for any decision. Phase 1's `posted_dispatch_ready` column and log field
keep recording it, as "what was posted".

### D3. One rule for the warning text and the override check

`dispatchHoldsOf(result)` (`intent-resolution.ts`, beside the gate) lists every reason a result is withheld. It checks each
condition independently, not only the first that fails. This matters because a result can be both inferred, which is
overridable, and unresolved, which is not. Each hold carries `override: true | false` from one table:

| Hold | Condition | Override |
|---|---|---|
| `OPERATION_MISSING` | no operation | refused |
| `OPERATION_AMBIGUOUS` | non-empty `operation.candidates` | refused (already refused today) |
| `OPERATION_UNDETERMINED` | operation `unknown` | refused (confidence 0, already refused) |
| `OPERATION_NOT_CATALOGUED` | no catalogue entry | refused |
| `OPERATION_OUT_OF_SCOPE` | the result's `inScope` label or the catalogue's scope is false | refused |
| `OPERATION_NOT_DISPATCHABLE` | catalogue class not dispatchable | refused |
| `OPERATION_INFERRED` | `operation.reason` is not `defined` | **allowed** |
| `OPERATION_CLASS_MISMATCH` | label differs from the catalogue class | refused |
| `TARGET_ID_REQUIRED` | the path takes an id and the target names none | refused |
| `INVALID_TARGET_ID` | the id cannot fill the path | refused |
| `RESULT_UNRESOLVED` | `resolved` falsy | refused |
| `REFINEMENT_NEEDED` | `refinementNeeded` | refused |
| `RESULT_AMBIGUOUS` | `ambiguous` and no `DOMAIN_AMBIGUITY_DIVERGENCE` warning | refused |
| each gating warning | its `reason` | `gatingWarningOffersOverride(warning)` |

A not-ready result for which nothing in the table fires gets `DISPATCH_WITHHELD`, which is refused (fail closed). For a ready
result, `withheld` is `[]`. A unit test checks that every result the gate makes ready has no hold.

**The warning rule.** `gatingWarningOffersOverride(warning)`:
- `AI_ONLY_UNCORROBORATED` never offers;
- `OPERATION_DIVERGENCE` offers only when its construction marked it so, with a symbol-keyed `OFFERS_OVERRIDE: true`. A symbol
  key is copied by a spread and ignored by `JSON.stringify`, like `HELD_AI_GUIDANCE` (`:143`). There is one producer (`:2727`).
  It sets the marker when the deterministic operation is `''` or `unknown`. A missing marker reads as "does not offer", which
  fails closed;
- every other gating reason offers.

The two re-send sites now pick their sentence with `withheldClosingSentence(warning, thing)`, which calls the rule. So the text
and the check read one function. The other ten `dispatchWithheldSentence` sites are reasons the rule always offers. They are left
as they are, because several sit in other units' regions this round. One table-driven unit test produces every gating reason
through `resolveIntent` and checks both sides for each row: whether the warning text offers `override:true`, and whether
`dispatchIntent` accepts the override.

**Why `OPERATION_INFERRED` stays allowed.** The decision says override stays allowed "only for the reasons whose warning still
offers it". An inferred operation has no warning. But the same decision requires every honest flow to keep working, and
`submit surgical slice in Sydney` is dispatchable only by override. The `override` description names this use. Refusing it would
break that flow. This is the one place the implementation reads the decision more narrowly than its words; the report says so.

**Why `RESULT_AMBIGUOUS` is not a hold with `DOMAIN_AMBIGUITY_DIVERGENCE`.** That merge sets `ambiguous: true` and keeps
`resolved: true` (`:2387-2441`), and its warning offers override (PRD #68). Counting the flag as a second, refusing hold would
contradict the warning text. Every other `ambiguous` result is refused.

**Interpreted-query guidance.** The call at `:4990-4993` now passes "withheld by a gating warning, and either `noOverride` is
empty or the interpreted query is not verified". So the verified sentence, "dispatch with override:true", is written only where
the override would be accepted. The unverified sentence asks the caller to confirm the rewrite and never mentions override, so
it is still written when a hold refuses one.
`src/tools/intent-reasoning-summary.ts` (#236's file this round) is not edited.

### D4. Token format, lifetime and verification

A token is `v2.<iat>.<nonce>.<mac>`:
- `<iat>` is milliseconds since the epoch, in decimal;
- `<nonce>` is 16 random bytes in hex;
- `<mac>` is `hex(HMAC-SHA256(secret, "nlp-ms.confirmation-token.v2\n" + iat + "\n" + nonce + "\n" + JSON(body)))`, where
  `JSON(body)` is the same null-dropping serialisation as before.

`signConfirmation(body, secret, now?)` issues one. `checkConfirmation(token, body, secret, now?)` returns one of:
- `valid`, with the nonce and expiry;
- `invalid`: wrong format (every token issued before this change) or a MAC mismatch. The comparison is constant-time;
- `expired`: `now >= iat + lifetime`, or `iat` more than one minute in the future (`MAX_CLOCK_SKEW_MS`, for another
  replica's clock). A clock stepped back therefore lengthens a lifetime by one minute at most (cross-agent review CR-002;
  allowing a whole lifetime ahead would have doubled it).

`verifyConfirmation` stays as a boolean wrapper.

**Lifetime.** `DISPATCH_TOKEN_TTL_SECONDS`, an integer from 1 to 86400, default 900. Any other value (unset, empty, not an
integer, out of range) uses 900. It is read on each call, so tests and operators need no restart hook. It is set through the
chart's `extraEnv`; no chart value is added, so the chart's default behaviour is the decision's 15 minutes.

**Refusals.** All are `status: rejected`:
- `INVALID_TOKEN` (old format or does not verify). The message says a token from before the upgrade must be replaced by
  resolving again;
- `TOKEN_EXPIRED`;
- `TOKEN_ALREADY_USED`.

A missing secret is still `TOKEN_ERROR`.

**Format change.** A token issued before the deploy is 64 hex characters, with no `v2.` prefix. It is refused with
`INVALID_TOKEN`. Its result has no verdict either, so it is not ready. Callers resolve again. That is acceptable for a
confirmation that was meant to be used within minutes.

### D5. Single use: the nonce store and its limits

A token is spent in `dispatchIntent`, right after it verifies and the posted request is confirmed equal to the signed body
(`CONFIRMATION_MISMATCH` does not spend it). Verification, the comparison and the spend are synchronous, with no `await` between
them. So two concurrent calls with one token cannot both pass in one process.

A dry run never verifies or spends a token (D2). The preview and then the real call keep working with one token, which
`tests/integration/tools/spec-authoring-end-to-end.test.ts:113,128` relies on. A token is spent before the request is sent. A
downstream failure (5xx, timeout, 412) therefore leaves it spent, and the caller resolves again.

The store is a `Map<nonce, expiresAt>` in process memory (`confirmation-tokens.ts`). Each spend prunes the entries that have
expired. Only a real dispatch adds an entry, so the map holds at most the dispatches of one lifetime.

**The verdict is spent with the token** (cross-agent review CR-001). A token alone is not enough: the D6 bootstrap, and the
bootstrap of an accepted override, sign a new token with a new nonce on each call, so a caller could strip the spent token
and the confirmation body, get a new token for the same verdict, and send the write again until the verdict expired. The
verdict therefore carries a random `nonce` of its own. A real write spends the token's and the verdict's nonces together
(`spendConfirmationAndVerdict`), under separate keys. Another token for a spent verdict is refused with `VERDICT_ALREADY_USED`,
and `isVerdictSpent` stops a bootstrap token being issued for one. One resolve result sends at most one write. A read, which
signs and spends nothing, is unchanged.
- Alternative: derive each token's nonce from the verdict's, so that every token of one verdict shares one spend. Rejected:
  the token would then depend on the verdict's format, and it adds nothing the spend of both nonces does not.

**Limits, documented:**
- **Replicas.** Each replica has its own store, so one token can be spent once per replica within its lifetime. The chart runs
  one replica, and since issue #350 it refuses to render with more (`replicaCount` above 1 fails `helm template`).
- **Restart.** A restart empties the store, so a token spent before it can be spent once more within its remaining lifetime.

In both cases the expiry bounds the replay window to the token (and verdict) lifetime.

*Superseded:* the change `share-dispatch-spent-nonce-store` (GitHub issue #350) moves the store to a `spent_nonces` table in
the audit Postgres whenever `POSTGRES_HOST` is set, which removes both limits there, and keeps this in-memory store, with the
limits above, only for a server with no Postgres configured. It chose Postgres over the chart's Redis; see its design D1.

### D6. Bootstrap for a verified ready result with no confirmation body (issue comment 2)

On `needs_confirmation`, a bootstrap token is signed when either:
- the override was accepted on a not-ready verdict (as before);
- the verdict is valid and ready, and the posted result carries no `confirmationBody`.

In both cases the body is `buildConfirmationBody` over the posted operation and request body, which the verdict has just bound.
A ready result that posts its confirmation body but no token still gets the preview without a new token, as before: its token is
in `dispatch.confirmationToken`. A forged `ready: true` gets no token, because its verdict does not verify.

### D7. Audit: the refusal rows, no migration

Each refusal goes through the existing single exit, so it writes the existing row:
- `outcome` is `rejected` or `error`;
- `error_detail` holds the code and the message. The message names a `VERDICT_*` state or the hold codes, never a token, body or
  verdict text;
- `override_accepted` is `false` for every override refusal, since the flag is set only after the verdict check;
- `posted_dispatch_ready`, `target_id` and `request_path` stay as Phase 1 defined them. `request_path` is `null`, because no
  request was built.

No column is added. The refusal is fully described by `outcome` and `error_detail`. A new column would need a migration and the
Helm hook ordering that the Phase 1 notes warn about.

### D8. Tests, in the repository's two layers

**Unit.** `tests/unit/tools/dispatch-intent-verdict-tokens.test.ts`, new. It reuses `dispatch-intent-harness.ts`, which gains
`withVerdict(result, holds?)`: a verdict signed by the real `signDispatchVerdict`, so a test can stand in for `resolveIntent`.
It also reuses `reasoning-summary-harness.ts`. Its sections:
- the four gaps;
- the honest flows end to end (ready write; inferred override with its bootstrap; read; ready without body), each followed by
  a refused second use of its token;
- every refusal path with its code, the absence of any request, and its audit row;
- the table-driven rule test (D3);
- the token module (format, expiry boundaries, lifetime configuration, store pruning);
- the verdict module (tampering of each field).

The existing tests that post hand-built ready results as honest ones wrap them in `withVerdict`. The two KNOWN GAP blocks become
refusal tests.

**Integration.** The integration tests run in CI only.
- A new case in `tests/integration/tools/dispatch-verdict-tokens.test.ts` covers, over REST against the stub IC-MS: resolve,
  dispatch, the same token refused with `TOKEN_ALREADY_USED`, and a hand-built ready result refused.
- The tests that hand-build results to exercise the dispatcher (`dispatch-target-id-path`, `dispatch-class-trust`,
  `dispatch-intent-no-bearer-in-response`, `audit-trail-e2e`) sign a verdict through one shared helper with the integration
  cluster's secret. The secret's value is created by `run-integration-tests.sh`.
- `createAndDispatchViaOverride` resolves again (up to three attempts) when an override is refused, as `resolveUntilDispatchReady`
  does for readiness. A live AI can keep its operation against the deterministic `createIntent`, and that hold is now refused.
- `ai-stub-resolve-intent.test.ts` is #236's this round and is not edited. It makes no dispatch call.

## Risks / Trade-offs

- [Every token and result issued before the deploy stops working] → The changelog fragment is `breaking`, and the user guide
  says to resolve again. Confirmations are short-lived by nature.
- [A replica or restart reopens one replay per replica or restart within the lifetime] → One replica in the chart; the lifetime
  bounds the window; the shared store is a recorded follow-up (D5).
- [An integration test now needs the cluster's dispatch secret to stand in for `resolveIntent`] → One helper holds it and names
  its source. A test that signs a verdict is plainly a test of the dispatcher, not of the resolve path.
- [A live-AI `OPERATION_DIVERGENCE` against a concrete deterministic operation is now refused] → That is the decision.
  Setup-only helpers re-resolve instead of failing.
- [A downstream failure spends the token] → Documented. A blind retry of a non-idempotent create is what single use exists to
  stop.
- [Without `DISPATCH_TOKEN_SECRET` no read can be dispatched either] → Documented. The chart wires the secret, and the gate
  already required it for writes.
- [The verdict's `OPERATION_DIVERGENCE` marker is an in-memory symbol] → One producer. A lost marker refuses the override, which
  fails closed. The table test pins both variants through the real merge.
- [`OPERATION_INFERRED` stays overridable without a warning text] → Recorded in D3 and in the report as the one narrowing of the
  decision's wording, taken to keep the documented honest flow.

## Migration Plan

No migration. Deploy replaces the code. Tokens and results issued before it are refused (`INVALID_TOKEN`, or not ready), and
callers resolve again. Rollback restores the bare-HMAC tokens. Tokens issued by this version are then refused by the old code
(`INVALID_TOKEN`), and the verdict field is ignored. Both directions fail closed.

## Open Questions

- Whether to move the nonce store to the chart's Redis before the chart runs more than one replica (D5). Settled by the
  change `share-dispatch-spent-nonce-store` (GitHub issue #350): the store moves to the audit Postgres, not Redis (its
  design D1).
- Override limited to an elevated identity (issue decision 6) is still open until per-caller auth exists.
