## Context

See proposal.md for the motivation. Line numbers are those of `main` at d49d99fe, read, not run, except where a run is stated. The runs below were made on 2026-12-16 by the unit that resolves GitHub issue #670, with the plugin image built from `packages/agentic-tools` at that commit (`FROM node:24-alpine`, kubectl v1.36.0, BusyBox v1.38.0), run as UID 10001 in a Docker container with no network. The container held a made-up ServiceAccount token (`FAKE-SA-TOKEN-670`) where kubectl reads it, `KUBERNETES_SERVICE_HOST` set to a stand-in API server on localhost, and a second stand-in server on a plain-http port. Each call was sent to the plugin's `POST /execute`, as a caller would send it. No cluster was involved, so what a real API server and the chart's role answer was not measured.

**The guard.** `kubectl_exec_command` (`packages/agentic-tools/src/tools/kubectl-exec.ts`) passes its `args` to `checkKubectlArgs` (`kubectl-guard.ts`), which reads the command after kubectl's known global flags and refused it when it was one of `REFUSED_COMMANDS = ['exec', 'port-forward', 'proxy', 'cp']`. Every other plain word returned `undefined` and the call went to `executeKubectl`.

**E1. What calls the tool.** `invokePluginTool(PLUGIN_NAME, 'kubectl_exec_command', ...)` appears at four places in `src/` and all four are in `src/core/knowledge-ingestion-job.ts`: `:533` (`get job/<name> -n <ns> -o jsonpath=...`, the status poll), `:627` (`get pods -n <ns> -l job-name=<name> --field-selector=status.phase=Succeeded -o jsonpath=...`), `:678` (`get pods -n <ns> -l job-name=<name> -o jsonpath=...`, the diagnostics) and `:1058` (`delete job/<name> -n <ns> --ignore-not-found=true --wait=false`, the cancel). Each names the command first. Nothing else in `src/` or `tests/` (outside the tests of these call sites) sends the tool a command. The plugin's tools are not offered to a model or to an MCP client: `PluginManager.createToolExecutor` (`src/core/plugin-manager.ts:493`) has no caller outside its own unit tests, `getDiscoveredTools` is used only to count tools (`src/interfaces/mcp.ts:491`), and the two AI tool loops (`src/tools/knowledge-ask.ts:207`, `src/tools/intent-resolution.ts:3611`) are given one tool of their own each. Callers outside the repository were not surveyed: before #619 (PR #650, open) any client that can reach the plugin's Service can POST `/execute`, after it the holder of the server credential.

**E2. `config` rewrites what kubectl does in the pod.** Four calls, each passed by the guard of d49d99fe and each answered `success: true`: `config set-credentials probe --exec-command=/bin/hostname --exec-api-version=client.authentication.k8s.io/v1 --exec-interactive-mode=Never`, `config set-cluster probe --server=https://127.0.0.1:6443 --insecure-skip-tls-verify=true`, `config set-context probe --cluster=probe --user=probe` and `config use-context probe`. The next call, `get pods -n nlp-ms`, ended `Unable to connect to the server: getting credentials: decoding stdout: couldn't get version/kind`: kubectl ran the executable the user names (`/bin/hostname`) and tried to read a credential from its output. A call that comes after, such as the server's own status poll, runs through the same file. The issue measured the same with a local kubectl (a marker file written by the script).

**E3. `edit` runs a command of the caller's.** `edit pod/p1 -n nlp-ms --validate=false` is not on the issue's list and the guard of d49d99fe passes it. kubectl fetched the pod from the stand-in server, wrote it to a temporary file and started `vi` (BusyBox) with the call's `stdin` as the editor's input; the call ended `vi: can't read user input`, and for a `stdin` of `\r` repeated 1, 2, 3, 4, 6 and 8 times followed by `:!id > <file>\r:q!\r` the file held `uid=10001(appuser) gid=10001(appgroup) groups=10001(appgroup)`: the editor ran `id` as the plugin's user. Without a leading `\r` (a `stdin` of `:!id > <file>\n:q!\n`, and the same with `\r` for `\n`) the command did not run in the same container, which was also so when `vi` was started directly from a Node child process with the same input. What the call needs from the cluster is the `get` of the object (kubectl reads it before it starts the editor); the default role grants `get` on pods in the release namespace, and the call was not run against a cluster or against that role. Its later `patch` is refused by the default role and has no bearing on the command that already ran.

