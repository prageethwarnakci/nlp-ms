## 1. Confirm the mappings are unused

- [x] 1.1 Search the repository (without `openspec/changes/archive/`) for the three ports and settings, and for `hostPort`, `hostNetwork` and `NodePort`

## 2. Tests first

- [x] 2.1 Kind configuration, library, runner and consumer unit tests expect two ports, failing against the unchanged tree

## 3. Change

- [x] 3.1 `kind-test.yaml` and `cluster-identity.sh`
- [x] 3.2 Guide, README, runner header, changelog fragment

## 4. Verify

- [x] 4.1 With a local Jaeger holding 16686 and 4318: the old configuration fails to create a cluster and the new one succeeds
- [x] 4.2 Mirror CI creates Kind clusters from the new file (archive check 2026-12-17, evidence: mirror run 50174566598, the push of PR #778, ran snapshot `3cff219a` of head `06b042f8`, whose `kind-test.yaml` is blob `ee153456`, the same as on `main`, and ended `success`, 26 of 26 jobs. Each of its 20 integration-test job logs holds `Rendering the Kind configuration for nlp-ms-test...`, then `Creating cluster "nlp-ms-test"` and a started control plane. Those logs print no port list of the node, so CI does not show which host ports the node published)
- [x] 4.3 Cross-Agent Review terminal (archive check 2026-12-17, evidence: the review file `agent-dispatch-fix-655-kind-test-unused-ports-2026-12-17-unused-ports.md` (not tracked; `.agent-exchange/reviews/archive/` of the primary checkout) records `reviewer_model: gpt-6-luna (xhigh)`, `type: code`, one `## Review Response` with `Recommendation: APPROVE`, `Readiness: READY`, no finding and `Doubts: none`. Its last write, 22:35:45Z, is before the push: the branch has one "Mirror to the CI repository" run, 50174506105, created at 22:36:14Z for head `06b042f8`)
