## RENAMED Requirements
- FROM: `### Requirement: The four refused commands are refused wherever the tool reads the command`
- TO: `### Requirement: Only get and delete are run, wherever the tool reads the command`

## MODIFIED Requirements

### Requirement: Only get and delete are run, wherever the tool reads the command
The `kubectl_exec_command` plugin tool SHALL run kubectl only for a call whose command is `get` or `delete`, and SHALL refuse, without running kubectl, a call whose command is any other plain word: among them `exec`, `port-forward`, `proxy` and `cp`, which the tool refused by name before GitHub issue #670, and `config`, `edit`, `run`, `attach`, `debug`, `apply`, `plugin`, `kuberc`, `auth`, `describe`, `logs`, `scale`, `rollout`, `label` and `annotate`. The command is the first argument after kubectl's known global flags, as the tool reads it, and it is compared with `get` and `delete` as given, letter for letter, never after lower-casing: kubectl compares a command's name that way, so `GET` is refused. A name that a kuberc file gives to a command is a word other than `get` and `delete` and is refused with the rest (observed with kubectl v1.36.0: an alias named `get` or `delete` did not replace the built-in command, design.md E8). A global flag that takes a value consumes the next argument as that value, whatever word it is (`-n default`, `-s <url>`, `--namespace default`, `--context x`), or carries the value after `=` (`--namespace=default`, `-n=default`, `-ndefault`), and a global flag that takes no value (`--insecure-skip-tls-verify`) consumes nothing. Arguments after the command SHALL NOT be read as the command, so an object named `exec`, `cp` or `proxy` after an allowed command does not cause a refusal. The tool SHALL check every argument first, left to right, for being a string and for holding neither `$` nor a backtick (the requirements "A call whose command cannot be determined is refused" and "An argument that holds `$` or a backtick is refused" below), and SHALL read the command only when every argument passes; a call with an argument that those checks refuse gets that refusal whatever its command is. A refusal for the command SHALL be an unsuccessful tool result whose `error` is `Command '<command>' is not allowed`, with the word as the caller wrote it, and whose `message` is `kubectl_exec_command runs only these commands: get, delete`. This requirement does not read the flags after the command (GitHub issue #707).

#### Scenario: A command that is neither get nor delete is refused
- **WHEN** the arguments are `config set-credentials x --exec-command=/bin/sh --exec-api-version=client.authentication.k8s.io/v1`, `config set-cluster x --server=https://example.invalid`, `config use-context x`, `run x --image=busybox -- sh`, `attach x`, `debug x --image=busybox`, `apply -f -`, `plugin list`, `kuberc set --section aliases --name x --command get`, `auth whoami`, `-n default config view` or `edit pod/p1 -n nlp-ms --validate=false`
- **THEN** each call is refused with `Command '<command>' is not allowed` for its own command (`config`, `run`, `attach`, `debug`, `apply`, `plugin`, `kuberc`, `auth`, `edit`) and kubectl is not run

#### Scenario: The edit of an object is refused whatever the stdin holds
- **WHEN** the arguments are `edit pod/p1 -n nlp-ms --validate=false` and the `stdin` is text that the image's editor would take as a command
- **THEN** the call is refused with `Command 'edit' is not allowed` and kubectl is not run

#### Scenario: The commands the tool's description used to name are refused
- **WHEN** the arguments are `scale deployment/x --replicas=3 -n default`, `rollout restart deployment/x`, `label pods x a=b`, `annotate pods x a=b`, `describe pods`, `logs x` or `version`
- **THEN** each call is refused with `Command '<command>' is not allowed` and kubectl is not run

#### Scenario: A value-taking flag in front of the command does not hide it
- **WHEN** the arguments are `-n default exec <pod> -- sh`, `--namespace default exec <pod> -- sh`, `--namespace=default exec <pod> -- sh`, `--context x exec <pod> -- sh`, `-s https://k.example exec <pod> -- sh` or `-ndefault exec <pod> -- sh`
- **THEN** the call is refused with `Command 'exec' is not allowed` and kubectl is not run

#### Scenario: The other three commands are refused behind a flag too
- **WHEN** the arguments are `-n default port-forward <pod> 8080:80`, `--context x proxy` or `--kubeconfig /k/config cp <pod>:/a /b`
- **THEN** each call is refused with `Command 'port-forward'`, `Command 'proxy'` and `Command 'cp'` in turn, and kubectl is not run

#### Scenario: Letter case does not change the answer
- **WHEN** the arguments are `EXEC <pod> -- sh` or `-n default Exec <pod> -- sh`
- **THEN** the call is refused, with the word as written (`Command 'EXEC' is not allowed`, `Command 'Exec' is not allowed`), and kubectl is not run

