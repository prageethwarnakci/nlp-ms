Shipped in PR #759 (squash-merge commit `4a8edbcc0d7092397a8fccabc521a41843862cc3`, 2026-12-17, `Closes #692`): the `version` tool reports Kyverno as unknown, not as "not ready", when the read of the Deployment `kyverno-admission-controller` or of the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg` fails in any way but NotFound, with the kind from `errorKind` first and from kubectl's text as the fallback, in `src/tools/version.ts`, with tests, docs, a changelog fragment and the requirement added to the live spec `openspec/specs/version-kyverno-status/spec.md`. This change was written afterwards (GitHub #763) and records it; sections 1 to 5 list what #759 did, section 6 what the recording did.

**Archive check 2026-12-17, for sections 1 to 5:** I read the merged diff of #759 (`git show 4a8edbcc`), the description of PR #759, the issue #692 and the review file of #759 (`agent-dispatch-fix-692-version-failed-reads-2026-12-17-kyverno-failed-reads.md`, archived). Where a tick below gives a count or a result, it is the description's or the review file's, and I did not re-run it: no test of #759 was run for this change.

## 1. Tests first (PR #759)

- [x] 1.1 `tests/unit/tools/version.test.ts`: for each of the two reads, with `errorKind` and without it, NotFound is "not ready", and Forbidden, Timeout, Other, an unlisted or non-string `errorKind`, the generic NotFound, a NotFound for another object, an empty text, the plugin failure codes and a credential, URL and identity canary are unknown; combined cases of the two reads; four existing tests that encoded "any failed read is not ready" now use a real NotFound answer. The description of #759 reports it red on the unchanged `src/tools/version.ts` (44 failed, 63 passed) and green after (107 passed).
- [x] 1.2 `tests/unit/tools/version-dependency-diagnostics.test.ts`: one whole-answer test of `handleVersionTool` (summary and capabilities for an unknown Deployment).
- [x] 1.3 `tests/unit/tools/version-kyverno-plugin-boundary.test.ts` (new, from review finding CR-001): the real `PluginManager`, `PluginClient` and plugin registry, with an in-process stub plugin, so the nested `errorKind` is shown to survive JSON over HTTP with no cluster. The review file reports it red on `main`'s source (4 of 7 fail) and green after (7 pass).

## 2. Fix (PR #759)

- [x] 2.1 `src/tools/version.ts`: `readKyvernoObject` reads the Deployment and the webhook configuration and tells NotFound from every other failure; `kyvernoObjectFailureKind` reads the plugin's `errorKind` first (`NotFound` is "not ready", `Forbidden` is `FORBIDDEN`, `Timeout` and `Other` are `KUBECTL_ERROR`) and `kubectlFailureKind`, with a new `notFoundLine` parameter, otherwise; `DEPLOYMENT_NOT_FOUND_LINE` and `WEBHOOK_NOT_FOUND_LINE` are the two per-object NotFound lines; `kyvernoStatusUnknown` takes the name of the read; the type of the kinds is renamed `KyvernoReadFailureKind`. The CRD read keeps its text-only match. The webhook configuration is not read after an unknown Deployment. Checked by reading the merged diff.

## 3. Docs, changelog, live spec (PR #759)

- [x] 3.1 `docs/ai-engine/tools/version.md` (the states, the kinds, where the kind comes from, the `errorKind` assumption) and `docs/ai-engine/setup/deployment.md` (the RBAC table cell that said "installed but not ready"). Checked by reading the merged diff.
- [x] 3.2 `changelog.d/692-version-failed-reads.bugfix.md`. Checked by reading the merged diff.
- [x] 3.3 The requirement "A failed read of the Kyverno Deployment or webhook configuration is not ready only when the cluster says it does not exist", with five scenarios, was added to `openspec/specs/version-kyverno-status/spec.md` in place, with no change under `openspec/changes/`. This is what this change records. #759 also edited the `## Purpose` and one phrase of "The Kyverno result keeps its shape" in the same file; this change's delta does not carry those two edits (proposal.md, "What this change does not do").

## 4. Verify (PR #759)

- [x] 4.1 The description of #759 reports: 9 test files that import the tool or check its docs and spec paths pass (398 + 7 tests), `tsc --noEmit` clean, `check-test-types.js` at its baseline (73, none new), eslint clean, `openspec validate --specs` passes.
- [x] 4.2 No integration run, as the description says and `design.md` D6 explains; the shared Kind cluster was not touched.

## 5. Review and release (PR #759)

- [x] 5.1 Cross-Agent Review of `type: code` before the first push. The review file records luna (`gpt-6-luna`, `xhigh`) in round 1 (no defect in the classification, CR-001 Medium: no integration coverage through the plugin boundary, `Doubts:` not `none`), terra (`gpt-6.1-terra`, `medium`) in round 2 (CR-001 kept blocking, CR-002 Low: a docs table row) and in round 3 (APPROVE, CR-001 and CR-002 `RESOLVED`, no new finding). Terra's last `Doubts:` line: the boundary test could not be run in the reviewer's environment; the live failed-read path and the real kubectl wording remain unverified.
- [x] 5.2 PR #759 squash-merged as `4a8edbcc` on 2026-12-17; issue #692 is closed (2026-12-17T09:12:09Z).

## 6. Record it as a change (GitHub #763)

- [x] 6.1 `proposal.md`, `design.md`, `tasks.md` and the delta spec `specs/version-kyverno-status/spec.md`. The delta holds the one requirement and its five scenarios under `## ADDED Requirements`, and the lines of that requirement are the same bytes as the live spec's (compared with `diff` against the block of `openspec/specs/version-kyverno-status/spec.md`).
- [x] 6.2 `openspec validate report-kyverno-unknown-on-failed-deployment-or-webhook-read --strict` passes.
- [x] 6.3 Archive this change with `openspec archive report-kyverno-unknown-on-failed-deployment-or-webhook-read --skip-specs --yes`, because the requirement is already in the live spec. **Archive check 2026-12-17:** this change is archived by the pull request that carries this note. The live spec `openspec/specs/version-kyverno-status/spec.md` has the same SHA-256 before and after, and `git diff` shows nothing for it. `openspec validate --specs --strict` passes (53 specs). The flag states the intent; it was not the only safe route: in a scratch copy, an `openspec archive` without it (openspec 1.10.0) also answered `Specs already in sync; no files changed` and left the spec's bytes as they were.
- [x] 6.4 `changelog.d/763-kyverno-spec-change.doc.md`.

The review and the merge of the pull request that archives this change are recorded in that pull request, not here.
