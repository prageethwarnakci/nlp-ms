## MODIFIED Requirements

### Requirement: A failed integration run leaves the retained nlp-ms pod log as a CI artifact
When an `integration-test` matrix job's initial test run fails, the job SHALL upload, as a workflow artifact named after the matrix entry and the workflow run attempt, all log output the cluster still retains for the nlp-ms server pod or pods at the moment the failure was handled and returns within the capture's time limit of 60 seconds per call, together with the log of every nlp-ms pod that a test replaced during the run, as saved under the requirement "A test that replaces the nlp-ms pod keeps the outgoing pod's log for the capture", in one file in the order the logs were saved, a metadata record listing each pod, its restart count and the number of log lines captured, and saying how many replaced-pod logs were kept and their line count, that no pod was replaced, or that they could not be kept, and with any error text the capture itself met. The replaced pods' log file SHALL be checked for the CI credential values with the same check as every other file of the artifact. These files, and only these, make up the artifact: the capture publishes only files it has screened, and the upload selects only the published file names, so an in-progress file, a leftover staging directory or an unrelated file elsewhere in the runner's working directory is never uploaded. Files that something other than the capture places in the directory the artifact is uploaded from are outside this requirement: the CI workspace is a fresh checkout, and anything able to write there already has the job's credentials in its environment. The log SHALL include the server log lines of every request the failing test made, as long as the pod has not been restarted or had its log rotated or evicted and the log call completes within the time limit, whatever the shard's size or the number of tests that ran after the failure. When the pod has restarted, the metadata record SHALL say that the output of earlier containers is not included. When the log call fails or runs past the time limit after returning some lines, the lines received SHALL be kept and the metadata record SHALL say that the log is incomplete and give the call's exit status. A job whose initial run passed SHALL upload no such artifact.

#### Scenario: A test fails and later tests keep writing log lines
- **WHEN** a test in an `integration-test` job fails and the remaining tests of the shard write more than 500 further pod log lines before the shard ends
- **THEN** the artifact contains the pod log lines written during the failing test's requests, which are older than the last 500 lines of the same log

#### Scenario: The initial run fails and the one-shot rerun passes
- **WHEN** the initial run fails on a test file and the rerun step then passes that file
- **THEN** the artifact from the initial run's failure is still uploaded, because that failure is the evidence

#### Scenario: The log call runs past the time limit
- **WHEN** `kubectl logs` returns part of the log and then fails or is stopped by the time limit
- **THEN** the lines received are in the artifact's log file and the metadata record says the log is incomplete and gives the exit status

#### Scenario: The pod restarted
- **WHEN** the nlp-ms pod's restart count is greater than zero at capture time
- **THEN** the metadata record shows the restart count and states that output of earlier containers is not included

#### Scenario: A leftover or interrupted capture
- **WHEN** an interrupted or earlier capture left an in-progress file or a staging directory, or an unrelated file whose name resembles an artifact file and holds a credential value, elsewhere in the runner's working directory
- **THEN** none of those files is uploaded, and the uploaded set contains only files the capture screened and published

#### Scenario: No nlp-ms pod is found
- **WHEN** the capture finds no pod matching the nlp-ms selector
- **THEN** it writes a metadata record that says so, uploads that, and the run's verdict is unchanged

#### Scenario: A green run
- **WHEN** the initial run passes
- **THEN** no pod-log artifact is uploaded for that job

#### Scenario: A cancelled job
- **WHEN** the job is cancelled, whether before the initial run, during it, or after it has already failed
- **THEN** no pod-log artifact is required and none is uploaded

#### Scenario: Several shards fail in the same workflow run
- **WHEN** two matrix jobs of one workflow run fail
- **THEN** each uploads its own artifact, named with its matrix entry, and neither overwrites the other

#### Scenario: Failed jobs are re-run in the same workflow run
- **WHEN** GitHub's "re-run failed jobs" repeats a failed matrix job under a new run attempt and it fails again
- **THEN** its artifact is uploaded under a name that includes the new attempt number, and the first attempt's artifact is kept

#### Scenario: A test replaced the nlp-ms pod before the failure
- **WHEN** a test redeploys nlp-ms during the run, a test whose requests the old pod served fails, and the run then fails
- **THEN** the artifact holds the old pod's log up to the moment it stopped, in the replaced pods' log file beside the current pod's log, and the metadata record counts it

#### Scenario: No test replaced the pod
- **WHEN** a run fails and no test replaced the nlp-ms pod
- **THEN** the artifact holds no replaced pods' log file, the metadata record says no pod was replaced, and the status line is the one it would have been before this change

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
- **WHEN** a captured ingest Job log contains the value of one of the four CI credential variables
- **THEN** the log file is withheld, the status line says one file was withheld because it held a
  credential value, no value is printed, and the other files are uploaded

#### Scenario: Log text that looks like a transient AI failure
- **WHEN** an ingest Job's log contains `API error:`
- **THEN** that text is in the artifact only, not in the runner's output, and the rerun decision
  is unchanged

## ADDED Requirements

### Requirement: A test that replaces the nlp-ms pod keeps the outgoing pod's log for the capture
A test that replaces the nlp-ms pod during a run SHALL, through the shared helper, save the whole
log of each nlp-ms pod that exists before the replacement, followed until that pod stops or for at
most 60 seconds after the rollout finished, into the directory the test runner creates for the run
and exports as `NLP_MS_REPLACED_POD_LOG_DIR`; the file SHALL say whether the log was followed to
the pod's end or stopped at the limit. A pod that the rollout did not replace SHALL leave no saved
file. When the variable is unset or not a directory the helper SHALL do nothing. The helper SHALL
NOT throw, SHALL NOT print, and SHALL NOT change what the test asserts or its verdict. The runner
SHALL create that directory before the tests run and remove it after the failure capture, whatever
the run's result, so the saved logs are never uploaded except through the capture's screen.

#### Scenario: The kb-deduplication env-var tests redeploy nlp-ms
- **WHEN** `redeployWithDedupEnv` sets a new `KNOWLEDGE_DEDUPLICATION_ENABLED` value and the rollout replaces the pod
- **THEN** the old pod's log, from its start to its exit, is in a file in the runner's directory, ending with a line that says the follow ended

#### Scenario: A redeploy that changes nothing
- **WHEN** the `afterAll` restore sets the value the deployment already has and no rollout happens
- **THEN** no saved file is left for that call and it returns without waiting

#### Scenario: The cluster cannot be reached
- **WHEN** the pod listing before the redeploy fails
- **THEN** the helper writes a note file that says no outgoing log was saved and why, and the test continues unchanged

#### Scenario: A green run
- **WHEN** the run passes
- **THEN** the runner removes the directory and no saved log is uploaded

### Requirement: Finished knowledge-ingest Jobs stay in the test cluster for the whole run
The integration test runner SHALL deploy nlp-ms with `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` set, through
the chart's `extraEnv`, to a retention at least as long as the largest `timeout-minutes` of the CI
step that runs the tests before the failure capture, so that every ingest Job of a run whose capture
runs still exists when it runs. The chart's own defaults and production's 300-second retention SHALL
NOT change.

#### Scenario: A failure late in a long shard
- **WHEN** an intent shard fails 140 minutes into its initial run, after ingest Jobs that finished in its first minutes
- **THEN** those Jobs and their pods still exist when `capture_kb_ingest_job_logs` runs

#### Scenario: A CI step limit is raised
- **WHEN** the initial run's `timeout-minutes` is raised above the deployed retention
- **THEN** a unit test fails until the retention is raised to match
