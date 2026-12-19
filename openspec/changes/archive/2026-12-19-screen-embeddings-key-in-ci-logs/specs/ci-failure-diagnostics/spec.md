## MODIFIED Requirements

### Requirement: Every file of the artifact is checked for CI credentials before it is published
The capture SHALL check every file it writes for upload (the pod log, the metadata record and the captured error text) for the value of each real credential variable the runner receives from the CI job (`AI_PROVIDER_KEY`, `OPENAI_API_KEY`, `NLP_MS_GIT_TOKEN`, `GHCR_TOKEN` and `EMBEDDINGS_API_KEY`; `NLP_MS_GIT_TOKEN` and `GHCR_TOKEN` carry the submodule token), comparing each distinct value once (a variable that a test step of the workflow fills from a CI secret SHALL be one of them), without printing any value and without passing a value as a command argument. A file in which any value is found SHALL be removed instead of uploaded, and a file whose check cannot be completed (the checking command fails or is stopped) SHALL be treated the same way, so that no file reaches the upload unchecked; when the check cannot run at all, no file SHALL be published. The capture SHALL say how many files were withheld in a fixed status line. A variable that is unset, empty or shorter than 8 characters SHALL be skipped. The fixed test bearer token that the runner exports is a documented fixture, not a credential, and is out of this check. Before the capture is relied on, the same check SHALL be run once against every file of a real artifact captured from a CI run.

#### Scenario: A credential value appears in the pod log
- **WHEN** the captured pod log contains the value of the AI provider key
- **THEN** the log file is removed, the status line says one file was withheld because it contained a credential value, no value is printed, and the artifact holds the other files

#### Scenario: A credential value appears in the error text or the metadata
- **WHEN** the value of `NLP_MS_GIT_TOKEN` appears in the captured `kubectl` error text or in the metadata record
- **THEN** that file is removed, the status line says so without printing the value, and the pod log is still uploaded if it holds no value

#### Scenario: The two token aliases share a value
- **WHEN** `NLP_MS_GIT_TOKEN` and `GHCR_TOKEN` hold the same value and it appears in a captured file
- **THEN** the file is withheld once, and the value is neither printed nor visible in any command's arguments

#### Scenario: The check itself fails
- **WHEN** the command that checks a file for credential values fails while that file holds the value of `AI_PROVIDER_KEY`
- **THEN** that file is not published, the status line counts it as withheld, the value is not printed, and the run's exit status is unchanged

#### Scenario: Unusable values
- **WHEN** a credential variable is unset, empty, or shorter than 8 characters, or a value starts with `-`
- **THEN** an unset, empty or short variable is skipped and does not withhold any file, and a value that starts with `-` is still found in a file that contains it

#### Scenario: A real captured artifact is scanned once
- **WHEN** every file of an artifact captured from a CI run is checked for the value of each of the five variables
- **THEN** none appears, and the capture is not relied on until that is true

#### Scenario: The embeddings key appears in a captured file
- **WHEN** `OPENAI_API_KEY` is empty, the run embeds with `EMBEDDINGS_API_KEY`, and a captured file contains its value
- **THEN** that file is removed, the status line says one file was withheld, and the value is not printed

#### Scenario: A test step gains a credential the check does not know
- **WHEN** the workflow fills a variable of a test step from a CI secret and the capture does not check that variable
- **THEN** a unit test fails and names the variable

### Requirement: A failed integration run also leaves the logs of the knowledge-ingest Job pods as a CI artifact
When an `integration-test` matrix job's initial test run fails, the job SHALL also upload, as a
workflow artifact named `kb-ingest-job-logs-<matrix entry>-attempt-<run attempt>`, the log of every
knowledge-ingest Job pod the cluster still has at the moment the failure was handled (the pods
labelled `component=knowledge-ingestion` in namespace `nlp-ms`), each line with its pod name and
its timestamp, together with a metadata record listing each pod with its Job and phase and the
number of log lines captured, and with any error text the capture itself met. The metadata record
SHALL say that a Job and its pod are deleted `ttlSecondsAfterFinished` after the Job finishes, 300
seconds by default and the value the runner deploys (10800 seconds) in a cluster the runner
deployed, so ingests that finished earlier are not included, and SHALL say so when no pod was
found. Every file SHALL be checked for the CI credential values exactly as the requirement "Every
file of the artifact is checked for CI credentials before it is published" states for the pod-log
artifact, with the same check. The capture SHALL print to the runner's output only one fixed status
line with no log text, SHALL give up on any call to the cluster after 60 seconds, SHALL NOT change
the run's exit status, and the upload SHALL NOT fail the job; a failed upload SHALL be visible as a
warning. The artifact SHALL be kept 7 days. A job whose initial run passed SHALL upload no such
artifact.

#### Scenario: Two overlapping ingests ran shortly before the failure
- **WHEN** a test run fails less than 300 seconds after two knowledge-ingest Jobs finished
- **THEN** the artifact holds both Jobs' pod logs with their pod names and timestamps, and the
  metadata record lists both pods with their Jobs and phases

#### Scenario: An ingest finished long before the failure in the test cluster
- **WHEN** a test run in a cluster the runner deployed fails an hour after a knowledge-ingest Job finished
- **THEN** the artifact holds that Job's pod log, and the metadata record names both retentions

#### Scenario: No ingest Job pod is left
- **WHEN** a test run fails and no pod matches `component=knowledge-ingestion`
- **THEN** the artifact holds a metadata record that says no pod was found, the status line says
  nothing was captured, and the run's verdict is unchanged

#### Scenario: A credential value in an ingest Job's log
- **WHEN** a captured ingest Job log contains the value of one of the five CI credential variables
- **THEN** the log file is withheld, the status line says one file was withheld because it held a
  credential value, no value is printed, and the other files are uploaded

#### Scenario: Log text that looks like a transient AI failure
- **WHEN** an ingest Job's log contains `API error:`
- **THEN** that text is in the artifact only, not in the runner's output, and the rerun decision
  is unchanged
