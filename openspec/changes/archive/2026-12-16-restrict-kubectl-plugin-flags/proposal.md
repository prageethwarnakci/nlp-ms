## Why

The kubectl tools of the `agentic-tools` plugin put caller strings into kubectl's argument list, and kubectl reads any of them that starts with `-` as a flag. `kubectl_exec_command` runs only `get` and `delete` (GitHub issue #670), but it read none of the flags after the command: `get -o jsonpath-file=<path>` answered with the text of a file of the plugin pod, the ServiceAccount token among them, and `--server` sent kubectl to the server the argument named (GitHub issue #707, run 2026-12-16 against the plugin image built from `main` at d49d99fe). `kubectl_logs` appended its `args` as they came, and it and `kubectl_get_resource_json` took a `resource` that starts with `-`.

## What Changes

The owner decided on issue #707 (2026-12-16): the plugin's kubectl tools accept only the flags the app itself uses and refuse all others, although that ends calls by outside callers that use other flags.

- **BREAKING for a caller outside this repository.** `kubectl_exec_command` takes only `-n`/`--namespace`, `-o`/`--output` (`json`, `yaml`, `name`, `wide`, `jsonpath=<template>`), `-l`/`--selector`, `--field-selector`, `--ignore-not-found` and `--wait`, and before the command only `-n`/`--namespace`. Every other flag, `-f` among them, and a `--` are refused without running kubectl. A call that names no command is refused.
- **BREAKING.** `kubectl_logs` takes in `args` no flag but `--tail` (and arguments that are not flags, which kubectl takes for a container name). `--previous`, `--since` and `-c` are refused. `args` that is not an array of strings is refused.
- **BREAKING.** `kubectl_logs` and `kubectl_get_resource_json` refuse a `resource` that is not a string or starts with `-`.
- The descriptions of `kubectl_exec_command`, `kubectl_logs` and their inputs say which flags they take. No input schema changes: `stdin` stays, and no allowed call reads it.

## Capabilities

### New Capabilities

- `kubectl-plugin-caller-arguments`: what `kubectl_logs` and `kubectl_get_resource_json` take from the caller into kubectl's argument list.

### Modified Capabilities

- `kubectl-exec-command-guard`: the flags are a list of what runs, before the command and after it. The delta is written against the spec as the change `restrict-kubectl-exec-command-to-get-and-delete` (#670) leaves it, so that change is synced first.

## Impact

- Code: `packages/agentic-tools/src/tools/kubectl-guard.ts`, `kubectl-exec.ts`, `kubectl-logs.ts`, `kubectl-get-resource-json.ts`.
- Callers: the calls the server makes (the four of `src/core/knowledge-ingestion-job.ts` through `kubectl_exec_command`, its two `kubectl_logs` calls, and the `kubectl_get_resource_json` reads of `src/tools/version.ts` and `src/core/telemetry/client.ts`) pass unchanged. A caller that used `-A`, `--help`, `--show-labels`, `-w`, `--sort-by`, `--all`, `--grace-period`, `--force`, another output format or any other flag is refused. No MCP tool schema, REST path or response shape, or `/execute` shape changes.
- Human design gate: the decision it asks for is the owner's comment on #707. The dispatcher merges the PR.
- Tests: `packages/agentic-tools/tests/unit/kubectl-exec.test.ts`, `kubectl-logs-get-arguments.test.ts`, `tests/integration/tools/plugin.test.ts`.
- Not in scope: `kubectl_apply` (it takes a manifest on stdin and a namespace as the value of `-n`; what it may apply is #659), the chart and its role, who may call the plugin (#619).
