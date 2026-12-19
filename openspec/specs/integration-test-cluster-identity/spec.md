# integration-test-cluster-identity Specification

## Purpose
The integration test cluster has one identity (its name, kubeconfig, host ports, ingress URL and app image tags) that is set in one place, so a developer or an agent can run the integration runner beside another Kind cluster or another run on the same machine. With nothing set, the identity is the one the integration tooling used before this capability (the defaults below), so that CI and existing habits stay as they were. The scenarios of a fresh run and of the teardown script assume that no other run is using the cluster: since GitHub issue #656 both refuse while one is (`tests/integration/infrastructure/cluster-users.sh`).

## Requirements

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

### Requirement: A non-default cluster has its own kubeconfig with the file name the tests look for
When `NLP_MS_TEST_CLUSTER` is not the default and `NLP_MS_TEST_KUBECONFIG` is not set, the kubeconfig SHALL be `./tmp/<name>/kubeconfig-test.yaml`. For the default cluster it SHALL stay `./kubeconfig-test.yaml`. A kubeconfig set through `NLP_MS_TEST_KUBECONFIG` SHALL have the file name `kubeconfig-test.yaml`, because seven integration tests and helpers assert that the kubeconfig path contains that name and `tests/integration/helpers/http-client.ts` chooses the ingress URL by it; an empty `NLP_MS_TEST_KUBECONFIG` counts as not set. The kubeconfig of a cluster, set or derived, SHALL also belong to it (next requirement). The test processes SHALL use the same kubeconfig and the same ingress URL as the runner that started them.

#### Scenario: Derived kubeconfig for another name
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-584` is set and `NLP_MS_TEST_KUBECONFIG` is not
- **THEN** the kubeconfig is `./tmp/nlp-ms-584/kubeconfig-test.yaml`, and the settings give no other cluster's kubeconfig file to be written or replaced (the caller's own `KUBECONFIG` is outside the settings: see the last requirement)

#### Scenario: A kubeconfig with another file name is refused
- **WHEN** `NLP_MS_TEST_KUBECONFIG=./tmp/other/my-kubeconfig.yaml` is set
- **THEN** the tooling refuses the setting and says the file name must be `kubeconfig-test.yaml`

#### Scenario: The tests follow the runner
- **WHEN** the runner starts the tests for the cluster `nlp-ms-584`
- **THEN** the test processes read the kubeconfig `./tmp/nlp-ms-584/kubeconfig-test.yaml` and send their requests to the ingress URL of that cluster, and the checks that the kubeconfig is the test kubeconfig pass

### Requirement: The kubeconfig of a cluster belongs to it, whether it is set or derived
The kubeconfig that the tooling uses for a cluster SHALL be that cluster's own, because a run writes it and the cleanup after it, like the teardown script, tries to remove it when it finds it: the settings SHALL NOT give a run the kubeconfig file of another cluster, however the setting came to be what it is (a variable left over in a shell included). Two things are checked, both when the settings are read:

- **Whose file it is.** A kubeconfig set through `NLP_MS_TEST_KUBECONFIG` SHALL be the file that would be derived (`./kubeconfig-test.yaml` for the default cluster, else `./tmp/<name>/kubeconfig-test.yaml`), or a file inside the cluster's directory `./tmp/<name>/` at any depth (for the default cluster, `./tmp/nlp-ms-test/`), where `./` is the directory the tooling runs in or the repository root (the same for the runner). Any other value SHALL be refused: another cluster's kubeconfig, the default cluster's `./kubeconfig-test.yaml` for another cluster, and a file of a `./tmp` directory that a script cleans out. The path SHALL be written without a `..` part, and SHALL be compared as written, once `.` parts and doubled slashes are dropped, against the directory name followed by a slash, so that the cluster `nlp-ms-615` does not own `./tmp/nlp-ms-615-b/`.
- **Where a link leads.** Every kubeconfig inside `./tmp/<name>/` SHALL get the same check whether it is set or derived, so that a derived path that a script exports and a child reads again as a setting gets the same verdict from both: where the directory of the file exists, it SHALL resolve through symbolic links to a place inside the cluster's directory (a link at `./tmp/<name>` itself leads out however safe its target looks, and a link that leads nowhere cannot be followed, so both are refused), and the file SHALL NOT itself be a symbolic link. What does not exist yet is accepted, so a fresh run is, and so is a `./tmp` that is itself a link to another place.

The default cluster's own file `./kubeconfig-test.yaml` is the one exception to the check of links: it is today's file, and it SHALL be accepted as it is, absent, a regular file or a symbolic link (a developer may keep it as a link to the kubeconfig of a shared cluster), derived or set, so that the default stays what it was before this change. The cleanup after a passing run and the teardown script look for the file with `[ -f ]` and run `rm` on what they find: for a link to an existing file that removes the link and not the file it leads to, and a link that leads nowhere is not found and stays. Both run under `set -e`, so an `rm` that fails (for a permission or a read-only file system) ends them at that point.

A refusal SHALL name `NLP_MS_TEST_KUBECONFIG`, `NLP_MS_TEST_CLUSTER` and the value (for a derived value, also that the setting is not set and what can be done), SHALL come when the settings are read, and SHALL leave nothing created, written or removed, whether the runner, the teardown script or the local server script read them. The guarantee is the one this check can give when the settings are read: a hard link that someone made inside the cluster's directory to the file of another cluster, a link made after the settings were read, and where a link at the default cluster's own file leads, are not seen and are outside it; a path written in another case on a case-insensitive file system is compared as written, so it is refused and not taken for the cluster's own.

#### Scenario: Another cluster's kubeconfig is refused
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-615` and `NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-584/kubeconfig-test.yaml` are set, or that file is given to the default cluster (`NLP_MS_TEST_CLUSTER` not set)
- **THEN** the tooling refuses the settings with a message naming both settings and the value, and writes, merges into or removes nothing, whether it is the runner, the teardown script or the local server script that read them

