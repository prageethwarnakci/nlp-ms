## 1. Reproduce

- [x] 1.1 On Kind, reproduce the issue's failures with the unchanged chart
- [x] 1.2 On Kind, show what an upgrade to unique names does with and without a container rename

## 2. Tests first

- [x] 2.1 `tests/unit/helm/server-env-overrides.test.ts`, failing against the unchanged chart
- [x] 2.2 `tests/integration/infrastructure/chart-server-env.test.ts` and `tests/integration/fixtures/chart-env-before-733`, failing against the unchanged chart

## 3. Chart

- [x] 3.1 `_server-env.tpl`, `server-env-defaults-secret.yaml`, `deployment.yaml`
- [x] 3.2 Container name `server`; tests that named `mcp-server`

## 4. Docs and verification

- [x] 4.1 Deployment guide, comments, `breaking` changelog fragment
- [x] 4.2 Every path of the issue with real `helm upgrade` runs from the current chart
- [x] 4.3 Add the cluster test to `BATCH_INFRA`
- [x] 4.4 Cross-Agent Review terminal **Archive check 2026-12-17:** the review is recorded in the description of PR #738 and in one comment; I found no review file for it in `.agent-exchange/reviews/`, so this rests on those two texts. The description says terra (`gpt-6.1-terra`, medium) reviewed the committed local branch in six rounds before the push and that every finding was closed `RESOLVED` by the reviewer, none `DISAGREED`, and it lists CR-001 to CR-008 with how each was fixed or accepted. The comment of 2026-12-17T02:34:08Z, under the owner's account, says "Cross-Agent Review terminal (Terra, CR-001 to CR-008 resolved)". The PR was opened at 01:56:40Z and merged at 02:34:11Z as 3b34bf9e; its head 24ada9cd was committed at 01:51:12Z. With no review file, I did not check the reviewer's own closing words or whether its last round covered 24ada9cd.
- [x] 4.5 The owner's decision on the container rename **Archive check 2026-12-17:** two comments on PR #738 under the owner's account record it: 2026-12-17T02:12:37Z, "option 1 of the table above, rename the server container from `mcp-server` to `server`, always, as implemented", which says it is relayed from the owner's reply `1` to the question "PR #738, rename the server container?" in a Claude Code session, and 02:34:08Z, which gives option 1 again; the PR was merged at 02:34:11Z. The first comment says it answers the main question only. A comment of 02:35:27Z, after the merge, says the two smaller items the description put to the owner (the secret-backed fallback through a shell wrapper and the conservative refusals around `$(NAME)`) are not being put to the owner separately and stay as implemented unless the owner says otherwise on the PR. At c3b8a004 the container in `charts/templates/deployment.yaml` is named `server`. I could see the comments, not the owner's reply.
