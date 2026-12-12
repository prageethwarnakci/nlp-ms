## 1. Observe (read-only, before any production edit)

- [x] 1.1 Map every source of a target id that reaches `fillPath` and how each constrains it. Status: done (`HEAD f6da3ba2`); table
  in `design.md` Context. Eight `fillPath` callers, not five (the destructive handler's three).
- [x] 1.2 Probe through the real `handleDispatchIntentTool` with `fetch` stubbed (throwaway file, deleted): each id through S1-S5 as
  a dry run, a real read, the override bootstrap and a resolve-issued token. Status: done; table in `design.md`. The live effect is
  on reads (any path on the host, with the service bearer, no token); writes are refused late by the client's id regex.

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/operation-dispatcher-path-encoding.test.ts` (builder level): each odd id through `buildConfirmationBody`
  and `dispatchOperation` (dry run, preview, ready) for every catalogue operation whose path takes an id; the refused set and the
  key precedence; honest ids byte-identical in path, body and token (written out the way the old builder wrote them); ids the
  extractor writes from a query; an empty id; a target the path does not use; the error message without the id. Status: done, 380
  tests.
- [x] 2.2 `tests/unit/tools/dispatch-intent-target-id-path.test.ts` (handler level, `fetch` stubbed): real reads and dry runs carry
  one encoded segment; `INVALID_TARGET_ID` on six routes (real read, dry-run read, dry-run delete, override bootstrap, override
  with a token, ready write with a signed body) with no request, no token, no id in the message or a log line, and the exact log
  payload; the audit row; the override and readiness refusals still first; tokens signed by the old builder (its own `replace`
  calls) refused for an odd id on the ready and the not-ready route and dispatched unchanged for an honest id; the bootstrap round
  trip signs and previews the encoded path. Status: done, 96 tests.
- [x] 2.3 `tests/integration/tools/dispatch-target-id-path.test.ts` (REST, stub IC-MS), registered in `BATCH_INFRA`, the CI job
  `base-group-2`, `tests/integration/README.md` and `docs/integration-test-coverage.md`: an intent created through the override
  round trip is read by its honest id, a `getIntent` for `../intent` gets 404 instead of the intent list, `..` and a number are
  refused. Status: written; runs in CI only (no local cluster this round). On the old code the `../intent` read is `dispatched`
  with the list, so its assertion fails there.
- [x] 2.4 Run each new unit file alone on the unmodified code; record red and green counts. Status: done. Builder file: 276 of 380
  failed, on an assertion of the expected path or on a missing export (`targetIdPathProblem`, `TargetIdPathError`); 104 passed,
  all controls (honest ids byte-identical, look-alike dots such as `...` unchanged, the empty segment, the extractor's ids). Handler
  file: 89 of 96 failed; 7 passed, all controls (honest reads, honest old tokens, the override and readiness order, a create's
  unused target, the empty id).

## 3. Fix

- [x] 3.1 `src/tools/operation-dispatcher.ts`: `fillPath` encodes and refuses; `pathSegmentOf`, `targetIdPathProblem`,
  `TargetIdPathError`, `INVALID_TARGET_ID_MESSAGE`; `dispatchOperation` refuses before routing. Status: done.
- [x] 3.2 `src/tools/dispatch-intent.ts`: the check before the confirmation body is built, after the override and readiness checks.
  Status: done.
- [x] 3.3 Both new files pass; mutation-check each rule. Status: done: 380 of 380 and 96 of 96. 15 mutants, each run against both
  files alone; 14 killed: no encoding (192 + 62 failures), `.`/`..` not refused (24 + 13), a non-string coerced (45 + 12), no
  surrogate catch (23 + 6), `encodeURI` (81 + 26), the `dispatchIntent` check removed (31, handler), the `dispatchOperation` check
  removed (89, builder), the placeholder test dropped from `targetIdPathProblem` (10 + 1) or from `fillPath` (10 + 1), an empty id
  refused (1 + 1), the id in the log line (30), status `rejected` (31), `intentId` read instead of `targetIdOf` (1), `{draftId}`
  filled unencoded (60 + 12). One survives and is equivalent: a string `replace` instead of a function, since
  `encodeURIComponent` never writes `$`.

## 4. Verify

- [x] 4.1 Run each existing `operation-dispatcher*`, `dispatch-intent*` and `confirmation-tokens` unit file alone, and the resolve
  and interface files that sign or dispatch. Status: done, all pass. One existing expectation changed:
  `dispatch-intent-override-audit.test.ts` pinned the audit row's `request_path` for a posted id with a NUL byte as the raw path; it is
  now `/intentManagement/v5/intent/victim%00-123` (116 of 116). The `tests/unit/ci/*` files pass after the CI registration.
- [x] 4.2 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` 78, the baseline.
- [x] 4.3 `openspec validate encode-target-ids-in-dispatch-path --strict`.

## 5. Docs and release

- [x] 5.1 `docs/nlp-natural-language-guide.md` (dispatch section) and `docs/analysis/intent-resolution-pipeline.md` (the rule, and its
  shifted line citations).
- [x] 5.2 `changelog.d/encode-target-ids-in-dispatch-path.bugfix.md`.
- [x] 5.3 PR (`Closes #276`) and the Cross-Agent code review request together. Status: PR #281. `codex exec` stopped on a usage limit
  before writing, so the `reviewer` subagent reviewed instead (claude-opus-5-5). CR-001 (High): the integration file's two refusal
  cases asserted `request: undefined` inside `toMatchObject`, which fails on a missing key in vitest 4; fixed with
  `not.toHaveProperty('request')` (`feb1d160`), RESOLVED. CR-002 (Low): `resolveIntent`'s catch logs a `TargetIdPathError` as a missing
  secret; added to Follow-ups (the file is #275's this round), RESOLVED. Terminal: every finding resolved.
- [x] 5.4 Clear the SonarCloud duplication gate (5.7% on new code, limit 3%) without a production change: the handler-test harness
  this change had copied (logger mock, `fetch` stub, `httpResponse`, env save and restore) moves to
  `tests/unit/tools/helpers/dispatch-intent-harness.ts`, and the new handler file plus the four existing files that carried the same
  copy (`dispatch-intent-signed-body`, `-class-trust`, `-override-audit`, `-no-credential-in-response`) use it. Each `vi.mock` stays
  in its file. `dispatch-intent-signed-body-resolve-roundtrip` has its own, different harness and is unchanged. Every touched file
  passes the same count alone before and after (96, 134, 129, 116, 49; the unchanged control 7), and no test, describe or expect
  line changed.