#### Scenario: Another cluster may not take the default kubeconfig
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-584` and `NLP_MS_TEST_KUBECONFIG=./kubeconfig-test.yaml` are both set (also written as `kubeconfig-test.yaml`, as the absolute path of that file in the directory the tooling runs in or in the repository root, or with `.` parts or doubled slashes, such as `.//kubeconfig-test.yaml`)
- **THEN** the tooling refuses the settings as in the scenario above

#### Scenario: A directory that only starts with the cluster's name is another directory
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-615` and `NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-615-b/kubeconfig-test.yaml` are set
- **THEN** the tooling refuses the settings as above, because `./tmp/nlp-ms-615-b/` is not inside `./tmp/nlp-ms-615/`

#### Scenario: A .. part is refused
- **WHEN** `NLP_MS_TEST_KUBECONFIG` is `./tmp/nlp-ms-615/../nlp-ms-584/kubeconfig-test.yaml` (or any other path with a `..` part, even one whose text stays inside the cluster's directory)
- **THEN** the tooling refuses the setting with a message naming `NLP_MS_TEST_KUBECONFIG` and the `..` part

#### Scenario: A cluster keeps its own kubeconfig
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-615` and `NLP_MS_TEST_KUBECONFIG` is `./tmp/nlp-ms-615/kubeconfig-test.yaml` (written with or without `./`, as an absolute path, or in the repository root), or `./tmp/nlp-ms-615/a/b/kubeconfig-test.yaml`
- **THEN** the settings are accepted and the kubeconfig is the one given

#### Scenario: The default cluster keeps its own kubeconfig
- **WHEN** `NLP_MS_TEST_CLUSTER` is not set (or is `nlp-ms-test`) and `NLP_MS_TEST_KUBECONFIG` is `./kubeconfig-test.yaml`, `kubeconfig-test.yaml`, the absolute path of that file, or a file inside `./tmp/nlp-ms-test/`
- **THEN** the settings are accepted and the kubeconfig is the one given, whereas a file in `./tmp/sessions/`, `./tmp/debug-ai/`, `./tmp/gitlab-export/`, `./tmp/` itself or another cluster's directory is refused

