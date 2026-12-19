## 1. Failing tests

- [x] 1.1 Measure every client of Qdrant in a chart install.
- [x] 1.2 Render test `tests/unit/helm/qdrant-networkpolicy.test.ts`; verify it fails before the template exists.
- [x] 1.3 Cluster test `tests/integration/infrastructure/qdrant-network-policy.test.ts`; verify it fails against a chart without the policy.

## 2. Implementation

- [x] 2.1 Template, helper, value and install notes; verify both tests pass.
- [x] 2.2 Deployment guide, `SECURITY.md`, `docs/troubleshooting.md` and the changelog fragment.
- [x] 2.3 On a cluster: ingest, search, reconcile, `helm test`, two replicas, `--reuse-values` upgrade and rollback.

## 3. Review and release

- [x] 3.1 Cross-agent review with no open findings; PR with "## Human decision needed"; mirror CI green. **Archive check 2026-12-17:** the description of PR #734 records terra (`gpt-6.1-terra`, medium): CR-001 and CR-002 (both Medium), both fixed and set `RESOLVED` by the reviewer, no other finding; the reviewer did not rerun the cluster runs. The description began with `## Human decision needed` when the PR was opened (2026-12-16T13:11:43Z) and when it was edited at 13:23:13Z, and was replaced at 13:35:45Z by `## Decision: option 1` (its edit history). `mirror-ci` was success on the final head e16c18d4 (status 13:46:20Z): in mirror run 49806901550 the build, audit and security jobs and the 17 `integration-test` legs succeeded, and `qdrant-network-policy.test.ts` passed 4 tests in the `infrastructure` leg.
- [x] 3.2 A human decides the default; merge. **Archive check 2026-12-17:** the decision is the comment of 2026-12-16T13:34:42Z on PR #734, under the owner's account: "option 1, the NetworkPolicy for the chart's Qdrant is on by default". The description (edited 13:35:45Z) says the dispatcher relayed it to the unit. The PR was merged at 13:47:39Z as c7b8c161, after the `mirror-ci` success of 3.1.
