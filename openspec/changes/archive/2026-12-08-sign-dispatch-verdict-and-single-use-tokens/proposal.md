## Why

Line numbers are `main` at `c6ca6fd0`, before this change, unless a file is named in the line.

GitHub issue #237 Phase 2. Phase 1 (PR #249, archived as `2026-12-04-audit-accepted-dispatch-overrides`) records an accepted
`override:true` and stopped two warnings from inviting one. It did not change what `dispatchIntent` accepts. The issue's last
comment ("Phase 2 decisions", 2026-12-04) settles Phase 2; this change implements its items 1 to 5. Item 6 (an elevated
identity for override) is not in scope.

Four gaps were reproduced through the real `resolveIntent` and `dispatchIntent` handlers before any edit (`design.md`,
"Reproduction"). Each one sent the request:

1. **A forged `dispatch.ready: true`.** `dispatchIntent` reads readiness from the posted result
   (`src/tools/dispatch-intent.ts:403`). Its input is a `.partial().passthrough()` of the resolve output (`:81-87`), and nothing
   signs it. A hand-built `deleteIntent` result with `ready: true` and a token minted over its own body dispatched, with no
   override.
2. **Edited warnings.** The holds are the result's `warnings`, and `dispatchIntent` never reads them. The override check reads only
   the posted operation confidence and candidates (`:353-400`). An `AI_ONLY_UNCORROBORATED` result with its warnings removed was
   accepted with `override:true`, given a token and dispatched.
3. **A replayed token.** A token is a bare HMAC of the confirmation body (`src/tools/confirmation-tokens.ts:22-28`). It has no
   expiry, nonce or state. One token dispatched the same `DELETE` three times, each with a different `sessionId`.
4. **A token that never expires.** A token was accepted after 15 minutes.

## What Changes

- **resolveIntent signs a dispatch verdict.** Every result that reaches the dispatch gate carries `dispatch.verdict`, a string
  signed with the confirmation-token secret. It covers:
  - `dispatch.ready`;
  - the reasons dispatch is withheld, and which of them refuse an override;
  - the operation name with its catalogue service and class;
  - the target ids;
  - a SHA-256 digest of `requestBody`;
  - the time it was issued.

  `verdict` is added to `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`'s `dispatch` object. That object is also `dispatchIntent`'s MCP
  input. It is an additive, explicit MCP schema change.
- **dispatchIntent trusts only a valid verdict.** Readiness and the withheld reasons come only from a verdict that verifies, is
  not expired, and whose operation, target and body digest match the posted ones. A missing, invalid, expired or mismatching
  verdict means "not ready, reasons unknown":
  - without `override`, `DISPATCH_NOT_READY`;
  - a verdict that verifies but describes another request is `CONFIRMATION_MISMATCH`, naming the parts that differ;
  - with `override`, `OVERRIDE_NOT_ALLOWED`.

  A dry run is unchanged: it still previews the posted request and sends nothing.
- **Override is refused for holds whose text no longer offers it.** One rule decides both whether a gating warning's text offers
  `override:true` and whether `dispatchIntent` accepts one. The rule refuses override for:
  - `AI_ONLY_UNCORROBORATED`;
  - `OPERATION_DIVERGENCE` against a concrete deterministic operation;
  - an unresolved result, a result that needs refinement, or an ambiguous result with no domain-ambiguity divergence;
  - every structural hold: no operation, an ambiguous or undetermined operation, an operation not in the catalogue or not in
    scope, a class mismatch, and a missing or invalid target id.

  Override stays allowed for:
  - the gating warnings that still offer it (`LOCATION_NOT_GROUNDED`, `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`,
    `CONSTRAINTS_DIVERGENCE`, `PREFERENCE_DIVERGENCE`, `DOMAIN_AMBIGUITY_DIVERGENCE`, and `OPERATION_DIVERGENCE` against a missing
    or `unknown` deterministic operation);
  - an inferred operation (`operation.reason` not `defined`): the use the tool description names.