#### Scenario: The default cluster's own file may be a link, as it could before this change
- **WHEN** `NLP_MS_TEST_CLUSTER` is not set, `NLP_MS_TEST_KUBECONFIG` is not set or is `./kubeconfig-test.yaml`, and `./kubeconfig-test.yaml` is absent, a regular file, a symbolic link to the kubeconfig of a shared cluster kept elsewhere, or a symbolic link that leads nowhere
- **THEN** the settings are accepted and the kubeconfig is `./kubeconfig-test.yaml`, and nothing is created, written or removed by reading them
- **AND**, when the link leads to an existing file, the teardown script and the cleanup after a passing run find it with their `-f` test and run `rm` on it, which, when it succeeds, removes the link and leaves the file it leads to (a link that leads nowhere is not found by that test and stays)

#### Scenario: A link in place of the cluster's own directory is refused, whether the kubeconfig is set or derived
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-615` is set, `./tmp/nlp-ms-615` is a symbolic link to `nlp-ms-584`, and `NLP_MS_TEST_KUBECONFIG` is not set (so the kubeconfig is derived) or is `./tmp/nlp-ms-615/kubeconfig-test.yaml`
- **THEN** the tooling refuses the settings with a message naming `NLP_MS_TEST_KUBECONFIG`, `NLP_MS_TEST_CLUSTER`, the path, the directory the link leads to and the directory it must lie in (and for the derived path, that the setting is not set and what to do), whether it is the runner (in every mode), the teardown script or the local server script that read them
- **AND** the kubeconfig of the cluster `nlp-ms-584` is neither written nor removed

#### Scenario: A link at the kubeconfig file itself is refused, whether it is set or derived
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-615` is set, `./tmp/nlp-ms-615/kubeconfig-test.yaml` is a symbolic link (to `../nlp-ms-584/kubeconfig-test.yaml`, or to nothing), and `NLP_MS_TEST_KUBECONFIG` is not set or is `./tmp/nlp-ms-615/kubeconfig-test.yaml`
- **THEN** the tooling refuses the settings as in the scenario above, with a message that the file must not be a symbolic link

#### Scenario: A link that leads out of the cluster's directory below it is refused
- **WHEN** `NLP_MS_TEST_KUBECONFIG` is `./tmp/nlp-ms-615/link/kubeconfig-test.yaml` and `./tmp/nlp-ms-615/link` is a symbolic link to `../nlp-ms-584` (the same when a directory that does not exist yet follows the link, or when `link` leads to `../..`, the directory of the default kubeconfig)
- **THEN** the tooling refuses the setting, and the message names the directory the link leads to and the directory it must lie in

#### Scenario: A link that leads nowhere cannot be checked, and is refused
- **WHEN** `./tmp/nlp-ms-615`, or `./tmp` itself, is a symbolic link to a directory that does not exist, so that a run would create the directory at the target of the link, perhaps in another cluster's directory, and the kubeconfig is derived or set to the derived path
- **THEN** the tooling refuses the settings with a message that the path cannot be checked, naming `NLP_MS_TEST_KUBECONFIG` and `NLP_MS_TEST_CLUSTER`

#### Scenario: A link that stays inside the cluster's directory is accepted
- **WHEN** `NLP_MS_TEST_KUBECONFIG` is `./tmp/nlp-ms-615/safe/kubeconfig-test.yaml` and `./tmp/nlp-ms-615/safe` is a link to `real`, a directory in `./tmp/nlp-ms-615/`, or `./tmp` itself is a link to a directory elsewhere
- **THEN** the settings are accepted

