## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #294, the #277 and #270 designs and the #286 contract tests; map both ambiguity merges' candidate steps
  and the M4 chain's guidance writers with file:line at `ea4953af`. Status: done (`design.md` Context).
- [x] 1.2 Reproduce both items with a handler-level probe on the shared harness and record today's responses, plus the
  controls and the cases that bear on the decisions (P1-P7, F1-F3). Status: done (`design.md` "Observed"); the probe file was
  not kept.

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/intent-resolution-domain-candidates-contract.test.ts` (item 1): a new block reusing the file's
  constants and the shared harness. Negative: an incomplete list, one with a `null`, a string (hard block); an incomplete list
  on the divergence; the log line (`other-path`, `none`). Positive controls: one complete entry kept alone; neither path
  complete; both lists incomplete at merge level (hard block and divergence); the deterministic number completing a
  candidate. Status: done, 11 new tests.
- [x] 2.2 `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts` (item 2): a new block reusing the file's sentences and
  helpers. Negative: the deterministic ambiguity on a read and on a draft submission (AI fails); the AI's kept ambiguity with
  a read and with a spec draft activation; the divergence with a read; the AI's guidance on such a result. Positive controls:
  blocked with no service sentence (read, draft, AI ambiguity with and without an AI guidance); not blocked. Status: done, 11
  new tests.
- [x] 2.3 Run each file alone on the unmodified code. Status: done. Item 1: 6 failed, 10 passed (5 existing + 5 controls): no
  candidates where the deterministic ones are expected, `UNEXPECTED_ERROR` for the string and `null` cases, no log line. Item
  2: 6 failed, 81 passed: each failure is `guidance` being the id or draft-id sentence where the domain-ambiguity sentence is
  expected.

## 3. Fix

- [x] 3.1 `src/tools/intent-resolution.ts`: `isCompleteDomainCandidate`, `completeDomainCandidates`,
  `domainCandidatesForAmbiguity` and `setDomainCandidates` beside `formatContestedServices`, used by both ambiguity merges in
  place of their fallback, patch and filter blocks (D1-D5). Status: done.
- [x] 3.2 `src/tools/intent-resolution.ts`: `keepsServiceGuidance`, and the two `guidance` assignments of the id-required
  branches guarded by it (D6). Nothing else in the M4 block changes. Status: done.
- [x] 3.3 Both files pass: 16 of 16 and 87 of 87. Mutation checks, each restored after (file compared byte for byte):
  the fallback decided on the list's presence again, item 1 reverted (6 fail); the filter moved before the patch, D3 (1 fails:
  the deterministic number no longer completes a candidate); the divergence left on the old order, D2 (1 fails); no guard for
  non-object entries, D4 (1 fails: the `null` case); item 2 reverted (6 fail); the id sentence skipped whenever blocked, D6
  option (c) (4 fail: the blocked results with no service sentence); `ambiguous` only, D6 option (d) (0 fail: no harness case
  tells it apart, as D6 says; the difference needs a knowledge-base domain with no default service type). Status: done.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (design D7). Status: decided; the file is
  unchanged.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: the M4 gate list (#3, #4) and the "Still open" sentence #277 left,
  replaced by what this change does and its open question. Status: done.
- [x] 5.2 Changelog fragment `changelog.d/keep-ambiguity-candidates-and-explanation.bugfix.md`. Status: done.

## 6. Verify

- [x] 6.1 Run only the feature's files and the existing unit files for the code touched, each alone. Status: done: every unit
  file that imports `src/tools/intent-resolution.ts` (44 files), each alone. All pass, except that
  `intent-resolution-shorthand-phrasing` skips (it needs the private knowledge-base submodule), and one existing test pinned the
  defect: `intent-resolution-merge.test.ts` "drops the entire candidates field when every item is incomplete" gave the
  deterministic side complete candidates and expected none. It now gives both sides the incomplete list, as its name says (151
  of 151; it passes on the old and the new code); the fallback itself is pinned by the new tests.
- [x] 6.2 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate
  keep-ambiguity-candidates-and-explanation --strict`. Status: done: build and lint clean, `typecheck:tests` 78 (the
  baseline), the change valid.
- [x] 6.3 Cross-Agent Review (codex, else the `reviewer` subagent), PR, CI. Status (archive, #306): done; PR #300 (Closes #294) records the Codex review with no actionable findings and CI run 47221128044 passing 18/18 jobs. Merged as `f79cf061`.
