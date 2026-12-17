## Why

On `main` at `eb357a63`, `tests/integration/infrastructure/teardown-cluster.sh:67-74` looks for a Docker container named exactly `qdrant-test` (`docker ps -a --format "table {{.Names}}" | grep -q "^qdrant-test$"`) and force-removes it with `docker rm -f qdrant-test`. It runs on every teardown: `npm run test:integration:teardown` (`package.json:19`), the `tester` agent's cleanup after a passing run (`.claude/agents/tester.md:40`) and the command the runner prints after a failure (`tests/unit/ci/cluster-identity-runner-steps.test.ts:263` pins that hint). It runs whatever the cluster name: GitHub #615 made the script act on one cluster named by `NLP_MS_TEST_CLUSTER` and left this block as it was (its design, `:99`, calls it "a legacy line with its own follow-up issue, #654"), so a teardown of `nlp-ms-584` removes the container too.

The block is legacy. It was added by PRD 111 (`65112417`, 2025-10-01, #131) and the runner started that container with `docker run -d -p 6335:6333 --name qdrant-test ...` from `b4adec10` (2025-10-05, #141). `13008d57` (2025-11-26, #235) removed both runner lines. The runner now deploys Qdrant as a Deployment and a Service in the Kind cluster (`run-integration-tests.sh:1864-1918`, waited for at `:2031-2035`), and the teardown block stayed. Since then no script of the integration tests starts a Docker container with that name, and no file of the repository gives one that name by default. `grep -rn qdrant-test` outside `node_modules` finds, besides the block, its unit test, the integration guide, one changelog fragment and the OpenSpec change of #615, only the workflow file name `build-qdrant-test-image.yml`, the pod `sc-qdrant-test-db-interaction` that the Qdrant subchart's `helm test` creates (a Kubernetes pod: `tests/unit/helm/pod-security-context.test.ts:277`), and closed PRDs and archived changes. The one Docker definition of a Qdrant container, `docker-compose-nlp-ms.yaml:40`, names it `${QDRANT_NAME:-qdrant}`: the default is `qdrant`, and a developer who sets `QDRANT_NAME=qdrant-test` gets a container of the name the block looks for.

So the only container the block can find is one that somebody else started, from this or another project (Docker is shared by every project on the machine), and a teardown of a test cluster that has nothing to do with it force-removes it.

## What Changes

- `tests/integration/infrastructure/teardown-cluster.sh`: delete lines 67-75 (the comment, the `if` on `docker ps -a`, `docker rm -f qdrant-test`, the two messages and the blank line after them). No other line of the script changes.
- `tests/unit/ci/cluster-identity-teardown.test.ts`, written first (RED): the describe block that pinned the removal now pins its absence (a stubbed `docker` whose `ps -a` lists `qdrant-test`; no `docker rm`, no call that names it, and a teardown that still ends with its closing message and prints nothing about Qdrant), and the two lists of calls drop the `docker ps -a` that the script no longer makes. No new file and no new helper.
- Text that said the teardown removes the container: three places in `docs/dev/integration-testing-guide.md` (the paragraph on another cluster's steps, the sentence under the recorded run and the list of what the settings do not do) and the recorded transcript above them, which printed `ℹ️  Qdrant test container does not exist`; the sentence about it in `changelog.d/615-test-cluster-identity-one-setting.misc.md`; the header of the unit test; and the scenario "Teardown of another cluster names nothing of the default cluster" in the delta spec of the #615 change, which is not archived yet, so its text becomes the main spec's when it is.
- `changelog.d/654-teardown-leaves-qdrant-test-container.bugfix.md`.
- Not breaking: no MCP tool schema, REST shape or other published contract changes. A container named `qdrant-test` left behind by the runner of before 2025-11-26 is no longer removed by the teardown: `docker rm -f qdrant-test` removes it by hand, and the fragment says so.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

No requirement changes, so the change sets `skip_specs: true`: this removes a stale step from test infrastructure. The one normative sentence that lists the step is a scenario of the #615 change's delta spec, which no main spec holds yet, so a delta here would have nothing to modify; design D3 says how it is corrected instead.

## Impact

- `tests/integration/infrastructure/teardown-cluster.sh` (9 lines deleted), `tests/unit/ci/cluster-identity-teardown.test.ts`, `docs/dev/integration-testing-guide.md`, `changelog.d/615-test-cluster-identity-one-setting.misc.md` and `changelog.d/654-teardown-leaves-qdrant-test-container.bugfix.md` (new); in the #615 change, one scenario of `specs/integration-test-cluster-identity/spec.md`.
- Runtime: none. Nothing the product runs reads the script. A teardown now runs one `docker` listing fewer (`docker ps -a`) and removes no container of its own.
- Not covered: `run-integration-tests.sh` and the other lines of `teardown-cluster.sh` (GitHub #656's guard against deleting a cluster in use, which other work changes now; #672, #681, #653, #669 and #673 are filed follow-ups of #615), and no cluster is created, deleted or reused: the stubbed unit test is the proof.
