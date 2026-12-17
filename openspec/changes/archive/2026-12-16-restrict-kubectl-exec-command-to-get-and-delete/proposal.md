## Why

`kubectl_exec_command`, a tool of the `agentic-tools` plugin, refuses four kubectl commands (`exec`, `port-forward`, `proxy`, `cp`) and passes every other word to kubectl. That list cannot be complete, and GitHub issue #670 asked the owner to decide what replaces it. The commands the issue names (`config`, `run`, `attach`, `debug`, `apply`, `plugin`, `kuberc`) reach kubectl, and so does at least one the issue does not name: `edit`, which opens the image's editor (design.md, E2 and E3, run 2026-12-16 against the plugin image built from `main` at d49d99fe, in a container with no network and a stand-in API server).

What the server sends through the tool is two commands: `get` (the status poll of a knowledge ingestion Job, the lookup of its succeeded pod and the pod diagnostics) and `delete` (the cancel of the Job), all in `src/core/knowledge-ingestion-job.ts` (design.md, E1). No plugin tool is handed to an AI tool loop or to an MCP client, so no other caller in this repository exists. The tool's description names `scale`, `rollout restart`, `label` and `annotate`, which nothing here calls.

## What Changes

- **BREAKING for a caller outside this repository.** `kubectl_exec_command` runs kubectl for a call whose command is `get` or `delete` and refuses every other command it can read as a plain word, without running kubectl, with the `error` it has always used for a refused command, `Command '<command>' is not allowed`, and a `message` that names the two commands. The command is compared as given, letter for letter (`GET` is refused). The refusals that exist today for a command that cannot be determined, an argument that is not a string and an argument that holds `$` or a backtick stay as they are, and so does the way the command is read after kubectl's known global flags.
- The tool's description and the descriptions of its two properties say `get` and `delete` and name no remediation verb. The input schema (`args`, `stdin`) does not change.
- `packages/agentic-tools/src/tools/kubectl-guard.ts` compares the command with `ALLOWED_COMMANDS` where it compared it with `REFUSED_COMMANDS`; the module comment and the comment in `kubectl-exec.ts` say so.
- The unit tests of the guard pin the new behavior, with a case for each call of the issue's list and for `edit`; the integration file `tests/integration/tools/plugin.test.ts` gets a case through `/execute` in the plugin pod, and its three stdin cases (#355, #678) stop using `create -f -`, which the tool no longer runs.
- `docs/ai-engine/setup/deployment.md` says what the tool runs, and a changelog fragment (`breaking`).
- Not changed: the flags after the command (GitHub issue #707: `get -o jsonpath-file=<path>` prints a file of the plugin pod), `kubectl_logs`, `kubectl_get_resource_json` and `kubectl_apply`, the runner (`base.ts`), the chart and its role, and the plugin's authentication (#619).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `kubectl-exec-command-guard`: the requirement "The four refused commands are refused wherever the tool reads the command" becomes "Only get and delete are run, wherever the tool reads the command"; the requirement "A call that passes every check is passed to the runner" names `get` and `delete`; one parenthesis of "A call whose command cannot be determined is refused" no longer says that the alias route stays open.

## Impact

- Code: `packages/agentic-tools/src/tools/kubectl-guard.ts` (one constant, the text of a refusal, one comparison), `packages/agentic-tools/src/tools/kubectl-exec.ts` (the description texts and a comment).
- Callers: the plugin tool's accepted calls narrow. The four calls of the ingestion job run unchanged. A caller that used `describe`, `logs`, `scale`, `rollout`, `label`, `annotate` or any other command through this tool gets `Command '<command>' is not allowed`; the rules of the chart's default role (`charts/templates/role.yaml`: `get`, `create` and `delete` on Jobs, `get` and `list` on pods, `get` on their logs, and no `patch` or `update` on anything) grant none of what the four remediation verbs need, which is read from the rules and was not run for these verbs. A caller that matched the old `message` text of a refusal (`kubectl_exec_command blocks interactive/dangerous commands: ...`) finds new words; the `error` has the shape it had. No MCP tool schema (`RESOLVE_INTENT_TOOL_*_SCHEMA`), REST path or response shape, or `/execute` shape changes. The change still needs a `breaking` fragment: it ends calls that worked.
- Human design gate: applies (issue #670 is marked "decision needed" and lists the options; the change needs a `breaking` fragment). The PR stops at a settled review with a `## Human decision needed` section and is not merged.
- Tests: `packages/agentic-tools/tests/unit/kubectl-exec.test.ts`, `tests/integration/tools/plugin.test.ts`.
- Not in scope: #707, #674, #619, #659.