- **Confirmation tokens expire and are single-use.** A token carries its issue time and a random nonce. It is refused:
  - after its lifetime, with `TOKEN_EXPIRED`;
  - after it was used once, with `TOKEN_ALREADY_USED`;
  - when it does not verify or is in the old format, with `INVALID_TOKEN`.

  The lifetime is `DISPATCH_TOKEN_TTL_SECONDS`, default 900 (15 minutes). The verdict has the same lifetime. Used nonces are
  kept in process memory until they expire.
- **A verified `ready: true` result with no confirmation body gets a bootstrap token** on its `needs_confirmation` preview
  (issue comment 2). Today it dead-ends.
- The interpreted-query guidance ("Proceed with it (dispatch with override:true)") is written only when the verdict allows an
  override, so that sentence follows the same rule.

**BREAKING.** Every confirmation token issued before the deploy is refused with `INVALID_TOKEN`. A resolve result without a
verdict (any result from before the deploy, or a hand-built one) is not dispatch-ready. A caller resolves again. A token is
spent once its request is about to be sent, so a retry after a downstream failure needs a new resolve.

Not changed:
- REST paths and shapes;
- `dispatchIntent`'s output schema;
- the audit table (no migration);
- the confidence-0 and ambiguous-operation override refusals and their messages, which still run first;
- the request built and sent for an honest confirmed write;
- the target-id checks;
- the chart. The lifetime is set through the environment; no chart value is added.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `dispatch-confirmation-gate`: the readiness and override requirement is now decided by the signed verdict, and is renamed. Tokens expire and
  are single-use. The signed text changes, and tokens from before this change are refused. New requirements cover the verdict
  (including a target id posted back over MCP, which the schema keeps since issue #328), the override rule, single-use
  expiring tokens and the ready-without-body bootstrap. The id-required renegotiation requirement is left to change
  `dispatch-fail-closed-and-report-reads`, which replaces it.
- `dispatch-override-audit`: "accepted" now also requires the verdict's permission. The Phase 1 "known gap" scenario
  (`AI_ONLY_UNCORROBORATED` still dispatches with override) is replaced by its refusal, and each refusal's audit row is
  specified.
- `ai-fuzzy-match-confidence-gate`: the AI-only hold requirement is replaced by one that refuses an override for
  `AI_ONLY_UNCORROBORATED`. Its scenario "A caller can still dispatch with an explicit override" was no longer true.

## Impact

- Code:
  - `src/tools/dispatch-verdict.ts` (new): signs and reads the verdict.
  - `src/tools/confirmation-tokens.ts`: the token format, the lifetime and the nonce store.
  - `src/tools/operation-dispatcher.ts`: one canonical-JSON helper is exported.
  - `src/tools/dispatch-intent.ts`:
    - the override checks, the readiness check, the bootstrap and the token checks;
    - the `override` description.
  - `src/tools/intent-resolution.ts`:
    - the `dispatch` type and schema field;
    - the holds and the override rule;
    - the verdict attached after the dispatch gate;
    - the `OPERATION_DIVERGENCE` and `AI_ONLY_UNCORROBORATED` sentences, which now follow the rule.
- Tests:
  - new `tests/unit/tools/dispatch-intent-verdict-tokens.test.ts`;
  - the dispatch harness (`tests/unit/tools/helpers/dispatch-intent-harness.ts`) gains a verdict helper;
  - existing dispatch tests that post hand-built ready results now sign a verdict;
  - the "KNOWN GAP issue 237 Phase 2" tests flip to refusals;
  - integration tests: hand-built results sign a verdict through a shared helper, `createAndDispatchViaOverride` re-resolves
    when an override is refused, and one new integration test covers the honest flow and the replay.
- Docs: `docs/nlp-natural-language-guide.md` (the user guide) and `docs/dispatch-confirmation-tokens.md`, if present. The
  changelog fragment is `breaking`.
