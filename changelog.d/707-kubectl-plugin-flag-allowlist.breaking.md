## The Kubectl Plugin Tools Take Only the Flags the Server Passes (#707)

The kubectl tools of the `agentic-tools` plugin passed caller strings to kubectl, which reads one that starts with `-` as a flag. `get -o jsonpath-file=<path>` answered with the text of a file of the plugin pod, the ServiceAccount token among them, `--server` sent kubectl to the server the argument named, and `--kubeconfig`, `--token` and `--as` changed who it connected as.

- `kubectl_exec_command` takes only `-n`/`--namespace`, `-o`/`--output` (`json`, `yaml`, `name`, `wide` or `jsonpath=<template>`), `-l`/`--selector`, `--field-selector`, `--ignore-not-found` and `--wait`. Before the command only `-n`/`--namespace` may stand. Every other flag, a `--` and a call that names no command are refused without running kubectl.
- `kubectl_logs` takes no flag in `args` but `--tail`. A container is chosen by giving its name as an argument.
- `kubectl_logs` and `kubectl_get_resource_json` refuse a `resource` that starts with `-`.

**Breaking for a caller outside this repository.** `--previous`, `--since` and `-c` of `kubectl_logs`, `-f` (so no call reads the `stdin` of `kubectl_exec_command` any more), `-A`, `--help`, `--show-labels`, `-w`, `--sort-by`, `--all`, `--force`, `--grace-period`, `--timestamps`, `-p`, the output formats `go-template` and `custom-columns` and every other flag not listed above are refused now. The calls the server makes pass unchanged. The input schemas of the tools are unchanged.
