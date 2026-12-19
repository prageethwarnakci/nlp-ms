## Why

On `main` at `cc27279b`, both CI log captures check each file for four credential values before it can be uploaded
(`tests/integration/infrastructure/run-integration-tests.sh:636,818`). The two test steps of the `integration-test` job
also pass `EMBEDDINGS_API_KEY` from a CI secret (`.github/workflows/ci.yml`, added for the CI mirror, #570), and the check
does not look for it. With `OPENAI_API_KEY` empty, the runner puts that key into the test cluster, where the server and the
ingest Jobs send it with every embeddings request, so an error that repeats it would be published with the log.

Found while doing the checks of GitHub issue #514 on a local failing run with made-up credential values.

In the CI mirror the secret holds the same token as `AI_PROVIDER_KEY` (`docs/dev/ci-mirror.md`), and the mirror uploads
neither artifact, so nothing has been published because of this gap.

## What Changes

- Both captures also check for the value of `EMBEDDINGS_API_KEY`.
- A unit test fails when a test step takes a variable from a CI secret that a capture does not check.

Not changed: which artifacts are uploaded, and the rule that the CI mirror uploads none of them.

The scenario "A real captured artifact is scanned once" said "the change is not merged until that is true": the gate of the
change that added the capture, which has merged. It now says the capture is not relied on until then, as the requirement's own
text does. That text still asks for an artifact captured from a CI run; no run uploads one today, so #514 stays open for it.

## Capabilities

### Modified Capabilities

- `ci-failure-diagnostics`: the credential check covers `EMBEDDINGS_API_KEY`.

## Impact

`tests/integration/infrastructure/run-integration-tests.sh`, unit tests under `tests/unit/ci/`, `docs/troubleshooting.md`.
