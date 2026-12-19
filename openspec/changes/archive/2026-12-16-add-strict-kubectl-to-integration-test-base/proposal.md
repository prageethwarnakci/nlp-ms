## Why

On `main` at `eb357a63`, `IntegrationTest#kubectl()` (`tests/integration/helpers/test-base.ts:164-179`) runs `execSync` and, on any error, returns `error.stdout || ''` (line 177). Its comment says "The --ignore-not-found flag handles most of these gracefully", but that flag covers one failure only, a resource that does not exist. A wrong kubeconfig, an unreachable API server, an RBAC denial, a typo in the command and a missing `kubectl` binary all exit non-zero too, and all come back as `''`, which is also what a missing resource gives with the flag. A test that asserts absence by comparing the result with `''` therefore passes when kubectl itself failed (GitHub #634).

Reproduced with the real binary (kubectl v1.36.1, on the host): `kubectl --kubeconfig=<a kubeconfig whose server is http://127.0.0.1:1> --request-timeout=5s get configmap missing --ignore-not-found` exits 1, prints 0 bytes on stdout and `The connection to the server 127.0.0.1:1 was refused - did you specify the right host or port?` on stderr. `kubectl()` turns that into `''`, the same value a missing ConfigMap gives. A typo is the same: on a live cluster, `get configmapz x -n nlp-ms --ignore-not-found` exits 1 (`error: the server doesn't have a resource type "configmapz"`) and prints nothing.

The tester of #619 hit this and wrote a strict `kubectl` of its own in `tests/integration/helpers/plugin-pod.ts` (PR #650), leaving `test-base.ts` and its other callers as they were. The issue asks for a helper (or an option) that throws on a non-zero exit, with `--ignore-not-found` doing the work the comment claims, the absence assertions moved to it, and an audit of the callers first, because some may rely on the swallowed error. Changing `kubectl()` for every caller in one step is out of scope.

The audit (the table is in the pull request text) covers the 20 calls of `integrationTest.kubectl(` in 8 files, line numbers as on `main` at `eb357a63`:

- 2 are absence assertions that pass when kubectl fails, and change: `tests/integration/interfaces/request-url-userinfo-logs.test.ts:29-33`, whose reader `serverLogLines` feeds `linesWithUserInfo: []` and `linesWithQuery: []` (lines 66-69), moves to `kubectlStrict`; `tests/integration/tools/manage-knowledge.test.ts:1490-1497` (no Job exists for a rejected ingest: `.trim()` is `toBe('')`) is also rebuilt, because the review of this change found that moving it would not have been enough (below).
- 15 cannot pass on a kubectl failure and stay: each throws on an empty result, parses the result as JSON, asserts something that is present, or checks an end marker that a failed command does not print.
- 3 rely on the swallowed error and stay, named in follow-up issue #695: `tests/integration/tools/manage-knowledge-failed-ingest-job.test.ts:194` (`kubectl logs ... | grep -F`: grep exits 1 when nothing matches, and the helper turns that into `''`, which the polling loop reads as "not logged yet"; the pipe's status is grep's, so a failing `kubectl logs` is hidden too), `tests/integration/tools/plugin.test.ts:523` (the ConfigMap read of `beforeAll` carries on with no plugins when it fails) and `tests/integration/workflows/audit-trail-e2e.test.ts:130` (it reads the logs of the broad `app.kubernetes.io/name=nlp-ms` selector, and `kubectl logs -l` exits 1 when a pod of the selection, such as a CronJob pod, cannot be read yet; with the swallowing the test then runs on whatever stdout kubectl printed before it failed, and a strict read would fail it at those moments. How much kubectl prints before the failure depends on the order in which it reads the pods, which was checked only for an unreadable pod that sorts first: no line at all).
- 5 of the 20 are in `plugin.test.ts`, which PR #650 (`fix-619-takeover`) also changes, so this change does not touch that file.

The Job check of `manage-knowledge.test.ts` was vacuous for a second reason that has nothing to do with kubectl. It looked for a Job named from the REST response's `meta.requestId`, but the Job's name is built from the request id that the `manageKnowledge` tool handler mints for itself (`src/interfaces/mcp.ts`), and its helper `computeExpectedJobName` kept the last 8 characters of the id while the server's `getJobName` has kept 16 since #406. No Job of the server can have that name, so the lookup returned `''` whatever the server did, and a strict read of it would have too.

## What Changes

- `tests/integration/helpers/test-base.ts`: a new method `IntegrationTest#kubectlStrict(command)`. It runs the same command line as `kubectl()` (same kubeconfig, same shell, same 1 MiB output buffer) and rejects with an error when `execSync` throws: a non-zero exit, a signal, a failure to start, or output beyond the buffer. The message names the command, the exit status (or signal, or error code) and kubectl's stderr, and `cause` is a summary (`status`, `signal`, `code`, the stderr as cut for the message, the length of stdout), not the raw error: a test runner prints a `cause` in full, so the text of stdout is kept out of both. It resolves with stdout otherwise, which is `''` when `--ignore-not-found` meets a missing resource. `kubectl()` keeps its behavior for every caller, and its comment now says what it does and which method to use for an absence check. Both methods call one module-level runner, so neither depends on `this`.
- The log read of `request-url-userinfo-logs.test.ts` calls `kubectlStrict`. `serverLogLines` also selects the server pods only (`app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server`, as `malformed-request-target.test.ts` does), because the chart's CronJob and Job pods carry the broad `app.kubernetes.io/name=nlp-ms` label and `kubectl logs` of a pod that cannot be read yet is an error, which a strict read must not trip over. Checked with kubectl v1.36.1 on a cluster of this change's own: over a selector that matched the server pod and a pod still in `ContainerCreating` (named so that it sorts first), `kubectl logs -l` exited 1 with `container "c" in pod "aa-probe-634" is waiting to start: ContainerCreating` and printed no line at all, not even the server pod's.
- The Job check of the invalid-scope test in `manage-knowledge.test.ts` no longer computes a Job name (`computeExpectedJobName` is deleted). It reads the Jobs that carry the test's URI through `listIngestionJobsByUri`, which already throws when kubectl fails, once after the valid ingest of Step 1 (the list is not empty, which shows that the lookup sees the URI's Jobs) and once after the rejected PUT, and asserts that the second read holds no Job that the first did not. The `meta.requestId` assertion that only fed the name goes with it. `typecheck-tests-baseline.json` drops the one `TS2345` that the deleted call carried.
- `tests/unit/ci/integration-test-base-kubectl.test.ts` (new, 18 tests): a fake `kubectl` first on `PATH` pins the contrast. The old helper returns `''` for a failing command and for a failing `--ignore-not-found` read (the same value as for a missing resource), the stdout that a command printed before it failed, and the truncated text for output over the buffer. The new one throws in each of those cases, and resolves `''` for `--ignore-not-found` on a missing resource.
- `changelog.d/634-strict-kubectl-in-integration-tests.misc.md`.
- Not breaking: no product code, MCP tool schema, REST shape or chart changes.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This is test infrastructure: no requirement of the product changes, so the change sets `skip_specs: true`.

## Impact

- `tests/integration/helpers/test-base.ts`, `tests/integration/tools/manage-knowledge.test.ts` (the Job check of one test), `tests/integration/interfaces/request-url-userinfo-logs.test.ts` (one call and one selector), `typecheck-tests-baseline.json` (one entry fewer), `tests/unit/ci/integration-test-base-kubectl.test.ts` (new) and the changelog fragment.
- The two integration files run once each on a cluster of their own (recorded in tasks.md). If a changed assertion turns red, it was passing vacuously: the result is reported and the assertion fixed only where the fix is obvious.
- Not covered: the other 18 calls, the local `kubectl` functions that some integration files define for themselves (they are separate functions, and most already throw), and any timeout on `kubectl` (the helper has none; a hung API server still stalls a test until the vitest timeout).
