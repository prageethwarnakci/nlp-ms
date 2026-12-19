## MODIFIED Requirements

### Requirement: An argument that holds `$` or a backtick is refused
The tool SHALL refuse, without running kubectl, a call in which any argument, in any position, holds `$` or a backtick, whether or not an expansion follows (a literal `$` is refused too). The arguments are checked from the first to the last, each for being a string and then for `$` or a backtick, before the command is read, so the refusal is for the first argument that fails one of the two checks. The refusal of an argument that holds `$` or a backtick SHALL be an unsuccessful tool result whose `error` is `Argument <position> holds '$' or a backtick` and whose `message` names the argument's position and the character (`'$'` or `a backtick`) and gives the reason for the refusal in the words of the statement below. The `message` SHALL NOT say that a shell can expand the argument.

> The tool refuses an argument that holds `$` or a backtick as a precaution (defence in depth), by the owner's decision of 2026-12-15 (GitHub issue #677). Since GitHub issue #657 the runner starts kubectl itself, with an argument list: no shell sits between the plugin and kubectl, so a shell does not read an argument before kubectl receives it. The refusal does not ask whether an expansion would follow: it refuses the characters, so a literal `$` or backtick in an argument, for example in a Go template with `$variables`, is refused too and cannot be sent through this tool.

(The refusal was added for GitHub issue #645, when the runner gave the arguments to `sh -c`.)

#### Scenario: A command substitution in the position of the command, or anywhere, is refused
- **WHEN** an argument is `$(echo exec)` or `` `echo exec` `` in the position of the command, or `x=$(echo exec)` anywhere
- **THEN** the call is refused and kubectl is not run

#### Scenario: An argument that expands to nothing is refused before it can shift a flag's value
- **WHEN** the arguments are `--namespace $@ get exec <pod> -- sh`
- **THEN** the call is refused with `Argument 1 holds '$' or a backtick` and kubectl is not run, before the command is read

#### Scenario: A second kubectl inside an argument of an otherwise allowed call is refused
- **WHEN** the arguments are `get pods -l $(kubectl exec <pod> -- id)`
- **THEN** the call is refused and kubectl is not run

#### Scenario: A literal `$` is refused too
- **WHEN** the arguments are `get pods -o jsonpath={$.items}`
- **THEN** the call is refused with `Argument 3 holds '$' or a backtick` and kubectl is not run

#### Scenario: An argument that is not a string, before one that holds `$`, is refused first
- **WHEN** the first argument is not a string (for example the number `5`) and the second is `$x`
- **THEN** the call is refused with `Argument 0 is not a string` and kubectl is not run

#### Scenario: The message gives the reason the refusal is kept and names no shell expansion
- **WHEN** a call is refused because an argument holds `$` or a backtick
- **THEN** the `message` starts with `kubectl_exec_command did not run kubectl: argument <position> holds '$'` (or `a backtick`) and goes on with the statement above
- **AND** it does not say that a shell can expand the argument
