## ADDED Requirements

### Requirement: The four refused commands are refused wherever the tool reads the command
The `kubectl_exec_command` plugin tool SHALL refuse a call whose command is `exec`, `port-forward`, `proxy` or `cp`, compared without regard to letter case, and SHALL NOT run kubectl for it. The command is the first argument after kubectl's known global flags, as the tool reads it. This requirement does not reach a command that kubectl takes from a name defined outside the arguments, such as an alias in a kuberc file (design.md, Live check S4; GitHub issue #670). A global flag that takes a value consumes the next argument as that value, whatever word it is (`-n default`, `-s <url>`, `--namespace default`, `--context x`), or carries the value after `=` (`--namespace=default`, `-n=default`, `-ndefault`), and a global flag that takes no value (`--insecure-skip-tls-verify`) consumes nothing. Arguments after the command SHALL NOT be read as the command, so an object named `exec`, `cp` or `proxy` after an allowed command does not cause a refusal. The tool SHALL check every argument first, left to right, for being a string and for holding neither `$` nor a backtick (the requirements "A call whose command cannot be determined is refused" and "An argument that holds `$` or a backtick is refused" below), and SHALL read the command only when every argument passes; a call with an argument that those checks refuse gets that refusal whatever its command is. A refusal for the command SHALL be an unsuccessful tool result whose `error` is `Command '<command>' is not allowed` and whose message names the four commands.

#### Scenario: A value-taking flag in front of the command does not hide it
- **WHEN** the arguments are `-n default exec <pod> -- sh`, `--namespace default exec <pod> -- sh`, `--namespace=default exec <pod> -- sh`, `--context x exec <pod> -- sh`, `-s https://k.example exec <pod> -- sh` or `-ndefault exec <pod> -- sh`
- **THEN** the call is refused with `Command 'exec' is not allowed` and kubectl is not run

#### Scenario: The other three commands are refused behind a flag too
- **WHEN** the arguments are `-n default port-forward <pod> 8080:80`, `--context x proxy` or `--kubeconfig /k/config cp <pod>:/a /b`
- **THEN** each call is refused with `Command 'port-forward'`, `Command 'proxy'` and `Command 'cp'` in turn, and kubectl is not run

#### Scenario: Letter case does not change the answer
- **WHEN** the arguments are `EXEC <pod> -- sh` or `-n default Exec <pod> -- sh`
- **THEN** the call is refused

#### Scenario: A flag that takes no value consumes nothing
- **WHEN** the arguments are `--insecure-skip-tls-verify exec <pod> -- sh`
- **THEN** the call is refused, because `exec`, and not `<pod>`, is the command

#### Scenario: A name after an allowed command is not a command
- **WHEN** the arguments are `get pod exec -n default` or `describe pod proxy`
- **THEN** the call is not refused and is passed to the runner with exactly those arguments

#### Scenario: A refused word that is a flag's value is a value, not a command
- **WHEN** the arguments are `-n exec get pods`, `--namespace port-forward get pods`, `--namespace=exec get pods`, `--context cp get pods`, `-s proxy get pods` or `-nexec get pods`
- **THEN** the call is not refused and is passed to the runner with exactly those arguments, because the word is the value of the flag and the command is `get`
- **AND** a refused word right after the value is still the command: `-n exec exec <pod> -- sh` is refused with `Command 'exec' is not allowed`