#### Scenario: A fresh run, where nothing of the cluster exists yet, is accepted
- **WHEN** `NLP_MS_TEST_CLUSTER=nlp-ms-615` is set, `NLP_MS_TEST_KUBECONFIG` is not set or is `./tmp/nlp-ms-615/kubeconfig-test.yaml`, and `./tmp/nlp-ms-615` does not exist yet (with `./tmp` absent, present, or a link to another place), or it exists and is empty, or it holds a regular file of that name, or the files of another cluster lie beside it
- **THEN** the settings are accepted, the kubeconfig is `./tmp/nlp-ms-615/kubeconfig-test.yaml`, and reading them creates nothing

#### Scenario: A derived path that a parent exports is judged the same by a child
- **WHEN** a script has read the settings for `nlp-ms-615`, and a child process reads the exported `NLP_MS_TEST_CLUSTER` and `NLP_MS_TEST_KUBECONFIG` (the derived path, now a setting) from the same directory
- **THEN** the child accepts what the parent accepted, and prints the same identity, and where the parent refuses the derived path because of a link, a child given that path as a setting refuses it too

### Requirement: Defaults reproduce today's identity values
With no `NLP_MS_TEST_*` setting, the Kind configuration handed to `kind create cluster` SHALL have the bytes of the committed `tests/integration/infrastructure/kind-test.yaml` (it is the rendered copy at `./tmp/nlp-ms-test/kind-test.yaml`, not the committed file by its path), the cluster name, the kubeconfig path, the ports, the ingress URL and the image tags the runner uses SHALL equal the values it used before this change, and the texts of `--check-cluster` and of the re-run and teardown hints SHALL be unchanged, so that CI should not change. What is new for the default identity is the rendered copy, the identity line (see the requirement on inspecting the identity) and the `--print-cluster-identity` flag.

#### Scenario: The default Kind configuration is the committed file
- **WHEN** the Kind configuration is produced with no setting present
- **THEN** its bytes (including the absent final newline) equal those of `kind-test.yaml`

#### Scenario: The default health check text is unchanged
- **WHEN** `--check-cluster` runs with no setting present and `kind` reports no cluster
- **THEN** it prints `No cluster named 'nlp-ms-test' found` and returns non-zero, as before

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

### Requirement: Every consumer of the identity uses the same one
The runner on its fresh path and on `--skip-cluster`, the `--check-cluster` mode, the teardown script and the local server script SHALL take the cluster name, kubeconfig, ports and URL from the settings above. Cluster operations (`kind create`, `export`, `get nodes`, `load`, `delete`) SHALL name the cluster from the settings, and `kubectl` and `helm` SHALL use the kubeconfig from the settings.