#### Scenario: A command in another letter case is not get or delete
- **WHEN** the arguments are `GET pods` or `Delete job/x`
- **THEN** each call is refused with the word as written (`Command 'GET' is not allowed`, `Command 'Delete' is not allowed`) and kubectl is not run, because kubectl compares a command's name letter for letter

#### Scenario: A word that a kuberc file may define as a command is refused
- **WHEN** the arguments are `ex <pod> -- sh`, the word `ex` being the name that a kuberc alias gave to `exec`
- **THEN** the call is refused with `Command 'ex' is not allowed` and kubectl is not run

#### Scenario: A flag that takes no value consumes nothing
- **WHEN** the arguments are `--insecure-skip-tls-verify exec <pod> -- sh`
- **THEN** the call is refused, because `exec`, and not `<pod>`, is the command

#### Scenario: get and delete are run
- **WHEN** the arguments are `get pods -n default`, `-n default get pods` or `delete job/x -n default --ignore-not-found=true --wait=false`
- **THEN** each call is passed to the runner with exactly those arguments

#### Scenario: A name after an allowed command is not a command
- **WHEN** the arguments are `get pod exec -n default` or `delete pod proxy`
- **THEN** the call is not refused and is passed to the runner with exactly those arguments

#### Scenario: A refused word that is a flag's value is a value, not a command
- **WHEN** the arguments are `-n exec get pods`, `--namespace port-forward get pods`, `--namespace=exec get pods`, `--context cp get pods`, `-s proxy get pods` or `-nexec get pods`
- **THEN** the call is not refused and is passed to the runner with exactly those arguments, because the word is the value of the flag and the command is `get`
- **AND** a refused word right after the value is still the command: `-n exec exec <pod> -- sh` is refused with `Command 'exec' is not allowed`

### Requirement: A call whose command cannot be determined is refused
The tool SHALL refuse, without running kubectl, a call in which the command cannot be determined by the rule above: a flag before the command that is not one of the global flags the tool knows (it might take a value and hide the command; `--kuberc` is deliberately not one the tool knows, because `kubectl kuberc --help` shows how to create an alias for a command in a kuberc file, and the tool does not read such a file; a name that such a file gives to a command is a word other than `get` and `delete`, and the requirement "Only get and delete are run, wherever the tool reads the command" refuses it), a flag that needs a value and is the last argument, a `--` before the command, an empty argument before the command that is not the value of a flag, a help flag (`--help` or `-h`) written without a value that has an argument after it (design.md D2 and Live check S1 say why), a command that is not a plain word, and an argument that is not a string. A plain word is made of ASCII letters, digits and `-` and starts with a letter (`[A-Za-z][A-Za-z0-9-]*`), and the test SHALL be made on the argument as given, not after lower-casing it: the Kelvin sign U+212A lower-cases to the ASCII letter `k`, so a word spelled with it is not a plain word. For a word made only of ASCII characters the two readings give the same answer. The refusal SHALL be an unsuccessful tool result that says what was refused and that flags can be placed after the command. A call whose arguments all pass the checks above and are known global flags, each followed by its value where it takes one (for example `--help`, or `-n default --help`), has no command to find and SHALL pass, except that a help flag written without a value that has an argument after it is refused as above.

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

### Requirement: A call that passes every check is passed to the runner
The tool SHALL pass to the runner (`executeKubectl`), with exactly the given arguments, every call whose command is `get` or `delete` and whose arguments are strings that hold neither `$` nor a backtick and, before the command, only known global flags, each followed by its value where it takes one (a help flag written without a value is refused when an argument follows it, as above), and every call that names no command, as the requirement "A call whose command cannot be determined is refused" says. What the runner and kubectl then do with those arguments is not part of this requirement (design.md D4 and D5). The four call shapes the ingestion job runner uses (the status poll, the lookup of the succeeded pod, the pod diagnostics and the Job cancel) SHALL pass unchanged.

#### Scenario: The runner's own calls pass
- **WHEN** the arguments are `get job/<name> -n <namespace> -o jsonpath={.status.conditions[?(@.status=="True")].type}`, `get pods -n <namespace> -l job-name=<name> --field-selector=status.phase=Succeeded -o jsonpath={.items[*].metadata.name}`, `get pods -n <namespace> -l job-name=<name> -o jsonpath={range .items[*]}{.metadata.name}{"="}{.status.phase}{" "}{end}` or `delete job/<name> -n <namespace> --ignore-not-found=true --wait=false`
- **THEN** each call is passed to the runner with exactly those arguments

#### Scenario: The tested calls with known global flags before the command are passed to the runner
- **WHEN** the arguments are `-n default get pods`, `--namespace default get pods`, `--context x --request-timeout=5s get pods` or `--insecure-skip-tls-verify get pods`
- **THEN** each call is passed to the runner with exactly those arguments
