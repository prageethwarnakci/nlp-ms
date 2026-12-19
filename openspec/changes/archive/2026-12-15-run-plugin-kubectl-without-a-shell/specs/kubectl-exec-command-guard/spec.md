## MODIFIED Requirements

### Requirement: An argument that holds `$` or a backtick is refused
The tool SHALL refuse, without running kubectl, a call in which any argument, in any position, holds `$` or a backtick, whether or not an expansion follows (a literal `$` is refused too). The refusal SHALL be an unsuccessful tool result that names the argument's position and the character. (Note, GitHub issue #657: the requirement was written for a runner that ran kubectl through `sh -c` and wrapped an argument with a special character in double quotes, inside which the shell can expand `$(...)`, `${...}`, `$NAME` and backticks. The runner no longer starts a shell, as the change `run-plugin-kubectl-without-a-shell` records; what the requirement asks for is unchanged, and whether to keep it is GitHub issue #677.)

#### Scenario: A command substitution in the position of the command, or anywhere, is refused
- **WHEN** an argument is `$(echo exec)` or `` `echo exec` `` in the position of the command, or `x=$(echo exec)` anywhere
- **THEN** the call is refused and kubectl is not run

#### Scenario: An argument that expands to nothing is refused before it can shift a flag's value
- **WHEN** the arguments are `--namespace $@ get exec <pod> -- sh`
- **THEN** the call is refused, where a guard that read the arguments alone would have seen the command `get`

#### Scenario: A second kubectl inside an argument of an otherwise allowed call is refused
- **WHEN** the arguments are `get pods -l $(kubectl exec <pod> -- id)`
- **THEN** the call is refused and kubectl is not run
