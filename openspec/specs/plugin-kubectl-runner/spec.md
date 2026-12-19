# plugin-kubectl-runner Specification

## Purpose

How the plugin starts kubectl for its tools: which process it starts, which arguments that process receives, and what a caller can rely on about the result of a call. Created by change `run-plugin-kubectl-without-a-shell` (GitHub issue #657); that change's `design.md` is now under `openspec/changes/archive/2026-12-15-run-plugin-kubectl-without-a-shell/`.

## Requirements

### Requirement: kubectl is started directly, with each argument as one argument
The plugin SHALL run a kubectl call of its tools by starting the `kubectl` executable itself as a child process, and SHALL NOT start a shell for it. The arguments the process receives SHALL be, in order, the `--kubeconfig`, `--context` and `--namespace` pairs that the call's configuration sets, and then the arguments of the tool call, each as one argument with its characters unchanged.

#### Scenario: A command substitution, a backtick pair or a variable reference is one literal argument
- **WHEN** an argument of a `kubectl_logs` call (`resource`, `namespace` or one of `args`), of a `kubectl_get_resource_json` call (`resource` or `namespace`) or of a `kubectl_apply` call (`namespace`) is `$(touch <file>)`, a backtick pair around `touch <file>`, `$HOME` or `\$(touch <file>)`
- **THEN** kubectl receives that text as one argument, unchanged, and `<file>` is not created

#### Scenario: Shell operators, quotes, a newline and a backslash are literal
- **WHEN** an argument of those calls is `a;touch <file>`, `a&&touch <file>`, `a|touch <file>`, or holds a newline, a single quote, a double quote or a backslash
- **THEN** kubectl receives it as one argument, unchanged, and `<file>` is not created

#### Scenario: kubectl_exec_command starts kubectl with the arguments its guard accepts
- **WHEN** `kubectl_exec_command` is called with arguments that the guard does not refuse and that hold `;`, `&&`, `|`, a newline, a quote or a backslash
- **THEN** kubectl receives each argument as one argument, unchanged, and a `<file>` named in an argument by `touch` is not created
- **AND** a call in which an argument holds `$` or a backtick is still refused by the guard before kubectl is started, as before this change

#### Scenario: A manifest on standard input is written as it is
- **WHEN** `kubectl_apply` is called with a manifest that holds `$(touch <file>)`
- **THEN** kubectl's standard input holds the manifest as written, and `<file>` is not created

#### Scenario: The configuration pairs come first
- **WHEN** the runner is given a kubeconfig, a context and a namespace and the arguments `get pods`
- **THEN** kubectl receives `--kubeconfig <kubeconfig> --context <context> --namespace <namespace> get pods`, in that order

### Requirement: An argument that is not a string reaches kubectl as an empty argument
When an element of the argument list is not a string, the runner SHALL pass an empty argument in its place, as before this change, and SHALL NOT convert the value to text.

#### Scenario: A number, null or an object is an empty argument
- **WHEN** the runner is given `get`, then a number, `null` or an object, then `pods`
- **THEN** kubectl receives `get`, an empty argument and `pods`

### Requirement: The runner keeps its timeout, output limit, standard input and failure handling
The runner SHALL keep the behaviour it had before this change in these respects: the timeout of 30,000 ms unless the call sets one, the output limit of 100 MB for a call without standard input, the writing of a non-empty standard input followed by its end, the trimming of standard output, the treatment of standard error (text that holds `Warning` or `No resources found` is ignored, other text fails the call) and the failure of a call whose process exits non-zero.

#### Scenario: Output is returned trimmed
- **WHEN** kubectl exits 0 and prints text with surrounding whitespace
- **THEN** the call returns the text with the whitespace removed

#### Scenario: Ignorable standard error does not fail the call
- **WHEN** kubectl exits 0 and its standard error holds `Warning` or `No resources found`
- **THEN** the call returns its standard output

#### Scenario: Other standard error fails the call
- **WHEN** kubectl exits 0 and writes other text to standard error
- **THEN** the call fails with an error that starts with `kubectl command failed: ` followed by that text

#### Scenario: A non-zero exit fails the call
- **WHEN** kubectl exits with a non-zero code
- **THEN** the call fails; for a call with standard input the error is `kubectl command failed: ` followed by the standard error, or by the standard output when the standard error is empty; for a call without standard input the error text starts with `Command failed: kubectl`, the arguments joined by single spaces and a new line, and then holds the standard error

#### Scenario: A call that runs too long fails
- **WHEN** kubectl is still running when the timeout ends
- **THEN** the call fails

#### Scenario: Standard input is written and closed
- **WHEN** a call has a non-empty standard input
- **THEN** kubectl's standard input holds that text and then ends

### Requirement: A call that cannot start kubectl fails with a reason
When the runner cannot start the kubectl process, the call SHALL fail and report why.

#### Scenario: An argument that holds a NUL byte starts no process
- **WHEN** an argument holds a NUL byte
- **THEN** the call fails and no kubectl process is started

#### Scenario: A kubectl executable that cannot be found
- **WHEN** the `kubectl` executable is not found on the PATH of the plugin process
- **THEN** a call without standard input fails with `kubectl binary not found. Please install kubectl and ensure it's in your PATH.` and a call with standard input fails with an error that names `kubectl` and `ENOENT`