#### Scenario: Teardown of another cluster names nothing of the default cluster
- **WHEN** the teardown script runs with `NLP_MS_TEST_CLUSTER=nlp-ms-584`
- **THEN** it takes these steps in this order: `kind delete` of the cluster `nlp-ms-584` if `kind get clusters` lists it; `rm` of the kubeconfig the settings give (which is its own) if its `-f` test finds it; `rm -f` of the rendered Kind configuration and `rmdir` of its directory (which does nothing when the directory is not empty); and `docker rmi -f` of each of `nlp-ms-584:test` and `nlp-ms-584-agentic-tools:test` if `docker images` lists it
- **AND** it makes no `docker rm` call, whatever containers `docker ps -a` would list, so a container named `qdrant-test` is left alone (GitHub #654)
- **AND** a failed `kind delete` or `docker rmi` is reported and does not stop the script, while under `set -e` an `rm` that fails ends it at that point, so the steps after it are not reached
- **AND** none of its commands names the cluster `nlp-ms-test`, `./kubeconfig-test.yaml` or the images `nlp-ms-test:test` and `nlp-ms-test-agentic-tools:test`

#### Scenario: The health check names the cluster it checks
- **WHEN** `--check-cluster` runs with `NLP_MS_TEST_CLUSTER=nlp-ms-584` and `kind` lists no such cluster
- **THEN** it prints `No cluster named 'nlp-ms-584' found`, and its `kubectl` calls use `./tmp/nlp-ms-584/kubeconfig-test.yaml`

#### Scenario: A fresh run deletes only its own cluster
- **WHEN** a fresh run starts with `NLP_MS_TEST_CLUSTER=nlp-ms-584`
- **THEN** the cluster it deletes before creating is `nlp-ms-584` and no other cluster, and the cluster it creates is created with the host ports of the settings

### Requirement: The identity can be inspected without side effects
The runner SHALL offer `--print-cluster-identity`, which prints the name, kubeconfig, ports, ingress URL, image names and Kind configuration path as `KEY=value` lines and exits with status 0 without starting `kind`, `docker`, `kubectl` or `helm`, writing a file, or needing an AI provider key. With invalid settings it SHALL exit non-zero as above. Every run that goes on to build, create or delete SHALL print one line with the name, kubeconfig and ingress URL, after its environment gate and the start of its run log and before the image builds, the project build and any cluster operation; the read-only modes (`--print-cluster-identity`, `--check-cluster`, `--dry-run`, `--validate-env`) exit before it and print no such line, so their output stays as it was.

#### Scenario: Print the default identity
- **WHEN** `--print-cluster-identity` runs with no setting present
- **THEN** it prints the default values of the first requirement and exits 0

#### Scenario: Print an overridden identity
- **WHEN** `--print-cluster-identity` runs with `NLP_MS_TEST_CLUSTER=nlp-ms-584` and `NLP_MS_TEST_INGRESS_PORT=18180`
- **THEN** it prints the derived name, kubeconfig, URL and images of the second scenario of the first requirement and exits 0

### Requirement: The commands the runner suggests act on the same cluster
The re-run and teardown commands that the runner and the teardown script print for a person to paste SHALL begin with the `NLP_MS_TEST_*` settings of that run that differ from the defaults, and SHALL be the plain command, as before, when the run used the defaults. A pasted command then acts on the cluster of the run it came from, and not on the default cluster because its settings were left out.

#### Scenario: Hints of a run with another name
- **WHEN** a run with `NLP_MS_TEST_CLUSTER=nlp-ms-584` and `NLP_MS_TEST_INGRESS_PORT=18180` ends and prints how to re-run fast or how to clean up
- **THEN** those commands start with `NLP_MS_TEST_CLUSTER=nlp-ms-584 NLP_MS_TEST_INGRESS_PORT=18180`, and a default run prints them without any setting, byte for byte as before

### Requirement: A run with another name does not touch the default cluster through the settings
A run, a teardown or a health check whose cluster name is not `nlp-ms-test` SHALL NOT create, delete, load images into, export a kubeconfig for or remove the images of the cluster named `nlp-ms-test`, and SHALL NOT be given the file `./kubeconfig-test.yaml` to write or remove by any `NLP_MS_TEST_*` setting. This holds for every `NLP_MS_TEST_*` setting the library accepts: the kubeconfig of a run of another name, set or derived, is accepted only inside its cluster's own directory, with every symbolic link on its path followed (see the requirement on the kubeconfig of a cluster), so the file `./kubeconfig-test.yaml` is not the one a run of another name writes or removes through those settings, except through a link that the tooling cannot see (a hard link made on purpose, or a link made after the settings were read). The caller's own `KUBECONFIG` is not one of those settings: the runner's `kind delete cluster --name <name>` before a fresh create, like the fallbacks of the same call in the teardown script and in the cleanup, passes no `--kubeconfig`, so `kind` works on the file that variable names, as it did before this change (GitHub #672).

#### Scenario: Another unit holds the default cluster
- **WHEN** a cluster named `nlp-ms-test` is running and a run starts with `NLP_MS_TEST_CLUSTER=nlp-ms-584` and other host ports
- **THEN** the cluster `nlp-ms-test` keeps running and its images are unchanged, the settings do not give its kubeconfig file to the new run (that file can still change if the caller's own `KUBECONFIG` names it, if a hard link made on purpose or a link made after the settings were read leads to it), and the new cluster is created beside it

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
