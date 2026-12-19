## RENAMED Requirements

- FROM: `### Requirement: Only the cluster name and the five host ports differ in the Kind configuration`
- TO: `### Requirement: Only the cluster name and the two host ports differ in the Kind configuration`

## MODIFIED Requirements

### Requirement: The cluster identity comes from settings whose defaults are today's values
The integration tooling SHALL take the cluster name from `NLP_MS_TEST_CLUSTER` (default `nlp-ms-test`), the kubeconfig path from `NLP_MS_TEST_KUBECONFIG`, and the two host ports from `NLP_MS_TEST_INGRESS_PORT` (default 8180) and `NLP_MS_TEST_HTTPS_PORT` (8443). The tooling SHALL NOT read any other host port setting. The ingress URL the runner and the tests use SHALL be `http://nlp-ms.127.0.0.1.nip.io:<ingress port>`. The two app images SHALL be named `<name>:test` and `<name>-agentic-tools:test`, and no two accepted cluster names SHALL give the same image tag (a cluster name therefore SHALL NOT end with `-agentic-tools`: see the requirement on invalid settings).

#### Scenario: No setting is present
- **WHEN** no `NLP_MS_TEST_*` setting is in the environment
- **THEN** the name is `nlp-ms-test`, the kubeconfig is `./kubeconfig-test.yaml`, the ports are 8180 and 8443, the ingress URL is `http://nlp-ms.127.0.0.1.nip.io:8180`, and the images are `nlp-ms-test:test` and `nlp-ms-test-agentic-tools:test`

#### Scenario: Name and ports are overridden
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-584` and `NLP_MS_TEST_INGRESS_PORT=18180` are set
- **THEN** the name is `nlp-ms-584`, the ingress URL is `http://nlp-ms.127.0.0.1.nip.io:18180`, the images are `nlp-ms-584:test` and `nlp-ms-584-agentic-tools:test`, and the ports not set keep their defaults

#### Scenario: A URL already in the environment does not win
- **WHEN** `MCP_URL` is already set in the caller's environment to another address
- **THEN** the runner still uses the ingress URL derived from `NLP_MS_TEST_INGRESS_PORT`

#### Scenario: A setting of a port that is no longer mapped is not read
- **WHEN** `NLP_MS_TEST_API_PORT`, `NLP_MS_TEST_JAEGER_PORT` or `NLP_MS_TEST_OTLP_PORT` is in the environment, with any value
- **THEN** the identity, the printed lines and the pasted-command hints are the same as without it, and nothing is refused because of it

### Requirement: Only the cluster name and the two host ports differ in the Kind configuration
The Kind configuration produced for a run SHALL differ from the committed `kind-test.yaml` only in its `name:` line and in the two `hostPort:` lines. The committed file SHALL map the container ports 80 and 443 to host ports and no other container port, so that the test cluster reserves no host port with nothing listening behind it. The container ports and every other line SHALL be unchanged, and the result SHALL be written under `./tmp/<name>/` so that two clusters never share the file. It SHALL NOT be written through a symbolic link, at the file or at its directory, because such a link could lead to the kubeconfig of another cluster; a link there SHALL stop the run before it deletes the cluster.

#### Scenario: Ports are overridden
- **WHEN** `NLP_MS_TEST_INGRESS_PORT=18180` and `NLP_MS_TEST_HTTPS_PORT=18443` are set
- **THEN** the host ports of the 80 and 443 container ports are 18180 and 18443, every container port is unchanged, and the Kind configuration is written to `./tmp/<name>/kind-test.yaml`

#### Scenario: A Kind configuration path that is a link is refused
- **WHEN** `./tmp/nlp-ms-615/kind-test.yaml` is a symbolic link to `../nlp-ms-584/kubeconfig-test.yaml` (or to a file that does not exist), or the directory `./tmp/nlp-ms-test` of the default cluster is a link to another cluster's directory, and a fresh run renders the Kind configuration
- **THEN** the renderer writes nothing, the run stops with a message that names the link before it deletes any cluster, and the kubeconfig of `nlp-ms-584` keeps its content (the run log and, when the run builds, the image builds come before the renderer and may already have been written)

#### Scenario: A local Jaeger does not stop the test cluster
- **WHEN** another process holds the host ports 16686 and 4318 (or 3100) and a fresh run creates the cluster
- **THEN** the Kind configuration asks for none of them, because it has no mapping for the container ports 3000, 16686 or 4318

### Requirement: Invalid settings are refused before anything is changed
The tooling SHALL accept a cluster name of 1 to 50 characters made of lowercase letters, digits and hyphens, starting and ending with a letter or digit, and not ending with `-agentic-tools` (the cluster `x` has the image `x-agentic-tools:test`, which would also be the main image of a cluster named `x-agentic-tools`, so two runs on one Docker daemon would retag and remove each other's image). It SHALL refuse the names `sessions`, `debug-ai` and `gitlab-export`: a cluster that is not the default keeps its kubeconfig and its Kind configuration in `./tmp/<name>/`, and the runner deletes the files of `./tmp/sessions/` and `./tmp/debug-ai/` once the cluster is up (and `scripts/export-to-gitlab.sh` those of `./tmp/gitlab-export/` before every build), so a cluster with one of those names would lose both files, the first two in the middle of its own run. A name that only contains one of them, such as `nlp-ms-sessions`, SHALL be accepted. It SHALL accept a host port only as a whole number from 1 to 65535 written in decimal digits without a sign or a leading zero, and SHALL refuse the two ports having the same value. A refused setting SHALL produce a message that names the setting and the rule, a non-zero exit status, no `kind`, `docker`, `kubectl` or `helm` command and no file written.

#### Scenario: Unusable cluster name
- **WHEN** `NLP_MS_TEST_CLUSTER` is `My_Cluster`, `-x`, `x-` or a name of 51 characters
- **THEN** the run is refused with a message naming `NLP_MS_TEST_CLUSTER`, and nothing is created or deleted

#### Scenario: A cluster name whose image would be another cluster's image
- **WHEN** `NLP_MS_TEST_CLUSTER` is `nlp-ms-584-agentic-tools` (or `nlp-ms-test-agentic-tools`, or any other name ending with `-agentic-tools`)
- **THEN** the run is refused with a message naming `NLP_MS_TEST_CLUSTER` and `-agentic-tools`, nothing is created or deleted, and the cluster `nlp-ms-584` keeps `nlp-ms-584:test` and `nlp-ms-584-agentic-tools:test` to itself

#### Scenario: A cluster name that a cleanup would wipe
- **WHEN** `NLP_MS_TEST_CLUSTER` is `sessions`, `debug-ai` or `gitlab-export`
- **THEN** the tooling refuses the setting with a message naming `NLP_MS_TEST_CLUSTER`, the three names and the reason (scripts delete the files in `./tmp/<that name>/`), and creates, writes and deletes nothing, whether it is the runner, the teardown script or the local server script that read it
- **AND** a name that only contains one of them, such as `nlp-ms-sessions`, is accepted, and its kubeconfig and its Kind configuration survive the runner's step that removes old files from `./tmp/sessions/` and `./tmp/debug-ai/`

#### Scenario: Unusable port
- **WHEN** a port setting is `0`, `65536`, `80a`, `080`, `+80` or empty text
- **THEN** the run is refused with a message naming that setting

#### Scenario: Two ports collide
- **WHEN** `NLP_MS_TEST_INGRESS_PORT` and `NLP_MS_TEST_HTTPS_PORT` are both `9000`
- **THEN** the run is refused with a message naming both settings