### Requirement: A call whose command cannot be determined is refused
The tool SHALL refuse, without running kubectl, a call in which the command cannot be determined by the rule above: a flag before the command that is not one of the global flags the tool knows (it might take a value and hide the command; `--kuberc` is deliberately not one the tool knows, because `kubectl kuberc --help` shows how to create an alias for a command in a kuberc file, and the tool does not read such a file; the refusal of that flag does not stop an alias that a kuberc file at kubectl's default location defines), a flag that needs a value and is the last argument, a `--` before the command, an empty argument before the command that is not the value of a flag, a help flag (`--help` or `-h`) written without a value that has an argument after it (design.md D2 and Live check S1 say why), a command that is not a plain word, and an argument that is not a string. A plain word is made of ASCII letters, digits and `-` and starts with a letter (`[A-Za-z][A-Za-z0-9-]*`), and the test SHALL be made on the argument as given, not after lower-casing it: the Kelvin sign U+212A lower-cases to the ASCII letter `k`, so a word spelled with it is not a plain word. For a word made only of ASCII characters the two readings give the same answer. The refusal SHALL be an unsuccessful tool result that says what was refused and that flags can be placed after the command. A call whose arguments all pass the checks above and are known global flags, each followed by its value where it takes one (for example `--help`, or `-n default --help`), has no command to find and SHALL pass, except that a help flag written without a value that has an argument after it is refused as above.

#### Scenario: A leading `--` is refused
- **WHEN** the arguments are `-- exec <pod> -- sh`
- **THEN** the call is refused and kubectl is not run

#### Scenario: An unknown flag before the command is refused
- **WHEN** the arguments are `--not-a-kubectl-flag exec <pod> -- sh` or `--kuberc /tmp/rc get pods`
- **THEN** each call is refused, and the same flag placed after the command (`get pods --not-a-kubectl-flag`) is not examined by the guard

#### Scenario: A value-taking flag with no value, before any command, is refused
- **WHEN** the arguments are `-n` or `--namespace`
- **THEN** the call is refused because no command can be found; `get pods -n` is not refused by this rule, because the command `get` was found first and what follows it is not examined

#### Scenario: An empty argument before the command is refused
- **WHEN** the arguments are `"" exec <pod> -- sh` or `-n "" exec <pod> -- sh`
- **THEN** the first call is refused, and the second is refused with `Command 'exec' is not allowed` because the empty string is the value of `-n`

#### Scenario: A command that is not a plain word is refused
- **WHEN** the arguments are `1get pods`, `ge_t pods`, `get;exec pods`, `\u00e9 pods`, `\u212Aubectl pods` (JavaScript escapes for U+00E9 and for the Kelvin sign U+212A, which lower-cases to the ASCII `k`), `__complete pods` or `__completeNoDesc pods` (kubectl's hidden completion commands, which the original scan let through: design.md, Live check S5), each also behind `-n default`
- **THEN** each call is refused, without running kubectl, as a command that could not be determined because it is not a plain word

#### Scenario: An argument that is not a string is refused
- **WHEN** the arguments are `get pods 5` or `1 exec`
- **THEN** each call is refused with a result that names the argument's position, not with an exception

#### Scenario: A help flag with no value, with an argument after it, is refused
- **WHEN** the arguments are `--help get exec --help=false pod -- sh`, `-h get cp --help=false pod -- sh`, `-n default --help get exec --help=false`, `--help exec pod -- sh` or `--help get`
- **THEN** each call is refused as a command that could not be determined, the refusal names the help flag and its position, and kubectl is not run

#### Scenario: The tested calls with a help flag with no value as the last argument or after the command are not refused
- **WHEN** the arguments are `--help`, `-h`, `--insecure-skip-tls-verify -n default --help`, `get pods --help` or `-n default get pods -h`
- **THEN** each call is not refused and is passed to the runner with exactly those arguments
- **AND** `-n --help get pods` is not refused either, because the help flag is the value of `-n`

#### Scenario: A help flag with its value attached takes nothing
- **WHEN** the arguments are `--help=true exec pod -- sh` or `-n default --help=false cp pod:/a /b`
- **THEN** the first call is refused with `Command 'exec' is not allowed` and the second with `Command 'cp' is not allowed`, and kubectl is not run

#### Scenario: Only known flags and no command
- **WHEN** the arguments are `--help`
- **THEN** the call is not refused and is passed to the runner with `--help`

### Requirement: An argument that holds `$` or a backtick is refused
Because the plugin runs kubectl through `sh -c` and wraps an argument with a special character only in double quotes, inside which the shell can expand `$(...)`, `${...}`, `$NAME` and backticks, the tool SHALL refuse, without running kubectl, a call in which any argument, in any position, holds `$` or a backtick, whether or not an expansion follows (a literal `$` is refused too). The refusal SHALL be an unsuccessful tool result that names the argument's position and the character.

#### Scenario: A command substitution in the position of the command, or anywhere, is refused
- **WHEN** an argument is `$(echo exec)` or `` `echo exec` `` in the position of the command, or `x=$(echo exec)` anywhere
- **THEN** the call is refused and kubectl is not run

#### Scenario: An argument that expands to nothing is refused before it can shift a flag's value
- **WHEN** the arguments are `--namespace $@ get exec <pod> -- sh`
- **THEN** the call is refused, where a guard that read the arguments alone would have seen the command `get`

#### Scenario: A second kubectl inside an argument of an otherwise allowed call is refused
- **WHEN** the arguments are `get pods -l $(kubectl exec <pod> -- id)`
- **THEN** the call is refused and kubectl is not run

### Requirement: A call that passes every check is passed to the runner
The tool SHALL pass to the runner (`executeKubectl`), with exactly the given arguments, every call whose command is a plain word other than the four refused commands and whose arguments are strings that hold neither `$` nor a backtick and, before the command, only known global flags, each followed by its value where it takes one (a help flag written without a value is refused when an argument follows it, as above). What the runner and kubectl then do with those arguments is not part of this requirement (design.md D4 and D5). The four call shapes the ingestion job runner uses (the status poll, the lookup of the succeeded pod, the pod diagnostics and the Job cancel) SHALL pass unchanged.

#### Scenario: The runner's own calls pass
- **WHEN** the arguments are `get job/<name> -n <namespace> -o jsonpath={.status.conditions[?(@.status=="True")].type}`, `get pods -n <namespace> -l job-name=<name> --field-selector=status.phase=Succeeded -o jsonpath={.items[*].metadata.name}`, `get pods -n <namespace> -l job-name=<name> -o jsonpath={range .items[*]}{.metadata.name}{"="}{.status.phase}{" "}{end}` or `delete job/<name> -n <namespace> --ignore-not-found=true --wait=false`
- **THEN** each call is passed to the runner with exactly those arguments

#### Scenario: The tested calls with known global flags before the command are passed to the runner
- **WHEN** the arguments are `-n default get pods`, `--namespace default get pods`, `--context x --request-timeout=5s get pods` or `--insecure-skip-tls-verify get pods`
- **THEN** each call is passed to the runner with exactly those arguments