**E4. `get` prints a file.** `get pods/p1 -n nlp-ms -o jsonpath-file=/var/run/secrets/kubernetes.io/serviceaccount/token` answered `success: true` with the text of the token file as `data`. This is a flag after the command, which neither the old guard nor this change reads (GitHub issue #707); it is recorded here because it bounds what an allowlist of commands achieves.

**E5. `--server` after the command.** `get pods -n nlp-ms --server=http://127.0.0.1:8099` answered `success: true`; the requests of the call (discovery, then the list of pods) reached the stand-in server on that port, and carried no `Authorization` header. Calls with `--server=https://...` and `--certificate-authority` or `--insecure-skip-tls-verify` were prepared and not run, so whether the account's token can be sent to a server of the caller's choosing is not established. Also GitHub issue #707.

**E6. `--kubeconfig=/dev/stdin`.** `get pods -n nlp-ms --kubeconfig=/dev/stdin` with a kubeconfig (an `exec` credential command) as `stdin` ended `error loading config file "/dev/stdin": open /dev/stdin: no such device or address`: the runner's stdin is a socket, which kubectl could not open, so the credential command did not run. That is how Node starts the child, not a check of the tool.

**E7. The rest of the issue's list.** `run`, `debug`, `attach` and `apply -f -` reached kubectl through the guard of d49d99fe and ended with kubectl's own errors against the stand-in server (no cluster: for `debug`, `unknown flag: --dry-run`, which the call asked for itself).

**E8. A kuberc alias cannot take the name of `get` or `delete`.** In a scratch `HOME`, `kubectl kuberc set --section aliases --name get --command exec` (and the same with `delete`) wrote the alias, and `kubectl --server=http://127.0.0.1:1 get` then answered with the built-in `get`'s own text (`You must specify the type of resource to get`), as `delete` did with its own (`You must provide one or more resources by argument or filename`); the same with `KUBERC=off` in the environment. kubectl v1.36.0, the version the plugin image pins. The alias route of the issue's comment (an alias `ex` for `exec`) needs a word that is not `get` or `delete`, and the allowlist refuses every such word.

## Goals / Non-Goals

**Goals:**
- No command other than the two the server uses reaches kubectl through the tool, in whatever spelling the guard already reads (a flag with a value before it, a help flag, a kuberc alias): a list of names is replaced by a list of what is run.
- The four calls of the ingestion job keep passing, unchanged.
- The refusal keeps the `error` shape of the old one, so a caller that matches it finds it.

**Non-Goals:**
- The flags after the command (E4, E5; GitHub issue #707). The change does not claim to stop a caller who may call `get` from reading what `get` can print.
- `kubectl_logs` (its `args`), `kubectl_get_resource_json` (its `resource`) and `kubectl_apply`, which take caller strings into the kubectl argument list or apply any manifest (#659).
- Narrowing `delete` to Jobs, `KUBERC=off` in the runner, and who may call the plugin (#619).
- Removing the global-flag lists of the guard (#674): the command is still read after them.

## Decisions

### D1: An allowlist of `get` and `delete`

The guard compares the command with `ALLOWED_COMMANDS = ['get', 'delete']`, as given, and refuses any other plain word with `Command '<command>' is not allowed`. Everything that read the command before still reads it the same way (the global flags, the help-flag rule, the empty argument, `--`, the plain-word test, `$` and the backtick).

- *Why.* A list of refused names is incomplete by construction (design D1 of the archived change fix-kubectl-exec-denylist-flag-bypass), and E3 is a command the issue's own list missed: `edit` ran a command with no `config` call before it. The set of commands the repository sends through the tool is two (E1), and the plugin has an earlier decision of the same kind: PRD #66 deleted the tools nobody called (`src/`'s zero callers, `packages/agentic-tools/src/tools/index.ts`).
- *Why `delete` is not narrowed to Jobs.* While kubectl uses the chart's account, the role bounds what `delete` may remove (the default role grants it on Jobs only; a flag that selects another identity is #707), and a rule here would add a second reader of kubectl's arguments after the command, which the guard does not have.
- *Alternatives.* The issue's three options and its comment's fourth, below.

### D2: Compared as given, not lower-cased

The old guard lower-cased the word to refuse `EXEC`, because kubectl's own match is case-sensitive and refusing more was free. For an allowlist the safe side is the other way: the word that is run is exactly the word kubectl receives, so `GET` is refused (kubectl takes it for a plugin name and finds none) and the refusal names the word as written. This also drops the case in which the Kelvin sign (U+212A) lower-cases to `k` and passes a comparison that kubectl does not make.

### D3: A call that names no command still passes

`--help`, `-n default --help` and the other calls made only of known global flags have no command to compare, and kubectl prints its general help and runs nothing (design S2 of the archived #645 change). They passed before and pass now: the least change, and the allowlist's claim is about the commands kubectl runs.

### D4: The options the owner chooses between

| | What it is | What it keeps | What it costs |
|--|--|--|--|
| **A (implemented)** | Allowlist of what the repository uses: `get`, `delete` | The four calls of the ingestion job, the fail-closed property for every future kubectl command, a smaller tool | Ends every other command for a caller outside the repository (`scale`, `rollout`, `label`, `annotate`, `describe`, `logs`, ...), a breaking change |
| B | A plus the four remediation verbs the description names (`scale`, `rollout`, `label`, `annotate`) | The description's promise | Four commands with no caller in the repository, each one more trust decision; `rollout undo` and `label`/`annotate` change workloads |
| C | The longer denylist of the issue (`config`, `run`, `attach`, `debug`, `plugin`, `kuberc`, and a decision on `apply`) | Everything else that works | Cannot be complete: `edit` (E3) is not on it. Each kubectl release can add a command |
| D | No change in the tool, the role as the boundary (the issue's option 3, with a doc sentence) | Every call that works | `config` needs no permission (E2, a local change in the pod) and `edit` needs the `get` of one object (E3), so the role does not bound them |
| E | `KUBERC=off` in the plugin's environment (the issue comment's option 4) | Everything | Closes only the alias route; with A that route is already closed (E8). Does not touch `config` or `edit`. Not added |
| F | A plus an allowlist of flags | Closes E4 and E5 too | More breaking (`--help`, `-A`, `--show-labels` and the like), a second reader of kubectl's arguments, and a decision about each flag: GitHub issue #707 asks for it |

*Recommendation: A, then F as #707.* A is the only option of the first four that does not depend on a list being finished, it needs no caller to change in this repository, and the cost it has (the contract) is the cost the issue says is the owner's to accept. B is the answer if the owner knows of an outside caller of the remediation verbs. C and D leave E2 and E3 open.

### D5: Is it a break of the tool's contract?

Yes, for the plugin tool's contract and for no other. The tool's description names remediation verbs and its callers outside the repository, if there are any, were not surveyed. Not changed: the MCP tool schemas (`RESOLVE_INTENT_TOOL_*_SCHEMA`), the REST API, the shape of `/execute` and of the tool's answer, the names and types of the tool's two inputs, and the `error` text of a refusal for the four names. Changed: which calls it runs, the `message` of a refusal for a command (the new text names `get` and `delete`), the tool's descriptions, and `GET` in capitals now being refused. The changelog fragment is `breaking`, and AGENTS.md's human design gate applies.

## Risks / Trade-offs

- [Risk] A caller outside the repository uses `scale`, `rollout`, `label`, `annotate`, `describe` or `logs` through the tool. → Mitigation: the refusal names the two commands that run, the changelog fragment and the PR say so, and adding a command is one entry of `ALLOWED_COMMANDS` with a test and a decision (option B).
- [Risk] The allowlist is read as closing the pod's attack surface. → Mitigation: E4 and E5, and GitHub issue #707, say it does not: `get` prints a file of the pod (the ServiceAccount token among them) through a flag. The module comment of `kubectl-guard.ts`, the deployment guide, the changelog fragment and the PR state it.
- [Risk] kubectl's lookup of the command reads an argument in a way the guard's lists do not model (the help-flag case of #645). → Mitigation: unchanged by this change, and a wrong reading now costs less: a command the guard reads as `get` must be `get` for the call to run, where before it had only to be none of four. Not re-run: the differential run of the archived change (S3) against the new guard (GitHub issue #674).
- [Risk] A later kubectl renames or adds a subcommand under `get` or `delete`. → Mitigation: the `--help` of `kubectl get` and of `kubectl delete` has no "Available Commands" section in v1.36.0 (checked 2026-12-16 in the plugin image), so the word after them is an argument and not a subcommand. Not checked on a later version (#674).
- [Risk] PR #650 (#619), open, edits `tests/integration/tools/plugin.test.ts` and `packages/agentic-tools/src/tools/index.ts`. → Mitigation: this change touches the first file in the helpers and tests named in tasks.md and not the second; whichever lands second rebases the test file.

## Migration Plan

No data, schema, REST, MCP or chart change. Rollback is a revert: the guard returns to the four refused names. A deployment whose callers need another command before the owner decides can add it to `ALLOWED_COMMANDS` and rebuild the plugin image.

## Open Questions

Decided by the owner in the PR: A, B, C, D, E or F (D4), and whether #707 is fixed in this PR's follow-up or here. They change `ALLOWED_COMMANDS`, the delta spec and the changelog fragment, and nothing else.
