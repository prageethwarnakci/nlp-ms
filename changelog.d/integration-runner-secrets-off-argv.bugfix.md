## Integration Test Runner Keeps Secrets Out of kubectl Arguments

`tests/integration/infrastructure/run-integration-tests.sh` created the test cluster's `nlp-ms-secrets` Secret with one `--from-literal=key=value` argument per entry, so the real `AI_PROVIDER_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, git token and embeddings key were in `kubectl`'s argv, readable with `ps` or `/proc/<pid>/cmdline` by other users of the CI runner or dev host while it ran.

The runner now passes the entries as `--from-env-file=<(...)` (a shell builtin `printf` into a pipe), the way `scripts/deploy-dev-complete.sh` does since #426, so no process has a secret value as an argument. The Secret holds the same keys and values as before. A value that `--from-env-file` would not store as it is (a line break, 64 KiB or more, invalid UTF-8) now stops the run before `kubectl` is called, with an error that names the key and never the value. Fixes #499.
