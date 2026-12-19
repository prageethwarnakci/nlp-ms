# kubectl-plugin-caller-arguments Specification

## Purpose
Defines which caller-supplied arguments the `kubectl_logs` and `kubectl_get_resource_json` tools of the agentic-tools plugin accept, so that a caller cannot redirect kubectl or have it read a file of the plugin's pod through them. `kubectl_exec_command` has its own capability, `kubectl-exec-command-guard`. Created by change `restrict-kubectl-plugin-flags` (GitHub #707).

## Requirements

### Requirement: kubectl_logs takes no flag but --tail
The `kubectl_logs` plugin tool SHALL run kubectl only when `args` is absent or an array of strings in which every flag is `--tail`, the one flag the app itself passes. A flag SHALL be read as kubectl reads it (`--tail 5`, `--tail=5`), `--tail` taking the next argument as its value whatever it is. A `--` that is not that value, `--tail` as the last argument, and an element that is not a string SHALL be refused. An argument that is not a flag passes (kubectl takes it for a container name). A refusal SHALL name the position and never repeat a value.

#### Scenario: A flag that redirects kubectl is refused
- **WHEN** `args` is `["--server=http://127.0.0.1:8099"]`, `["--kubeconfig=/x"]` or `["-s", "http://x"]`
- **THEN** each call is refused and kubectl is not run

#### Scenario: A log flag the app does not pass is refused
- **WHEN** `args` is `["--previous"]`, `["--since", "5m"]` or `["-c", "app"]`
- **THEN** each call is refused and kubectl is not run

#### Scenario: The app's flag is run
- **WHEN** `args` is `["--tail=200"]`, `["--tail", "5"]` or `["app", "--tail=5"]`
- **THEN** each call is passed to the runner with `logs <resource> -n <namespace>` and then exactly those arguments

### Requirement: A resource is not a flag
The `kubectl_logs` and `kubectl_get_resource_json` plugin tools SHALL refuse, without running kubectl, a `resource` that is not a string or that starts with `-`.

#### Scenario: A resource that is a flag is refused
- **WHEN** the `resource` of either tool is `--server=http://127.0.0.1:8099`, `-ojsonpath-file=/x` or `-A`
- **THEN** the call is refused with `Invalid resource parameter` and kubectl is not run

#### Scenario: A resource name is run
- **WHEN** the `resource` is `my-pod` or `deployment/my-app`
- **THEN** the call is passed to the runner with that resource as one argument
