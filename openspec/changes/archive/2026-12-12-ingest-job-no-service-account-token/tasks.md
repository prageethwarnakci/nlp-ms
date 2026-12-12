## 1. Unit tests first (RED)

- [x] 1.1 (RED 7 failed, GREEN 309 passed in the file) `tests/unit/core/knowledge-ingestion-job.test.ts`, a new describe: the manifest has `automountServiceAccountToken: false` as a boolean, with `KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME` set (and `serviceAccountName` kept) and unset or blank (no `serviceAccountName`); it is there with the #584 variables and the corporate-CA volume set; it does not depend on any variable (an env value `true` or `0` for a made-up `KNOWLEDGE_INGESTION_AUTOMOUNT_SERVICE_ACCOUNT_TOKEN` changes nothing); it is on the pod spec only, once, not on the container; and the manifest minus that key equals the manifest of the existing tests (the #584 "changes nothing else" tests extend to it). Confirm RED with `npm run test:unit -- tests/unit/core/knowledge-ingestion-job.test.ts`

## 2. Integration test first (RED)

- [x] 2.1 (RED NOT confirmed on a cluster: the shared nlp-ms-test cluster is used by every worktree and two other units had just started, so a fresh local run, which deletes the cluster and replaces the server image, was not safe, and a private Kind cluster could not be created on this host; the test's query was checked read-only against the shared cluster instead: pods that mount a token list `kube-api-access-*` with an empty `automountServiceAccountToken`, pods that set `false` list no volume and print `false`) `tests/integration/tools/manage-knowledge.test.ts`: in the #584 Job test, after the Job read, assert with `toMatchObject` that the Job's pod template has `automountServiceAccountToken: false`, then read the Job's pod and assert it has `automountServiceAccountToken: false`, a `serviceAccountName` and no volume whose name starts with `kube-api-access-`. The test throws with what it saw when no pod is found. Confirm RED where a cluster is available (the pod has a `kube-api-access-*` volume before the change)

## 3. Implementation

- [x] 3.1 `src/core/knowledge-ingestion-job.ts`: `automountServiceAccountToken: false` on the pod spec, next to `restartPolicy`, with a comment that says why (GitHub #618). Nothing else changes. Verify with the scoped command of 1.1 (GREEN) and `npx tsc --noEmit`
- [x] 3.2 `changelog.d/618-ingest-job-no-service-account-token.bugfix.md`

## 4. Verify GREEN in the cluster

- [x] 4.1 (NOT done locally, same reason as 2.1; done by the mirror CI's `manage-knowledge` job on PR #628: run https://github.com/prageethwarnakci/nlp-ms/actions/runs/48978189628 (snapshot `190860f5`, `Source-Commit: a9789935`, the PR head), job `integration-test (base-group-1)`, https://github.com/prageethwarnakci/nlp-ms/actions/runs/48978189628/job/150646267182, which ran `run-integration-tests.sh manage-knowledge auth-rejection` on a fresh cluster (`Creating cluster "nlp-ms-test"`, no `--skip-cluster`) and passed "should give the ingest Job the chart security context and resources, mount no ServiceAccount token, and still complete (#584, #618)" and "should submit ingest as a Kubernetes Job and complete successfully"; its log has no `EROFS`. This run is the first GREEN of the 2.1 assertions on a cluster; their RED was never observed on one, as 2.1 says) The integration run of 2.1 on a fresh cluster, or the mirror CI's `manage-knowledge` job (`base-group-1`) when the shared local cluster is not free: the ingest completes and the pod has no `kube-api-access-*` volume. `--skip-cluster` would keep the old server image, so it is not a valid run for this change

## 5. Docs and spec

- [x] 5.1 `docs/ai-engine/setup/deployment.md`: the Job pod's description (about `:795`) and the "Not covered" paragraph (about `:868`) say the token is no longer mounted; the one item still not covered is the plugin's missing authentication (#619)
- [x] 5.2 Sync the delta to `openspec/specs/knowledge-ingestion-job-pod-security/spec.md`; `openspec validate ingest-job-no-service-account-token --strict`

## 6. Review and release

- [x] 6.1 (one review file, `agent-dispatch-fix-618-ingest-job-automount-2026-12-12-ingest-job-no-token.md`, `type: code`, archived under `.agent-reviews/archive/`: luna passed with APPROVE and no findings, its `Doubts:` line named the live-cluster behaviour it could not check, the requester escalated to terra (`gpt-6.1-terra`, medium) per AGENTS.md, and terra found no actionable findings, approve subject to the mirror run that 4.1 records; no `CR-NNN` finding was raised, so nothing was left to fix and no follow-up issue was due, #619 having been filed before the PR and named in it as a known limitation) The Cross-Agent Review request opened with the PR (`type: code`), every finding fixed and re-verified, and a follow-up issue (severity and priority labels) for each defect found and not fixed
- [x] 6.2 (PR #628 squash-merged 2026-12-12T13:34:42Z as `6d6d69a3`, on `origin/main`; `mirror-ci` success on the PR head `a9789935`, run https://github.com/prageethwarnakci/nlp-ms/actions/runs/48978189628 (`Source-Commit: a9789935`, 22 of 22 jobs passed, `integration-test (base-group-1)` among them); review terminal as in 6.1; issue #618 closed by the merge) The PR, the mirror CI green, the review terminal, then squash-merge
