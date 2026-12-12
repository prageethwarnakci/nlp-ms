## 1. Reproduce (before any production edit)

- [x] 1.1 Reproduce the four gaps through the real handlers, extending the shared dispatch harness (not copied):
  `tests/unit/tools/dispatch-intent-verdict-tokens.test.ts`, section 1. Status: 5 tests, 5 red on `main` `c6ca6fd0`; each sent
  the request (`design.md`, "Reproduction").
- [x] 1.2 Probe which honest flows need `override:true` today (throwaway, deleted). Status: an inferred create
  (`submit surgical slice in Sydney`) is the one with no gating warning (`design.md`, D3).

## 2. Design

- [x] 2.1 Record the verdict's fields, encoding, lifetime and transport (D1), how `dispatchIntent` reads it (D2), the one
  override rule (D3), the token format and lifetime (D4), the single-use store and its replica and restart limits (D5), the
  bootstrap (D6) and the audit rows (D7).

## 3. Tests first (red)

- [x] 3.1 Token module: format, expiry boundaries, `DISPATCH_TOKEN_TTL_SECONDS` parsing, spend and pruning.
- [x] 3.2 Verdict module: sign/read round trip, each tampered field, expiry, mismatch parts, canonical digest.
- [x] 3.3 Holds and the one rule: the table-driven test through `resolveIntent` and `dispatchIntent` (text and check for every
  gating reason), plus the structural holds and the ready-means-no-hold consistency check.
- [x] 3.4 Handler flows: the honest end-to-end flows (ready write, inferred override, read, ready without a body), each refusal
  with its controlled error and its audit row, dry run does not spend, a downstream failure spends.
- [x] 3.5 Flip the two "KNOWN GAP issue 237 Phase 2" blocks to refusals.

## 4. Implement (green)

- [x] 4.1 `confirmation-tokens.ts`: v2 tokens, `checkConfirmation`, the lifetime, the nonce store.
- [x] 4.2 `dispatch-verdict.ts`: sign and read; `operation-dispatcher.ts` exports its canonical-JSON helper.
- [x] 4.3 `intent-resolution.ts`: `dispatch.verdict` in the type and schema, `dispatchHoldsOf`, `gatingWarningOffersOverride`
  and the marker, the two re-send sites through the rule, the verdict attached after the gate, the interpreted guidance gated
  on the rule.
- [x] 4.4 `dispatch-intent.ts`: the verdict's override and readiness checks, the bootstrap, the token checks and spend, the
  `override` description.

## 5. Mutation checks

- [x] 5.1 Revert each fix in turn, run the feature file alone, see it fail, restore it.

## 6. Existing tests (each file alone, never the full suite)

- [x] 6.1 Every unit test file that reaches the changed code: hand-built ready results that stand in for `resolveIntent` sign a
  verdict through the harness; tests that pinned deterministic tokens compare decisions instead.
- [x] 6.2 Integration tests (CI only): the shared verdict helper for hand-built results, `createAndDispatchViaOverride`
  re-resolves when an override is refused, one new file for the honest flow and the replay.

## 7. Docs and checks

- [x] 7.1 User guide and dispatch docs: the verdict, the refusals, the token lifetime, the replica and restart limits.
- [x] 7.2 Changelog fragment (`breaking`).
- [x] 7.3 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate --strict`, the docs and
  OpenSpec path guards.

## 8. Cross-agent review

- [x] 8.1 CR-001: the verdict carries a nonce; a real write spends it with the token's (`spendConfirmationAndVerdict`), and
  no bootstrap token is issued for a spent verdict (`isVerdictSpent`). Tests first: the strip-and-bootstrap replay, the
  second override, and two bootstrap tokens for one verdict, through the real handlers.
- [x] 8.2 CR-002: an issue time more than one minute ahead (`MAX_CLOCK_SKEW_MS`) reads as expired, for tokens and verdicts.
- [x] 8.3 CR-003: the changelog names the override's refusal of a mismatched verdict.
