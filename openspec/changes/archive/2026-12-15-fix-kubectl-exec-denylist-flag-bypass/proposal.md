## Why

`kubectl_exec_command` is meant to refuse `exec`, `port-forward`, `proxy` and `cp` (GitHub issue #645). Its guard (`packages/agentic-tools/src/tools/kubectl-exec.ts:56-75`, before this change) takes the first argument that does not start with `-` as the kubectl command, so a global flag that carries its value as a separate argument hides the command: `["-n", "default", "exec", "<pod>", "--", "sh"]` is read as the command `default`, which is not refused, so the call is passed on and kubectl selects `exec` (design, Live check G). A leading `--` ends the scan before any command is found, so `["--", "exec", ...]` passes too, and so does an empty first argument (`["", "exec", ...]`): kubectl ignored an empty argument and selected the command after it (design, Live check G), while the scan takes `""` as the command and counts its empty value as nothing to refuse. The comment above the scan says it prevents exactly the `-n default exec` bypass.

Reading the runner showed a second way to the same four commands, which the issue does not mention. `executeKubectl` joins the arguments into one string and runs it with `sh -c` (`packages/agentic-tools/src/tools/base.ts:124-127`, `:154`, `:190`). `escapeShellArg` (`:92-104`) leaves an argument made only of `[A-Za-z0-9._/:=-]` bare and wraps any other argument in double quotes, escaping only `"` and `\`. Inside double quotes the shell still expands `$(...)`, `${...}`, `$NAME` and backticks, so a guard that reads the argument list before the shell does is wrong for those arguments: `$(echo exec)` is not `exec` to the guard and the shell turns it into `exec` in the command it builds for kubectl (Live check H), and `"$@"` expands to no argument at all, which moves a flag's value onto the next argument. A guard that closed only the flag spelling would still be bypassable.

## What Changes

- The guard reads the command after kubectl's known global flags. It skips them: a flag that takes a value consumes the next argument (`-n default`, `-s <url>`, `--namespace default`, `--context x`) or carries the value after `=`, and a flag that takes no value consumes nothing. The first argument after them is the command, compared without regard to letter case against the same four refused commands: `exec`, `port-forward`, `proxy`, `cp`. Arguments after the command are not read as a command, so `get pod exec` is still passed on when every argument passes the checks below. The help flags `--help` and `-h` are the exception to "a flag that takes no value consumes nothing": kubectl reads one written with no value in two ways, so a help flag with no value that has an argument after it is refused (design D2, review finding CR-001).
- A call whose command the guard cannot determine is refused instead of passed: a flag before the command that is not a known global flag, a flag that needs a value and is the last argument, a `--` before the command, an empty argument before the command that is not the value of a flag, a help flag (`--help` or `-h`) with no value that has an argument after it, a command that is not a plain word (ASCII letters, digits and `-`, starting with a letter, judged on the argument as given: design D4), and an argument that is not a string. The refusal says why, and that flags can go after the command.
- An argument that holds `$` or a backtick is refused, in any position, for the second reason above. This is the smallest change that stops the shell from turning one argument into another while the runner keeps its shell; the runner itself is not changed here (see Non-goals).
- The comment above the scan is replaced by one that says what the code does.
- The tool's input schema, its description, its result shape and the plugin's `/execute` contract are unchanged. The refusal of a call whose command is one of the four has the same `Command '<command>' is not allowed` text as today; which calls get it is described below, and a call with an argument that is not a string or that holds `$` or a backtick gets the refusal of that argument first, whatever its command is. Every in-repo caller names its command first (`get`, `delete`), so none of them changes behavior.

**What the guard newly passes** (the tested examples; the other checks still apply to them), because the old scan read the wrong word as the command:
- a refused word that is the value of a global flag that takes its value as a separate argument. `-n exec get pods` (a namespace called `exec`) and `--context cp get pods` (a context called `cp`) are the command `get`, and the old scan refused both because it took `exec` and `cp` for the command. In a live check with kubectl v1.36.1, kubectl resolved these spellings as `get` (design, Live check R). A value written after `=` or attached to a short flag (`--namespace=exec`, `-nexec`) was one argument that starts with `-`, which the old scan skipped, so it did not refuse those. A refused word right after the value is still the command: `-n exec exec <pod> -- sh` is refused.

**What stops working**: a bypass, a call that cannot be told from one, or a call that no caller in this repository makes:
- the four commands behind a value-taking flag, behind `--`, or built by the shell (the fix);
- a flag before the command that the tool does not know (for example a kubectl flag newer than its list): put it after the command, where the guard does not read it;
- a help flag (`--help` or `-h`) with no value that has an argument after it: kubectl reads such a flag in two ways, and with a later `--help=false` it selects a command other than the one the old guard read (design D2, Live check S1);
- a `--` before the command: kubectl printed its general help and ran no command for `-- exec`, `-- get --help` and `-- get pods` (design Live check G and S6), and no observation shows a useful call that starts with `--`;
- an empty argument before the command that is not the value of a flag: in the recorded probes (`"" exec`, `"" get --help`) kubectl ignored the empty argument and selected the command after it (Live check G and S6), so `["", "get", "--help"]` selected `get` and is refused now;
- a command that is not a plain word, for example kubectl's hidden completion commands `__complete` and `__completeNoDesc`: kubectl answered `__complete get` with the completions of `get` and exited 0 (kubectl v1.36.0 and v1.36.1, design Live check S5), and the old scan let the call through. The tool's description names remediation commands, and no caller in this repository makes a completion call;
- an argument containing `$` or a backtick: the shell can expand an expression that contains either, and the guard refuses any argument that contains either, whether or not the shell would expand it there (no in-repo caller passes one);
- an argument that is not a string: the runner turned one after the command into an empty argument, and one before the command made the old scan throw a TypeError.

**Non-goals:**
- An allowlist of commands (the issue's other route). It would stop currently working calls: the issue's own example list (`get`, `describe`, `logs`, `top`, ...) has no `delete`, which the knowledge-base cancel path uses (`src/core/knowledge-ingestion-job.ts:1058`), and the tool's description names `scale`, `rollout restart`, `label` and `annotate` as intended uses. Other commands that give a shell or run code (`attach`, `debug`, `run`, `config set-credentials --exec-command`, `apply` of a pod) therefore stay allowed as they are today (the guard's other checks still apply to them); that gap is recorded in a follow-up issue (#670), not decided here. The guard does not see a command that kubectl takes from a name defined outside the arguments either, such as a kuberc alias, which was observed to resolve with kubectl v1.36.0 and v1.36.1 (design, Live check S4).
- Changing `escapeShellArg` or `executeKubectl` (running kubectl without a shell). It is the root cause of the second route, but it changes the runner that every kubectl tool uses, so it is a separate change with its own review; open issue #657 (severity high, priority p2) asks for it. When it lands, the `$` and backtick refusal can be dropped.
- Who may call the plugin (#619, open pull request #650).

## Capabilities

### New Capabilities

- `kubectl-exec-command-guard`: how `kubectl_exec_command` decides which kubectl command a call names, which four commands it refuses, and which calls it refuses because that cannot be decided safely.

### Modified Capabilities

None.

## Impact

- Code: `packages/agentic-tools/src/tools/kubectl-exec.ts` (the guard and its comment) and one new pure module beside it for the argument reading.
- Tests: a new unit test file in the plugin package, `packages/agentic-tools/tests/unit/kubectl-exec.test.ts`; the integration file `tests/integration/tools/plugin.test.ts` gains a case that calls the tool in the plugin pod.
- Docs: a changelog fragment; the new capability spec; and one sentence of `docs/ai-engine/setup/deployment.md` (the RBAC section, "What is not granted"), which listed `exec` among the `kubectl_exec_command` calls that fail with `Forbidden` and now says that the tool itself refuses a call in which it reads one of `exec`, `port-forward`, `proxy` and `cp` as the command (task 6.1). No other document describes the denylist (searched: `git grep` for `denylist`, `blockedCommands` and `port-forward` finds it only in the code and in the archived design of `cancel-kb-work-when-caller-moves-on`, which is history).
- Interfaces: none. MCP tool schemas, REST paths and response shapes, the plugin tool's input schema and the `/execute` request and response shapes are untouched.
- Operations: none. No RBAC, chart or image change.
