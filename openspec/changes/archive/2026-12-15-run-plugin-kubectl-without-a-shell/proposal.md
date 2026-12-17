## Why

`executeKubectl` (`packages/agentic-tools/src/tools/base.ts:137-209`, read at `17fc74aa`) puts the kubectl arguments into one string and has a shell run it. `buildKubectlCommand` joins them (`:109-127`), and the string goes to `spawn('sh', ['-c', command], ...)` when there is stdin (`:154`) and to `exec` otherwise (`:190`; `execAsync` is `promisify(exec)`, `:12`). `escapeShellArg` (`:92-104`) leaves an argument made only of `[a-zA-Z0-9._/:=-]` bare and wraps every other argument in double quotes, escaping only `"` and `\`. Inside double quotes a POSIX shell still expands `$(...)`, `${...}`, `$NAME` and backticks, so a string argument of a kubectl tool that holds one of them can run a command in the plugin pod (GitHub issue #657, severity high; the issue records a harmless reproduction in which `echo` stands in for kubectl, and design.md records a run of the old runner in which a `touch` named in an argument created its file). The arguments that reach the string are `resource`, `namespace` and `args` of `kubectl_logs`, `resource` and `namespace` of `kubectl_get_resource_json`, `namespace` of `kubectl_apply` (its manifest goes to stdin, not to the string) and `args` of `kubectl_exec_command`.

The change for #645 (PR #676) refuses an argument that holds `$` or a backtick in `kubectl_exec_command` only, as a stop-gap, and its guard says the refusal can be dropped when kubectl runs without a shell (`packages/agentic-tools/src/tools/kubectl-guard.ts:33-41`). The other three tools have no such refusal. This change removes the shell, which is the cause.

## What Changes

The statement below is the canonical one: design.md, the spec, the changelog fragment and the pull request text quote it and say no more.

> **The runner in one statement.** `executeKubectl` starts the `kubectl` executable itself, as a child process of the plugin, with no shell between them. The arguments kubectl receives are, in order, `--kubeconfig <value>`, `--context <value>` and `--namespace <value>` for each of the three that `config` sets, and then the elements of `args`, each as the string it is; an element that is not a string becomes an empty argument, as it did before. The runner passes an argument on without changing a character of it. When `config.stdin` is a non-empty string, it is written to kubectl's standard input and the input is closed. The runner keeps the 30,000 ms default timeout (`config.timeout` when set), the 100 MB output limit of a call without stdin, the trimming of stdout, its treatment of stderr (stderr that holds `Warning` or `No resources found` is ignored, other stderr fails the call) and the failure of a call that exits non-zero.
>
> **What it leaves alone.** What kubectl does with the arguments it receives (kubectl gives some characters a meaning of its own, for example in a jsonpath template); who may call the plugin (#619) and the permissions of its ServiceAccount; the `kubectl_exec_command` guard, whose behaviour this change does not touch, including its refusal of an argument that holds `$` or a backtick (#677); an argument that Node refuses to start a process with, one that holds a NUL byte; the stdin path's missing listener for an error on kubectl's standard input (#678); and the text of a failed call, which differs from before in the three cases listed below (the echo of the command line, a missing kubectl, an argument that holds a NUL byte).

- A call without stdin starts kubectl with `execFile` and a call with stdin with `spawn`, both with the argument list and with `shell: false`, and the timeout, the output limit and the stdin handling as they were.
- `buildKubectlArgs` replaces `buildKubectlCommand`. `escapeShellArg` and `buildKubectlCommand` are removed: in the repository `base.ts` and `tests/unit/tools.test.ts` are the files that use them (design D4), and after this change nothing builds a shell string.
- The comments that describe the shell are corrected (`kubectl-guard.ts`, `kubectl-exec.ts`, the header of `tests/unit/tools/execute-kubectl-utf8-chunks.test.ts`), and so is the one assertion in that file that pins `sh -c`.
- The guard's behaviour and its unit cases are not changed. Its refusal message still says that "the shell that runs kubectl can expand" an argument (`kubectl-guard.ts:143-145`); the message is part of what #677 asks the owner to decide, and is left as it is.

**What changes for a caller** (the survey and recorded runs are in design.md):
- An argument that holds `$(...)`, `${...}`, `$NAME` or a backtick reaches kubectl as it was written. Before, the shell replaced it. This is the fix.
- The text of a failed call without stdin starts with `Command failed: kubectl` and the arguments joined by single spaces. Before, an argument that held a character outside `[a-zA-Z0-9._/:=-]` was shown in double quotes. An argument made only of those characters gives the same text as before.
- An argument that holds a NUL byte fails before a process is started, as before. Node's message names the argument (`'args[1]'`) where it named the whole command string (`'command'`).
- If the `kubectl` executable cannot be found, a call without stdin fails with `kubectl binary not found. Please install kubectl and ensure it's in your PATH.`, which is already in the code (`base.ts:203`) and was not reached for a missing kubectl while a shell ran it (observed with the `sh` of macOS: exit code 127, `kubectl: command not found`), and a call with stdin fails with Node's `spawn kubectl ENOENT`. The plugin image holds kubectl (`packages/agentic-tools/Dockerfile:13`).

**Non-goals:**
- Keeping or dropping the guard's refusal of `$` and a backtick (#677, an owner decision), a listener for an error on kubectl's standard input (#678), an allowlist of commands (#670), the check of the guard's flag lists on a kubectl upgrade (#674), who may call the plugin (#619) and the lint of the plugin package (#671).
- Other users of `child_process` in the repository (`src/core/git-utils.ts`, `src/core/platform-utils.ts`, `src/evaluation/eval-runner.ts`, `scripts/`): they are not part of #657 and were not audited.

## Capabilities

### New Capabilities

- `plugin-kubectl-runner`: how the plugin starts kubectl for its tools: which process, with which arguments, and what a caller can rely on about the result.

### Modified Capabilities

- `kubectl-exec-command-guard`: the requirement "An argument that holds `$` or a backtick is refused" is restated with its rationale clause ("Because the plugin runs kubectl through `sh -c` ...") turned into a note that the runner no longer starts a shell. What the requirement asks for, and what the guard refuses, does not change.

## Impact

- Code: `packages/agentic-tools/src/tools/base.ts` (the runner), comments in `kubectl-guard.ts` and `kubectl-exec.ts`.
- Tests: a new unit file in `packages/agentic-tools/tests/unit/` (RED on the old runner first), the two groups of `tools.test.ts` that test the removed functions replaced, one assertion and the header comment of `tests/unit/tools/execute-kubectl-utf8-chunks.test.ts` changed, one case in `tests/integration/tools/plugin.test.ts` that calls the tool in the plugin pod.
- Texts: a changelog fragment; the delta spec for the requirement "An argument that holds `$` or a backtick is refused" of `kubectl-exec-command-guard`; two sentences of the changelog fragment of #645 that said the plugin runs kubectl through `sh -c` as a present fact now say that it did until #657 (tasks 6.2). The archived change `fix-kubectl-exec-denylist-flag-bypass` is left as archived. A search of `docs/` for `escapeShellArg` and `sh -c` is recorded in tasks 6.1.
- Interfaces: none. MCP tool schemas, REST paths and response shapes, the plugin tools' input schemas and the `/execute` request and response shapes are not changed.
- Operations: none. No chart, RBAC or image change.
