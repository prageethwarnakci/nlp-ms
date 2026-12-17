# kubectl-exec-command-guard Specification

## Purpose

Defines how the `kubectl_exec_command` tool of the agentic-tools plugin decides which kubectl command a call names, that it runs only `get` and `delete` (GitHub issue #670) with only the flags the app itself passes (GitHub issue #707, change `restrict-kubectl-plugin-flags`), and which calls it refuses because no command can be read. Created by change `fix-kubectl-exec-denylist-flag-bypass` (GitHub issue #645); the `design.md` that the requirements cite is that change's, now under `openspec/changes/archive/2026-12-15-fix-kubectl-exec-denylist-flag-bypass/`, except `design.md E8`, which is in `openspec/changes/archive/2026-12-16-restrict-kubectl-exec-command-to-get-and-delete/`.

## Requirements

### Requirement: Only get and delete are run, wherever the tool reads the command
The `kubectl_exec_command` plugin tool SHALL run kubectl only for a call whose command is `get` or `delete`, and SHALL refuse, without running kubectl, a call whose command is any other plain word. The command is the first argument that is not a flag and not the value of a flag. It is compared with `get` and `delete` as given, letter for letter, never after lower-casing, so `GET` is refused. A name that a kuberc file gives to a command is a word other than `get` and `delete` and is refused with the rest. `-n`/`--namespace` before the command consumes the next argument as its value, whatever word it is, or carries the value after `=` or attached. Arguments after the command SHALL NOT be read as the command. The tool SHALL check every argument first, left to right, for being a string and for holding neither `$` nor a backtick, and SHALL read the command only when every argument passes. A refusal for the command SHALL be an unsuccessful tool result whose `error` is `Command '<command>' is not allowed` and whose `message` is `kubectl_exec_command runs only these commands: get, delete`.

#### Scenario: A command that is neither get nor delete is refused
- **WHEN** the arguments are `config view`, `apply -f -`, `run x --image=busybox -- sh`, `attach x`, `debug x --image=busybox`, `plugin list`, `kuberc set` or `auth whoami`
- **THEN** each call is refused with `Command '<command>' is not allowed` for its own command and kubectl is not run

#### Scenario: The edit of an object is refused whatever the stdin holds
- **WHEN** the arguments are `edit pod/p1 -n nlp-ms --validate=false` and the `stdin` is text that the image's editor would take as a command
- **THEN** the call is refused with `Command 'edit' is not allowed` and kubectl is not run

#### Scenario: The commands the tool's description used to name are refused
- **WHEN** the arguments are `scale deployment/x --replicas=3`, `rollout restart deployment/x`, `label pods x a=b`, `annotate pods x a=b`, `describe pods`, `logs x` or `version`
- **THEN** each call is refused with `Command '<command>' is not allowed` and kubectl is not run

#### Scenario: A value-taking flag in front of the command does not hide it
- **WHEN** the arguments are `-n default exec <pod> -- sh`, `--namespace default exec <pod> -- sh`, `--namespace=default exec <pod> -- sh` or `-ndefault exec <pod> -- sh`
- **THEN** the call is refused with `Command 'exec' is not allowed` and kubectl is not run
- **AND** `--context x exec <pod>` and `-s https://k.example exec <pod>` are refused for the flag

#### Scenario: The other three commands are refused behind a flag too
- **WHEN** the arguments are `-n default port-forward <pod> 8080:80`, `-n default proxy` or `-n default cp <pod>:/a /b`
- **THEN** each call is refused with `Command 'port-forward'`, `Command 'proxy'` and `Command 'cp'` in turn, and kubectl is not run

#### Scenario: Letter case does not change the answer
- **WHEN** the arguments are `EXEC <pod> -- sh` or `-n default Exec <pod> -- sh`
- **THEN** the call is refused, with the word as written, and kubectl is not run

#### Scenario: A command in another letter case is not get or delete
- **WHEN** the arguments are `GET pods` or `Delete job/x`
- **THEN** each call is refused with the word as written and kubectl is not run

#### Scenario: A word that a kuberc file may define as a command is refused
- **WHEN** the arguments are `ex <pod> -- sh`
- **THEN** the call is refused with `Command 'ex' is not allowed` and kubectl is not run

#### Scenario: A flag that takes no value consumes nothing
- **WHEN** the arguments are `--insecure-skip-tls-verify exec <pod> -- sh`
- **THEN** the call is refused for the flag and kubectl is not run

#### Scenario: get and delete are run
- **WHEN** the arguments are `get pods -n default`, `-n default get pods` or `delete job/x -n default --ignore-not-found=true --wait=false`
- **THEN** each call is passed to the runner with exactly those arguments

#### Scenario: A name after an allowed command is not a command
- **WHEN** the arguments are `get pod exec -n default` or `delete pod proxy`
- **THEN** the call is passed to the runner with exactly those arguments

#### Scenario: A refused word that is a flag's value is a value, not a command
- **WHEN** the arguments are `-n exec get pods`, `--namespace port-forward get pods`, `--namespace=exec get pods` or `-nexec get pods`
- **THEN** the call is passed to the runner with exactly those arguments
- **AND** `-n exec exec <pod> -- sh` is refused with `Command 'exec' is not allowed`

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

### Requirement: A call that passes every check is passed to the runner
The tool SHALL pass to the runner (`executeKubectl`), with exactly the given arguments, every call whose command is `get` or `delete`, whose arguments are strings that hold neither `$` nor a backtick, and whose flags are all on the lists. The four call shapes the ingestion job runner uses (the status poll, the lookup of the succeeded pod, the pod diagnostics and the Job cancel) SHALL pass unchanged.

#### Scenario: The runner's own calls pass
- **WHEN** the arguments are `get job/<name> -n <namespace> -o jsonpath={.status.conditions[?(@.status=="True")].type}`, `get pods -n <namespace> -l job-name=<name> --field-selector=status.phase=Succeeded -o jsonpath={.items[*].metadata.name}`, `get pods -n <namespace> -l job-name=<name> -o jsonpath={range .items[*]}{.metadata.name}{"="}{.status.phase}{" "}{end}` or `delete job/<name> -n <namespace> --ignore-not-found=true --wait=false`
- **THEN** each call is passed to the runner with exactly those arguments

#### Scenario: The tested calls with known global flags before the command are passed to the runner
- **WHEN** the arguments are `-n default get pods`, `--namespace default get pods`, `--namespace=default get pods` or `-ndefault get pods`
- **THEN** each call is passed to the runner with exactly those arguments
- **AND** `--context x --request-timeout=5s get pods` and `--insecure-skip-tls-verify get pods` are refused

### Requirement: Only the listed flags are run, before the command and after it
`kubectl_exec_command` SHALL run kubectl only for a call whose every flag is on its lists, and SHALL refuse any other flag without running kubectl. Before the command the list is `-n`/`--namespace`. After the command it is `-n`/`--namespace`, `-o`/`--output` with the value `json`, `yaml`, `name`, `wide` or one that starts with `jsonpath=`, `-l`/`--selector`, `--field-selector`, `--ignore-not-found` and `--wait`: the flags the app itself passes. A flag SHALL be read as kubectl reads it (`--name value`, `--name=value`, `-x value`, `-xvalue`, `-x=value`): a flag that takes a value takes the next argument whatever it is, and a flag that takes none does not. A name is compared as given (`--field_selector` is refused). A `--` that is not a flag's value and a flag that needs a value and is last SHALL be refused. A refusal SHALL name the position, say what the tool allows, and never repeat a value.

#### Scenario: A format that reads a file is refused in every spelling
- **WHEN** the arguments hold `-o jsonpath-file=x`, `-ojsonpath-file=x`, `-o=templatefile=x`, `--output go-template-file=x` or `--output=custom-columns-file=x`
- **THEN** each call is refused and kubectl is not run

#### Scenario: A flag that changes where kubectl connects, or as whom, is refused
- **WHEN** the arguments hold `--server x`, `--server=x`, `-s x`, `--kubeconfig=x`, `--token=x` or `--as x`, before the command or after it
- **THEN** each call is refused and kubectl is not run

#### Scenario: A flag of the command is refused in front of it
- **WHEN** the arguments are `--wait get exec <pod>`, `--ignore-not-found delete job/x` or `-o json get pods`
- **THEN** each call is refused and kubectl is not run

#### Scenario: A file, a URL and the stdin of the call are not read
- **WHEN** the arguments are `delete -f -`, `delete -f /etc/passwd`, `delete -f https://x` or `get -k /x`
- **THEN** each call is refused and kubectl is not run

### Requirement: A call in which no command can be read is refused
The tool SHALL refuse, without running kubectl, a call that names no command, a `--`, an empty argument or a `-` in the place of the command, a command that is not a plain word, and an argument that is not a string. A plain word is made of ASCII letters, digits and `-` and starts with a letter (`[A-Za-z][A-Za-z0-9-]*`), tested on the argument as given. A help flag is a flag that is not on the lists and is refused as one, wherever it stands.

#### Scenario: No command
- **WHEN** the arguments are `-n default`
- **THEN** the call is refused and kubectl is not run

#### Scenario: A command that is not a plain word is refused
- **WHEN** the arguments are `__complete pods`, `get;exec pods`, `Kubectl pods` or `- get pods`
- **THEN** each call is refused as a command that could not be determined

#### Scenario: An argument that is not a string is refused
- **WHEN** the arguments are `get pods 5` or `1 exec`
- **THEN** each call is refused with a result that names the argument's position, not with an exception

#### Scenario: A help flag is refused
- **WHEN** the arguments are `--help`, `get pods -h` or `--help get exec --help=false`
- **THEN** each call is refused and kubectl is not run
