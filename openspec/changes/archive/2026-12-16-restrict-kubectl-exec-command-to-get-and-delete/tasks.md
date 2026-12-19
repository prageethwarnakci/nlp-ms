## 1. Setup

- [x] 1.1 Work happens in the worktree `nlp-ms-dispatch-fix-670-kubectl-exec-commands` on branch `agent/dispatch-fix-670-kubectl-exec-commands`, cut from `main` at d49d99fe by the dispatch of GitHub issue #670, which claimed the issue with the `status: in progress` label. Verified 2026-12-16: `git log -1` printed d49d99fe and `gh issue view 670` listed the label.
- [x] 1.2 Engram searched (`mem_search`, project nlp-ms) for the guard and the tool: no decision about an allowlist for this tool; #864 records the cancel call this change keeps passing. Verified 2026-12-16.
- [x] 1.3 What the server sends through the tool, and who else can reach it, read (design.md E1). Verified 2026-12-16 with a search of `src/` and `tests/` for `kubectl_exec_command`, for `createToolExecutor` and for `getDiscoveredTools`.
- [x] 1.4 The routes of the issue and the others were run against the plugin image (design.md E2 to E8). Verified 2026-12-16; the scripts are scratch files and are not part of the change.

## 2. Tests first

- [x] 2.1 `packages/agentic-tools/tests/unit/kubectl-exec.test.ts`: a group "only get and delete are run" with a case for each call of the issue's list and for `edit` (with and without a `stdin`), 36 other commands, `GET` and the other letter cases, and `get` and `delete` run alone and behind `-n default`; the four old names refused under the new `message`; the tool's description and input schema. Verified 2026-12-16 against the guard of d49d99fe: 167 of 374 cases failed (RED), the other 207 are the unchanged cases of the file.
- [x] 2.2 `tests/integration/tools/plugin.test.ts`: one case through `/execute` in the plugin pod (ten refused calls, four calls that run), and the three stdin cases moved off `create -f -` (#355 through the runner itself, #678 through the tool with `delete -f -`). Type-check and lint pass (2026-12-16). Not yet run on a cluster: see 5.1.

## 3. The guard

- [x] 3.1 `kubectl-guard.ts`: `ALLOWED_COMMANDS`, the comparison as given, the new `message`, the module comment. `kubectl-exec.ts`: the descriptions and the comment. Verified 2026-12-16: the unit file passes, 374 of 374 (GREEN), and the whole plugin suite, 927 of 927 (`npm run test:unit` in `packages/agentic-tools`).

## 4. Texts outside the code

- [x] 4.1 `docs/ai-engine/setup/deployment.md`: the sentence about what the tool refuses, and the "not observed" line about the remediation verbs, which the tool no longer runs. Verified 2026-12-16 by reading both.
- [x] 4.2 The changelog fragment `changelog.d/670-kubectl-exec-command-runs-only-get-and-delete.breaking.md`. Verified 2026-12-16: the file exists with the type `breaking`.
- [x] 4.3 The follow-up issue #707 (flags after the command), after a search of open and closed issues for it. Verified 2026-12-16 with `gh issue list --search`.
- [x] 4.4 `openspec validate restrict-kubectl-exec-command-to-get-and-delete --strict` passes (run again after each change to the artifacts). Verified 2026-12-16.

## 5. Cluster and review

- [x] 5.1 The new integration case and the three stdin cases pass on a cluster (`NLP_MS_TEST_CLUSTER=nlp-ms-670`, the pattern `plugin`), or on the mirror CI. Verify with the run's output. **Archive check 2026-12-16:** the description of PR #708 records `plugin.test.ts` 12 of 12 on the cluster `nlp-ms-670`; `mirror-ci` passed on the final head c3612180.
- [x] 5.2 One terra review pass over the diff, with every finding reported in that pass. Verify with the review file's `## Review Response` and its findings. **Archive check 2026-12-16:** the review file has one `## Review Response` by terra, which reports CR-001 and CR-002, both RESOLVED.
- [x] 5.3 The PR with a `## Human decision needed` section at its top, and the report to the dispatcher. Not merged: the owner decides (design.md D4). **Archive check 2026-12-16:** the description of PR #708 had `## Human decision needed` at its top until the owner decided (its edit history), and the PR was not merged before that.
- [x] 5.4 After the owner's decision: sync the delta into `openspec/specs/kubectl-exec-command-guard/spec.md` and archive the change. Not done here: this change does not edit `openspec/specs/`. **Archive check 2026-12-16:** the owner chose option A on 2026-12-16; the delta is synced and the change archived by the pull request that carries this note.
