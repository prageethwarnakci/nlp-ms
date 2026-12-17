## Why

`kubectl_exec_command` refuses a call in which an argument holds `$` or a backtick. Its refusal message, and the requirement that describes it, give a reason that is no longer true: they say that the shell that runs kubectl can expand such an argument. Since GitHub issue #657 (PR #682) the runner starts kubectl with an argument list and no shell. GitHub issue #677 asked the owner whether to keep, narrow or drop the refusal. The owner decided on 2026-12-15 (recorded on #677) to keep it as a precaution (defence in depth) and to reword the texts that blame a shell. A message that names a shell that is not there tells a caller, and the next maintainer, something false about why a call was refused.

## What Changes

- The `message` of the refusal states the kept reason (the canonical statement of design.md) instead of the sentence about the shell. The `error` (`Argument <position> holds '$' or a backtick`), `success: false` and the way the message names the argument stay as they are.
- The header comment of `packages/agentic-tools/src/tools/kubectl-guard.ts` and one comment in `packages/agentic-tools/src/tools/kubectl-exec.ts` say the same, and no longer say that the refusal waits for a decision.
- The requirement "An argument that holds `$` or a backtick is refused" of `kubectl-exec-command-guard` is restated whole, with the kept reason and with the refusal's message as part of what it asks for. It also says in which order the arguments are checked (each from the first, for being a string and then for `$` or a backtick), so that the `error` it names is claimed only for the first argument that fails a check: a call whose earlier argument is not a string gets `Argument <position> is not a string`. The guard and its unit test ("checks every argument, left to right, before it reads the command") already behave so, and the living spec does not say it.
- The assertions of `packages/agentic-tools/tests/unit/kubectl-exec.test.ts` that compare the message text compare the new text. No input moves between refused and allowed.
- A changelog fragment (`misc`). Two sentences of the fragments of #645 and #657 that say the question is open, or that the message names a shell, say what is now true.
- Not changed: which calls are refused or allowed, the order of the checks, the four refused commands, the runner (`base.ts`), the tool's input schema and description, and every other plugin tool.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `kubectl-exec-command-guard`: the requirement "An argument that holds `$` or a backtick is refused" is restated with the reason it is kept for, and the refusal's `message` states that reason. The calls it refuses are the same.

## Impact

- Code: the `message` that `expandingArgument` returns (its reason is now one constant, `DOLLAR_BACKTICK_REASON`), and comments in `kubectl-guard.ts` and `kubectl-exec.ts`. No branch of the guard changes (design.md, D5).
- Callers: the `message` of a refusal for `$` or a backtick has new words. A caller that matches its `error` is not affected; one that matched the old `message` text is. Not breaking by this repository's rule: no MCP tool schema, REST path or response shape, or plugin input schema changes.
- Tests: the unit group "an argument that holds $ or a backtick is refused". No integration row names the text of this refusal, so no cluster run is needed.
- Not in scope: #678, #670, #674, #671 and #619.
