## 1. Reproduce (RED)

- [x] 1.1 (RED: exit 1) On `main` at `59ddb2a7`, repository root: `npx --no-install better-npm-audit audit --level moderate` exits 1 with `1 vulnerabilities found. Node security advisories: 1253088`, and `npm audit --package-lock-only --audit-level=moderate` exits 1 (1 low, 1 moderate). In `packages/agentic-tools` both commands exit 0 (its lock has no `semver` entry).

## 2. Update (GREEN)

- [x] 2.1 (GREEN: 3 lines) `npm update semver --package-lock-only --ignore-scripts --no-audit --no-fund`. `git diff --stat` shows `package-lock.json | 6 +++---`, and the whole diff is the `version`, `resolved` and `integrity` of `node_modules/semver` (7.7.3 to 7.8.6). The entry-by-entry comparison finds one changed entry of 606. `package.json` and `.nsprc` are untouched.
- [x] 2.2 `changelog.d/688-bump-semver-7-8-6.misc.md`.

## 3. Verify

- [x] 3.1 (exit 0, `All good!`) The CI command at the repository root after the update, and again after a real `npm ci --ignore-scripts`. `npm audit --package-lock-only --audit-level=moderate` exits 0 (the low `minimatch` finding, below the level of the step, is still listed). The same two commands in `packages/agentic-tools` exit 0.
- [x] 3.2 (exit 0; negative control exit 1) `npm ci --dry-run --ignore-scripts` in a scratch directory that holds copies of `package.json`, `.npmrc` and the new lock. On a copy of the lock with `semver` at 7.4.0 it exits 1 (`Invalid: lock file's semver@7.4.0 does not satisfy semver@7.8.6`).
- [x] 3.3 (4 files and 52 tests pass; 5 files and 86 tests pass; the script and the lint exit 0) On the installed 7.8.6: the four unit tests that import `src/core/git-utils.ts`, which imports `jsonwebtoken` (`tests/unit/core/git-utils-simple-git-real.test.ts`, `git-utils-clone-stderr-utf8-chunks.test.ts`, `git-utils-override-auth.test.ts` and `tests/unit/jobs/knowledge-git-sync-worker.test.ts`); the five `tests/unit/ci/` tests that mention `package-lock`; a throwaway script with the real `jsonwebtoken` (RS256 and PS256 sign and verify); `npx eslint src/core/git-utils.ts`.
- [x] 3.4 `openspec validate ci-audit-fix-semver-7-8-6 --strict` passes.

## 4. Review and release

- [x] 4.1 Cross-Agent Review of `type: code` on the local branch before the first push. Luna (`gpt-6-luna`, `xhigh`) reported CR-001, that this change was missing; the requester disputed it, and terra (`gpt-6.1-terra`, `medium`) ruled that the finding stands, so this change was added. Record the final state of the review here when it is settled. **Archive check 2026-12-16:** the final state of the review is settled: CR-001 (Medium) and CR-002 (Low) RESOLVED by terra, as the description of PR #690 records.
- [x] 4.2 Push once, open the pull request with `Closes #688`, and wait for `mirror-ci` and the review to settle. Merge when both are green and terminal, unless the human design gate applies (it does not: no contract, security-model, ownership or dependency change). **Archive check 2026-12-16:** PR #690 (`Closes #688`), one head with a `mirror-ci` status (b70313dc, success). Squash-merged as ea6f957f; #688 is closed.
- [x] 4.3 After the merge, archive this change in a separate documentation pull request (`/opsx:archive`) and tick 4.1 and 4.2 there. **Archive check 2026-12-16:** this change is archived by the pull request that carries this note.
