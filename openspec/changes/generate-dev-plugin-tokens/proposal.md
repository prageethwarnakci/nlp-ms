## Why

On `main` at `6f9b8af9`, the two dev deploy scripts write fixed strings as the plugin's two credentials whenever `NLP_MS_DEV_PLUGIN_SERVER_TOKEN` and `NLP_MS_DEV_PLUGIN_WORKER_TOKEN` are unset: `scripts/deploy-dev-complete.sh:312-313` and the constants `DEV_PLUGIN_SERVER_TOKEN` and `DEV_PLUGIN_WORKER_TOKEN` at `scripts/nlp-ms.nu:17-18`, used at `:389-392`. Both strings are in the repository, so anyone who can read it knows them. The server token lets its holder run any plugin tool, `kubectl_apply` included, as the plugin's ServiceAccount (`packages/agentic-tools/src/auth.ts:5` and `:21-23` define the two credentials), and `npm run dev:deploy -- --kubeconfig <path>` can be aimed at any cluster. On a shared cluster the plugin is then open to anyone who can reach it, which is what GitHub #640 reports (found by the security audit of #619).

The repository already has the rule for a credential of this kind. The dispatch signing secret (#426 for `select_dispatch_token_secret`, `scripts/deploy-dev-complete.sh:189-250`; #500 for `select-dispatch-token-secret`, `scripts/nlp-ms.nu:36-96`) is the value of its environment variable when one is set, else the value already in the cluster's `nlp-ms-secrets` Secret, else a new `openssl rand -hex 32`, and a cluster that still holds an old constant gets a new value on its first redeploy. The plugin tokens never got it, because #619 followed the dev auth token (`my-secret-token`), which is a documented fixture.

#639 (changing a plugin token in an existing Secret restarts nothing) is **closed as not planned**, not fixed: the owner's comment of 2026-12-16 08:45 UTC says "developer scripts only; rotating an operator-owned Secret is by design an explicit restart. Reopen if it shows up in practice." So neither script restarts anything for the plugin tokens, and `docs/dev/dev-environment.md:127` and `docs/troubleshooting.md:1174` say so. The unit that dispatched this work took #639 for a fix to keep working; there is none, and this change keeps the documented behaviour (design D4).

## What Changes

- **Both scripts choose each plugin token** in this order: the environment override when it is set and not empty (used as it is, as today); otherwise the value already in the cluster's `nlp-ms-secrets` Secret, when the scripts accept it (the plugin's rule, which is 32 or more visible ASCII characters after trimming, `packages/agentic-tools/src/auth.ts:26-29` and `:87-104`, made a little stricter: one line, and no space at either end), it is not one of the two old public strings and it differs from the other token; otherwise a new `openssl rand -hex 32`. The server token is chosen first, then the worker token, and a value is never taken for the worker when it equals the server's, so the two always differ and the plugin never meets a pair it refuses (design D3; the one exception that costs a needless worker rotation is there too).
- **The two old public strings are not kept.** A cluster whose Secret still holds either one gets a generated value on its first redeploy, once, as the dispatch secret does for its old constants (unless a variable sets that value: it is used as it is). Both strings stay in the scripts, only as a list of values to replace.
- **A changed token is announced, not restarted.** When the script replaces a value the cluster already held, when an override differs from it, or when the Secret held no value for a token but the plugin Deployment exists (its pod then has another value, read when it started: a Secret that was deleted, or that lost the keys in a `helm rollback`), it prints the two commands that restart the plugin and then the server, and says what fails until then (the KB reconcile CronJob and new ingest Jobs when the worker token changed, the server's calls while only one of the plugin and the server has restarted, when the server token changed). It restarts nothing and records no pending state (design D4). A token that is generated once and reused on the next deploy changes nothing and prints nothing about a restart.
- **Failures.** A cluster Secret that cannot be read, or holds a value that is not base64, stops the script before it writes anything (as for the dispatch secret), unless both overrides are set. `openssl` that cannot make a value, or cannot make one that differs from the other token, stops it too. No value is printed, logged or put in a command argument.
- **Unit tests** for both scripts, written before the change, in the style of `tests/unit/scripts/deploy-dev-complete-dispatch-secret.test.ts` and `tests/unit/scripts/nlp-ms-nu-secrets.test.ts`: the dev defaults they pinned are replaced by tests of reuse, replacement, generation, the override, the two different tokens and no value in any output or argument.
- **Docs**: `docs/dev/dev-environment.md`, `docs/troubleshooting.md`, the unreleased fragment `changelog.d/619-plugin-execute-auth.breaking.md` (its last sentence about the dev scripts would otherwise be wrong in the release notes) and the header comments of both scripts. A new changelog fragment.
- Not breaking: no MCP tool schema, REST shape, chart value or plugin rule changes. The only observable difference for a developer is that the plugin tokens the scripts make are random (a variable is still used as it is), and that the first redeploy of an existing cluster replaces the old fixed ones.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This hardens a default inside the existing model: who is authenticated, how a token is checked and what it may do stay as `openspec/specs/plugin-execute-authentication/spec.md` says (the spec does not mention the dev scripts), so the change sets `skip_specs: true`. The plugin's token rule, the chart and how the server and the plugin validate a token are unchanged: if that changes, the human design gate applies and this change stops.

## Impact

- `scripts/deploy-dev-complete.sh` and `scripts/nlp-ms.nu` (what `npm run dev:deploy`, `./nlp.nu setup` and `main apply nlp-ms` run).
- Tests: `tests/unit/scripts/deploy-dev-complete-dispatch-secret.test.ts`, `deploy-dev-complete-embeddings.test.ts`, `nlp-ms-nu-secrets.test.ts` and a new `deploy-dev-complete-plugin-tokens.test.ts`. No integration test: the scripts run against stubs, and no cluster is used.
- Docs and changelog as above.
- Not covered: the integration runner (`tests/integration/infrastructure/run-integration-tests.sh:1106-1130`) already makes two random tokens per run and is unchanged; the dev auth token (`my-secret-token`), the chart's NetworkPolicy, #646 (TLS between the server and the plugin) and #675 (the `nu` hang) are not part of this change.
