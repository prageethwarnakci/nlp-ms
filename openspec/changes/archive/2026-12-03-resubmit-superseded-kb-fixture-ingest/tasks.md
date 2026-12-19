Execution order (one session, one worktree; targeted test runs only, never the full unit or integration suites or a `test:integration:batch:*`; the unit tests are written and seen RED on the unmodified helper before the helper is edited):

## 1. Setup

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-258-intent-edge-cases-ingest-superseded` on branch `agent/dispatch-issue-258-intent-edge-cases-ingest-superseded`, based on `main` at `84dcbde7`, `.agent-reviews` linked
- [x] 1.2 Confirm the cause from the CI logs of runs 46786817132 and 46791299674 and from the code (see design.md, Context)
- [x] 1.3 `openspec validate resubmit-superseded-kb-fixture-ingest --strict` passes before the helper is edited

## 2. Tests first (RED)

- [x] 2.1 `tests/unit/ci/kb-fixture-ensure.test.ts`: a fake `put` answers `INGEST_SUPERSEDED` once then success: the helper returns the uri, sent the same body twice and logged the resubmission; same for `INGEST_VERSION_CONFLICT`; both through `ingestFixtures` and through `ensureFixtures`
- [x] 2.2 Same file, negative: five conflicts in a row throws naming uri, code and `5`, sends exactly 5 requests and writes no later document; any other code (`INGEST_FAILED`, `INGEST_ERROR`), a body without a code and a `DUPLICATE_CONTENT` 409 throw on the first attempt with exactly one request; a rejecting client propagates after one request; the literal wire values `INGEST_SUPERSEDED` and `INGEST_VERSION_CONFLICT` are pinned
- [x] 2.3 Same file, catalogue: every uri across `EDGE_FIXTURES`, `GATE_FIXTURES` and `fixtureDocsForDomains(['surgical-slice'])` maps to exactly one source
- [x] 2.4 Run the file alone (`npm run test:unit -- kb-fixture-ensure`) and record that 2.1 and 2.2 fail against the unmodified helper for the right reason (a refused write throws on the first conflict), while the existing cases pass

## 3. Implementation

- [x] 3.1 `tests/integration/tools/helpers/kb-fixture-ensure.ts`: `writeDocs` resubmits on the two conflict codes (design D1, D2, D3); constants for the codes come from `src/core/knowledge-ingest-conflict.ts`; the bound is a named constant; the header comment names the behaviour. No other file is edited.
- [x] 3.2 `npm run test:unit -- kb-fixture-ensure` is GREEN, including every pre-existing case unchanged

## 4. Changelog

- [x] 4.1 `changelog.d/resubmit-superseded-kb-fixture-ingest.misc.md`

## 5. Verification

- [x] 5.1 `npm run typecheck:tests` (78 errors, none above the baseline) and `eslint` on the two touched files pass
- [x] 5.2 Integration files could not be run locally: no `kubeconfig-test.yaml`, no `kind`/`kubectl` on PATH, no provider key in the environment, and the `im` fixture submodule is empty in the worktree. The race was reproduced instead with the real `ingestKnowledgeDocument` claim logic and an in-memory plugin (throwaway experiment, not committed): original helper 17/25 trials with a failing file at 4 concurrent files, fixed helper 0/25, max 3 attempts (4 at 16 files). The PR's `integration-test (intent-edge-cases)` run is the first real run
- [x] 5.3 `git diff --stat` shows no change under `src/`, `packages/`, `rest-api.ts` or `openspec/changes/guard-concurrent-kb-ingest-versions/`

## 6. Review and pull request

- [ ] 6.1 Open the pull request and the Cross-Agent Review request together; run `codex exec -m gpt-5.6-terra -c model_reasoning_effort=medium ...`, falling back to the `reviewer` subagent if codex fails; do not merge Status (archive, #306): left unticked. PR #261 merged as `09fa9844`, but its body does not record a Cross-Agent Review request or result.
- [ ] 6.2 Watch the PR's `integration-test (intent-edge-cases)` run; report any failure that is not `INGEST_SUPERSEDED` without chasing it Status (archive, #306): left unticked; PR #261's body names the `intent-edge-cases` job as the first real run of the two files but does not record its result. (GitHub lists 19 passing checks and one failing `Security Analysis` check on the PR, Kody skipped.)
