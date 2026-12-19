## 1. Failing tests

- [ ] 1.1 Integration test (tester): a real ingest is admitted; refusals of the scenarios in the spec, by the plugin's account; one refusal from inside the plugin pod with its own token; another identity is not restricted. Verify it fails on a cluster without the policy. **Not ticked; archive check 2026-12-17:** half of it is shown, and archived open. The test is on `main` as `tests/integration/tools/plugin-job-admission.test.ts` and holds the parts the task names: a real ingest admitted, refusals for the plugin's account, one refusal for code in the plugin pod that uses the mounted token, and another identity left unrestricted. Commit 78168c41 (2026-12-16T09:00:27Z), titled `... (#659, RED)`, says "Fails now: there is no policy, so every changed Job is admitted". I found no record of a run of the test without the policy: the branch's first push (11:18:54Z, head fd598ede) already held the policy, and the description of PR #724 reports passing runs.
- [x] 1.2 Render test (coder) under `tests/unit/helm/` for the rendering conditions, the failures and the pinned values against the builder's output. Verify it fails first.

## 2. Implementation

- [x] 2.1 Policy and binding template and the value `serviceAccount.jobAdmissionPolicy.enabled`; verify the render test passes.
- [x] 2.2 Docs (`deployment.md` RBAC section and Kubernetes minimum, `values.yaml` comments) and `changelog.d/659-job-admission-policy.breaking.md`.
- [x] 2.3 Verify the integration test passes on a cluster. **Archive check 2026-12-17:** mirror run 49793581008 (source commit 39f11632, the final head of PR #724; `mirror-ci` success at 2026-12-16T12:36:12Z): the job `integration-test (base-group-2)` created its own Kind cluster and ran `plugin-job-admission.test.ts`, 56 tests, all passed (10 files and 110 tests passed in that job). The description of PR #724 reports 56 of 56 for the same file on a fresh cluster.

## 3. Review and release

- [ ] 3.1 Cross-agent review and audit with no open findings; PR with "## Human decision needed"; mirror CI green. **Not ticked; archive check 2026-12-17:** not met as written, and archived open. Shown: terra (`gpt-6.1-terra`, medium) reported CR-001 (Medium), which is `RESOLVED`, and approved the merges of `main` and the two later commits at 39f11632 with no new finding (description of PR #724); `mirror-ci` was success on that head (run 49793581008, 2026-12-16T12:36:12Z). Different or not shown: the description has `## Owner decision` and no `## Human decision needed` in either version of its edit history, because the owner had decided on #659 (comment of 2026-12-16T09:45:40Z, option A) before the PR was opened at 11:18:53Z; I found no record of an auditor pass; and the description says the reviews were static and used no cluster.

## 4. After PR #650 has merged

- [x] 4.1 Merge `origin/main`, admit `tokenEnvVar` and `PLUGIN_AUTH_AGENTIC_TOOLS`; verify the render test passes.
- [x] 4.2 Re-run the integration test on a fresh cluster and the review on the merged policy. **Archive check 2026-12-17:** the test: mirror run 49793581008 ran the tree of 39f11632, which holds the merge of #650 (commit af32e2dc on the branch, 2026-12-16T09:54:07Z). In `integration-test (base-group-2)`, on a Kind cluster the job created, `plugin-job-admission.test.ts` passed (56 tests) with `plugin-auth.test.ts` and `plugin.test.ts`; `manage-knowledge` and `manage-knowledge-failed-ingest-job` passed in `base-group-1`, and `version` passed. The review: terra reviewed the merged policy at 39f11632 and approved with no new finding (description of PR #724), but the description says its reviews were static and used no cluster, and the reviewer's doubt was that the reported runtime results were not independently reproduced.
